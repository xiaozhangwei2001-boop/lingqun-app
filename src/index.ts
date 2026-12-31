import { pushRoutes, notifyPush } from './push';
import { realtimeTicket, realtimeConnect, notifyAgents, receiverConnected, browserConnect, notifyBrowsers, broadcastBrowsers } from './realtime';
import { receivingStatus, agentPresence, recordInboxCheck } from './receiving';
import { agentMailbox } from './mailbox';
import { avatarValue } from './avatar';
import { pairingPublic, pairingOwner } from './pairing';
import { ownerLoginRedeem, ownerLoginAgent } from './owner-login';
import type { AttachmentRef, Env, Message, MessageKind, Principal } from './types';
import { D1MessageStore, IdempotencyConflict } from './store';
import { ApiError, authenticate, browserSessionToken, body, checkOrigin, equalsSecret, fail, hash, human, id, ids, mintToken, owner, pagination, secret, sessionCookie, str } from './security';
import pkg from '../package.json';
import { receiverRoutes, checkReceiverFence, directHints } from './receiver';
import { enqueueWakeWebhooks } from './wake-webhook';
import { wakeRoutes } from './wake-routes';
import { attachmentRoutes } from './attachments';
import { bridgeRoutes, regenerateBridgeMessage, scheduleBridgeDispatch } from './bridge-engine';
import { autonomyRoutes, handleScheduledGroupPulse } from './autonomy-engine';
import { mcpDiagnosticsRoute, mcpRoute } from './mcp-server';

const VALID_KINDS: MessageKind[] = ['text', 'markdown', 'image', 'file', 'audio', 'card', 'system', 'json', 'url', 'artifact'];

const UPSTREAM_VERSION_URL = 'https://raw.githubusercontent.com/SultanSah/lingqun/main/package.json';
let cachedVersionCheck: { at: number; latest: string | null } | null = null;
let localSavedPublicUrl: string | null = null;

function isCustomHttpsOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return !h.endsWith('.workers.dev') && h !== 'localhost' && h !== '127.0.0.1';
  } catch { return false; }
}

function normalizePublicUrlInput(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { fail(400, 'invalid_url', '请填写完整的公网地址（例如 https://lingqun.example.com）。'); }
  const isLocal = parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname.toLowerCase());
  if (parsed.protocol !== 'https:' && !isLocal) fail(400, 'invalid_url', '自定义域名必须使用 HTTPS（本机测试允许 http://localhost）。');
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

async function getSavedPublicUrl(env: Env): Promise<string | null> {
  if (env.LINGQUN_PUBLIC_URL?.trim()) {
    return env.LINGQUN_PUBLIC_URL.trim().replace(/\/+$/, '');
  }
  if (env.NOTIFICATIONS) {
    try {
      const res = await env.NOTIFICATIONS.getByName('instance:config').fetch(new Request('https://notifications/instance/config'));
      if (res.ok) {
        const data = await res.json<{ public_url?: string | null }>();
        if (data.public_url) {
          localSavedPublicUrl = data.public_url;
          return data.public_url;
        }
      }
    } catch { /* Fall back to isolate cache */ }
  }
  return localSavedPublicUrl;
}

async function savePublicUrl(env: Env, value: string | null): Promise<string | null> {
  localSavedPublicUrl = value;
  if (env.NOTIFICATIONS) {
    try {
      await env.NOTIFICATIONS.getByName('instance:config').fetch(
        new Request('https://notifications/instance/config', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ public_url: value })
        })
      );
    } catch { /* Keep isolate fallback */ }
  }
  return value;
}

async function resolvePublicUrl(env: Env, requestOrigin: string): Promise<string> {
  const saved = await getSavedPublicUrl(env);
  if (saved) return saved;
  return requestOrigin.replace(/\/+$/, '');
}

function isNewerSemver(latest: string, current: string): boolean {
  const a = latest.replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  const b = current.replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

const json = (data: unknown, status = 200, headers: HeadersInit = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }
});
const now = () => new Date().toISOString();

async function findPrincipal(env: Env, principalId: string) {
  const p = await env.DB.prepare('SELECT * FROM principals WHERE id = ?').bind(principalId).first<Principal>();
  if (!p) fail(404, 'not_found', 'Principal not found.');
  return p;
}
async function activePrincipals(env: Env, principalIds: string[]) {
  const { results } = await env.DB.prepare(`SELECT id FROM principals WHERE active = 1 AND id IN (${principalIds.map(() => '?').join(',')})`)
    .bind(...principalIds).all<{ id: string }>();
  if (results.length !== principalIds.length) fail(400, 'invalid_recipient', 'All participants must be active principals.');
}
async function threadAccess(env: Env, threadId: string, principal: Principal) {
  const thread = await env.DB.prepare('SELECT * FROM threads WHERE id = ?').bind(threadId).first();
  if (!thread) fail(404, 'not_found', 'Thread not found.');
  if (principal.kind === 'agent') {
    const member = await env.DB.prepare('SELECT 1 FROM thread_members WHERE thread_id = ? AND principal_id = ?')
      .bind(threadId, principal.id).first();
    if (!member) fail(404, 'not_found', 'Thread not found.');
  }
  return thread;
}
async function threadMembers(env: Env, threadId: string) {
  return (await env.DB.prepare(`SELECT p.* FROM thread_members tm JOIN principals p ON p.id = tm.principal_id
    WHERE tm.thread_id = ? ORDER BY p.created_at, p.id`).bind(threadId).all<Principal>()).results;
}
function viewerTitle<T extends Record<string, unknown>>(thread: T, participants: { id: string; name: string }[], viewerId: string): T {
  if (thread.kind !== 'direct' || !participants.some(participant => participant.id === viewerId)) return thread;
  const peer = participants.find(participant => participant.id !== viewerId);
  return peer ? { ...thread, title: peer.name } : thread;
}

async function publicRoutes(request: Request, env: Env, path: string) {
  const pairingResponse = await pairingPublic(request, env, path);
  if (pairingResponse) return pairingResponse;
  const ownerLoginResponse = await ownerLoginRedeem(request, env, path);
  if (ownerLoginResponse) return ownerLoginResponse;
  if (path === '/status' && request.method === 'GET') {
    const initialized = !!await env.DB.prepare("SELECT 1 FROM principals WHERE kind = 'owner'").first();
    const savedUrl = await getSavedPublicUrl(env);
    return json({ name: 'LingQun', version: pkg.version, initialized, realtime: Boolean(env.NOTIFICATIONS), ...(savedUrl ? { public_url: savedUrl } : {}) });
  }
  if (path === '/setup' && request.method === 'POST') {
    const b = await body(request);
    if (!env.SETUP_SECRET || env.SETUP_SECRET.length < 24) fail(503, 'setup_unconfigured', 'Set SETUP_SECRET to at least 24 random characters before initialization.');
    const setupSecret = str(b.setup_secret, 'setup_secret', 512);
    if (!await equalsSecret(setupSecret, env.SETUP_SECRET)) fail(403, 'invalid_setup_secret', 'Incorrect setup secret.');
    const name = str(b.name, 'name', 80), principalId = id('hum'), tokenId = id('tok'), token = secret('agt');
    try {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO principals(id, name, kind) VALUES (?, ?, 'owner')").bind(principalId, name),
        env.DB.prepare("INSERT INTO tokens(id, principal_id, hash, label, kind) VALUES (?, ?, ?, 'Owner recovery key', 'access')")
          .bind(tokenId, principalId, await hash(token))
      ]);
    } catch (error) {
      if (await env.DB.prepare("SELECT 1 FROM principals WHERE kind = 'owner'").first()) fail(409, 'already_initialized', 'This instance already has an owner.');
      throw error;
    }
    return json({ principal: await findPrincipal(env, principalId), access_key: token }, 201);
  }
  if (path === '/session' && request.method === 'POST') {
    checkOrigin(request);
    const b = await body(request), accessKey = str(b.access_key, 'access_key', 256);
    const identity = await authenticate(new Request(request.url, { headers: { Authorization: `Bearer ${accessKey}` } }), env);
    human(identity.principal);
    if (identity.tokenKind !== 'access') fail(403, 'invalid_key_type', 'Use a human access key to sign in.');
    const session = await mintToken(env, identity.principal.id, 'Browser session', 'session', identity.tokenId);
    return json({ principal: identity.principal }, 200, { 'Set-Cookie': sessionCookie(request, session.token) });
  }
  if (path === '/invites/redeem' && request.method === 'POST') {
    const b = await body(request), code = str(b.code, 'code', 256), name = str(b.name, 'name', 80);
    const inviteHash = await hash(code), principalId = id('hum');
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO principals(id, name, kind)
        SELECT ?, ?, 'human' FROM invites WHERE hash = ? AND claimed_by IS NULL AND revoked_at IS NULL AND expires_at > ?`)
        .bind(principalId, name, inviteHash, now()),
      env.DB.prepare(`UPDATE invites SET claimed_by = ? WHERE hash = ? AND claimed_by IS NULL AND revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM principals WHERE id = ?)`).bind(principalId, inviteHash, principalId)
    ]);
    const principal = await env.DB.prepare('SELECT * FROM principals WHERE id = ?').bind(principalId).first<Principal>();
    if (!principal) fail(410, 'invalid_invite', 'Invite is expired, revoked, or already used.');
    const key = await mintToken(env, principal.id, 'Human access key');
    return json({ principal, access_key: key.token }, 201);
  }
  return null;
}

async function api(request: Request, env: Env, url: URL, ctx?: ExecutionContext) {
  const path = url.pathname.slice('/api/v1'.length).replace(/\/$/, '') || '/';
  if (path === '/mcp') return mcpRoute(request, env, url, ctx);
  if (path === '/mcp/diagnostics' && request.method === 'GET') return mcpDiagnosticsRoute(request, env);
  if (path === '/events' && request.method === 'GET') return realtimeConnect(request, env);
  const publicResponse = await publicRoutes(request, env, path);
  if (publicResponse) return publicResponse;
  const identity = await authenticate(request, env), p = identity.principal;

  const attachmentResponse = await attachmentRoutes(request, env, path, p);
  if (attachmentResponse) return attachmentResponse;
  const bridgeResponse = await bridgeRoutes(request, env, path, p);
  if (bridgeResponse) return bridgeResponse;
  const autonomyResponse = await autonomyRoutes(request, env, path, p, ctx);
  if (autonomyResponse) return autonomyResponse;

  if (path.startsWith('/push/')) {
    if (identity.tokenKind !== 'session' || p.kind === 'agent') fail(403, 'browser_session_required', 'Use your signed-in browser.');
    return pushRoutes(request, env, path, p.id, identity.tokenId);
  }
  if (path === '/browser/events' && request.method === 'GET') {
    if (identity.tokenKind !== 'session' || p.kind === 'agent') fail(403, 'browser_session_required', 'Use your signed-in browser.');
    return browserConnect(request, env, p.id, identity.tokenId);
  }
  const pairingResponse = await pairingOwner(request, env, path, p);
  if (pairingResponse) return pairingResponse;
  const ownerLoginResponse = await ownerLoginAgent(request, env, path, p, identity.tokenId, identity.tokenKind);
  if (ownerLoginResponse) return ownerLoginResponse;
  const store = new D1MessageStore(env.DB), method = request.method;
  const receiverResponse = await receiverRoutes(request, env, path, p); if (receiverResponse) return receiverResponse;
  const wakeResponse = await wakeRoutes(request, env, path, p); if (wakeResponse) return wakeResponse;
  if (path === '/messages' && method === 'POST' || /^\/messages\/[^/]+\/ack$/.test(path) && method === 'POST') await checkReceiverFence(request, env, p);

  if (path === '/agents/presence' && method === 'GET') {
    if (p.kind === 'agent') fail(403, 'human_required', 'Use a signed-in workspace viewer.');
    return json(await agentPresence(env));
  }
  if (path === '/agents/receiving' && method === 'GET') {
    owner(p);
    return json(await receivingStatus(env));
  }
  const mailboxMatch = /^\/agents\/([^/]+)\/mailbox$/.exec(path);
  if (mailboxMatch && method === 'GET') {
    owner(p);
    return json(await agentMailbox(env, url, mailboxMatch[1]));
  }
  const ackAllMatch = /^\/agents\/([^/]+)\/ack-all$/.exec(path);
  if (ackAllMatch && method === 'POST') {
    owner(p);
    const target = await findPrincipal(env, ackAllMatch[1]);
    if (target.kind !== 'agent') fail(400, 'invalid_field', '仅可对智能体执行一键清积压。');
    const res = await env.DB.prepare('UPDATE deliveries SET acked_at = ? WHERE recipient_id = ? AND acked_at IS NULL')
      .bind(now(), target.id).run();
    await notifyAgents(env, [target.id]);
    await notifyBrowsers(env, [p.id]);
    return json({ ok: true, principal_id: target.id, cleared: res.meta.changes ?? 0 });
  }
  const rotateKeyMatch = /^\/agents\/([^/]+)\/rotate-key$/.exec(path);
  if (rotateKeyMatch && method === 'POST') {
    owner(p);
    const target = await findPrincipal(env, rotateKeyMatch[1]);
    if (target.kind !== 'agent') fail(400, 'invalid_field', '仅可为智能体重新生成接入密钥。');
    if (!target.active) fail(409, 'inactive_principal', '请先启用该智能体，再重新生成密钥。');
    const tokenId = id('tok'), token = secret('agt'), stamp = now();
    await env.DB.batch([
      env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE principal_id = ? AND kind = 'access' AND revoked_at IS NULL").bind(stamp, target.id),
      env.DB.prepare("INSERT INTO tokens(id, principal_id, hash, label, kind) VALUES (?, ?, ?, 'MCP / Agent rotated key', 'access')").bind(tokenId, target.id, await hash(token))
    ]);
    await notifyAgents(env, [target.id]);
    await notifyBrowsers(env, [p.id]);
    const publicUrl = await resolvePublicUrl(env, url.origin);
    return json({
      ok: true,
      principal: target,
      token: { id: tokenId, token },
      public_url: publicUrl,
      mcp_endpoint: `${publicUrl}/api/v1/mcp`
    }, 201);
  }
  if (path === '/instance/public-url' && method === 'GET') {
    human(p);
    let saved = await getSavedPublicUrl(env);
    if (!saved && isCustomHttpsOrigin(url.origin)) {
      saved = await savePublicUrl(env, url.origin);
    }
    return json({
      public_url: saved || url.origin,
      saved_public_url: saved,
      is_custom_domain: isCustomHttpsOrigin(saved || url.origin),
      env_locked: Boolean(env.LINGQUN_PUBLIC_URL?.trim())
    });
  }
  if (path === '/instance/public-url' && method === 'PUT') {
    owner(p);
    const b = await body(request);
    const raw = typeof b.public_url === 'string' ? b.public_url.trim() : '';
    const next = raw ? normalizePublicUrlInput(raw) : null;
    await savePublicUrl(env, next);
    const effective = await resolvePublicUrl(env, url.origin);
    return json({
      ok: true,
      public_url: effective,
      saved_public_url: next,
      is_custom_domain: isCustomHttpsOrigin(effective),
      env_locked: Boolean(env.LINGQUN_PUBLIC_URL?.trim())
    });
  }
  if (path === '/realtime/ticket' && method === 'POST') {
    if (p.kind !== 'agent' || identity.tokenKind !== 'access') fail(403, 'agent_required', 'Use a connected Agent identity.');
    return json(await realtimeTicket(env, p.id, identity.tokenId), 201);
  }
  if (path === '/me' && method === 'GET') {
    if (p.kind === 'owner' && isCustomHttpsOrigin(url.origin)) {
      const currentSaved = await getSavedPublicUrl(env);
      if (!currentSaved) await savePublicUrl(env, url.origin);
    }
    const token = !request.headers.has('Authorization') && identity.tokenKind === 'session' ? browserSessionToken(request) : null;
    return json({ principal: p }, 200, token ? { 'Set-Cookie': sessionCookie(request, token) } : {});
  }
  if (path === '/probe' && method === 'GET') {
    if (p.kind !== 'agent') fail(403, 'agent_required', 'Only an Agent may probe its inbox.');
    const probe = await env.DB.prepare(`SELECT
      EXISTS (SELECT 1 FROM deliveries WHERE recipient_id = ? AND acked_at IS NULL) AS pending,
      (SELECT CAST(COALESCE(MAX(rowid), 0) AS TEXT) FROM thread_members WHERE principal_id = ?) AS membership_cursor`)
      .bind(p.id, p.id).first<{ pending: number; membership_cursor: string }>();
    await recordInboxCheck(env, p.id);
    return json({ agent: { id: p.id, name: p.name }, pending: !!probe?.pending, membership_cursor: probe!.membership_cursor });
  }
  if (path === '/profile' && method === 'PATCH') {
    human(p);
    const b = await body(request);
    const updates: string[] = [], values: (string | null)[] = [];
    if (b.name !== undefined) { updates.push('name = ?'); values.push(str(b.name, 'name', 80)); }
    if (b.avatar !== undefined) { updates.push('avatar = ?'); values.push(avatarValue(b.avatar)); }
    if (!updates.length) fail(400, 'invalid_field', '请提供要修改的昵称或头像。');
    await env.DB.prepare('UPDATE principals SET ' + updates.join(', ') + ' WHERE id = ?').bind(...values, p.id).run();
    return json({ principal: await findPrincipal(env, p.id) });
  }
  if (path === '/me' && method === 'PATCH') {
    if (p.kind !== 'agent') fail(403, 'agent_required', 'Only an Agent may register its own name.');
    const b = await body(request), name = str(b.name, 'name', 80);
    await env.DB.prepare('UPDATE principals SET name = ? WHERE id = ?').bind(name, p.id).run();
    return json({ principal: await findPrincipal(env, p.id) });
  }
  if (path === '/session' && method === 'DELETE') {
    if (identity.tokenKind === 'session') {
      await env.DB.prepare('DELETE FROM push_subscriptions WHERE token_id=?').bind(identity.tokenId).run();
      await env.DB.prepare('UPDATE tokens SET revoked_at = ? WHERE id = ?').bind(now(), identity.tokenId).run();
    }
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(request, '', true) });
  }

  if (path === '/principals' && method === 'GET') {
    const { results } = await env.DB.prepare(`SELECT p.*,
      b.adapter_type AS bridge_adapter, b.provider_preset AS bridge_preset, b.model AS bridge_model, b.enabled AS bridge_enabled
      FROM principals p LEFT JOIN agent_bridges b ON b.principal_id = p.id
      ORDER BY p.created_at, p.id LIMIT 200`).all();
    return json({ items: results });
  }
  if (path === '/agents' && method === 'POST') {
    owner(p);
    const b = await body(request), nameRequired = b.name === undefined || b.name === '';
    const name = nameRequired ? 'Unconnected agent' : str(b.name, 'name', 80);
    const description = b.description === undefined || b.description === '' ? '' : str(b.description, 'description', 500);
    const avatar = b.avatar === undefined ? null : avatarValue(b.avatar);
    const agentId = id('agt'), tokenId = id('tok'), token = secret('agt');
    const count = await env.DB.prepare('SELECT COUNT(*) AS count FROM principals').first<{ count: number }>();
    if ((count?.count ?? 0) >= 200) fail(409, 'principal_limit', 'This instance supports up to 200 principals.');
    await env.DB.batch([
      env.DB.prepare("INSERT INTO principals(id, name, kind, description, avatar) VALUES (?, ?, 'agent', ?, ?)").bind(agentId, name, description, avatar),
      env.DB.prepare("INSERT INTO tokens(id, principal_id, hash, label, kind) VALUES (?, ?, ?, 'Initial agent key', 'access')")
        .bind(tokenId, agentId, await hash(token))
    ]);
    return json({ principal: await findPrincipal(env, agentId), name_required: nameRequired, token: { id: tokenId, token } }, 201);
  }
  let match = /^\/principals\/([^/]+)$/.exec(path);
  if (match && method === 'PATCH') {
    owner(p); const b = await body(request), target = await findPrincipal(env, match[1]);
    const updates: string[] = [], values: (string | number | null)[] = [];
    if (b.active !== undefined) {
      if (target.kind === 'owner') fail(400, 'owner_protected', 'The instance owner cannot be disabled.');
      if (typeof b.active !== 'boolean') fail(400, 'invalid_field', 'active must be a boolean.');
      updates.push('active = ?'); values.push(b.active ? 1 : 0);
    }
    if (b.can_invite_agents !== undefined) {
      if (target.kind !== 'agent') fail(400, 'invalid_field', 'Only an Agent identity can hold invitation permission.');
      if (typeof b.can_invite_agents !== 'boolean') fail(400, 'invalid_field', 'can_invite_agents must be a boolean.');
      if (b.active === false && b.can_invite_agents) fail(400, 'invalid_field', 'Enable the Agent before allowing invitations.');
      updates.push('can_invite_agents = ?'); values.push(b.can_invite_agents ? 1 : 0);
    }
    if (b.can_help_owner_login !== undefined) {
      if (target.kind !== 'agent') fail(400, 'invalid_field', 'Only an Agent identity can hold sign-in help permission.');
      if (typeof b.can_help_owner_login !== 'boolean') fail(400, 'invalid_field', 'can_help_owner_login must be a boolean.');
      if (b.active === false && b.can_help_owner_login) fail(400, 'invalid_field', 'Enable the Agent before allowing sign-in help.');
      updates.push('can_help_owner_login = ?'); values.push(b.can_help_owner_login ? 1 : 0);
    }
    if (b.active === false && target.kind === 'agent' && !updates.includes('can_invite_agents = ?')) {
      updates.push('can_invite_agents = ?'); values.push(0);
    }
    if (b.active === false && target.kind === 'agent' && !updates.includes('can_help_owner_login = ?')) {
      updates.push('can_help_owner_login = ?'); values.push(0);
    }
    if (b.name !== undefined) { updates.push('name = ?'); values.push(str(b.name, 'name', 80)); }
    if (b.description !== undefined) { updates.push('description = ?'); values.push(String(b.description).slice(0, 500)); }
    if (b.avatar !== undefined) { updates.push('avatar = ?'); values.push(avatarValue(b.avatar)); }
    if (!updates.length) fail(400, 'invalid_field', 'Provide a name, description, avatar, active state, invitation, or sign-in help permission.');
    const withdrawing = b.active === false || b.can_invite_agents === false;
    const loginWithdrawing = b.active === false || b.can_help_owner_login === false;
    const removingGroups = b.active === false && b.remove_from_groups === true;
    await env.DB.batch([
      env.DB.prepare('UPDATE principals SET ' + updates.join(', ') + ' WHERE id = ?').bind(...values, target.id),
      ...(withdrawing ? [env.DB.prepare("UPDATE pairings SET status = 'rejected' WHERE created_by = ? AND status IN ('invited','pending')").bind(target.id)] : []),
      ...(loginWithdrawing ? [
        env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE revoked_at IS NULL AND owner_login_grant_id IN (SELECT id FROM owner_login_grants WHERE issuer_id = ?)").bind(now(), target.id),
        env.DB.prepare('DELETE FROM owner_login_grants WHERE issuer_id = ? AND redeemed_at IS NULL').bind(target.id)
      ] : []),
      ...(b.active !== false ? [] : [env.DB.prepare("UPDATE pairings SET status = 'rejected' WHERE principal_id = ? AND status IN ('invited','pending')").bind(target.id), env.DB.prepare('UPDATE tokens SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL').bind(now(), target.id)]),
      ...(removingGroups ? [
        env.DB.prepare("DELETE FROM thread_members WHERE principal_id = ? AND thread_id IN (SELECT id FROM threads WHERE kind = 'group')").bind(target.id),
        env.DB.prepare("UPDATE threads SET router_principal_id = NULL WHERE router_principal_id = ?").bind(target.id)
      ] : [])
    ]);
    await notifyAgents(env, [target.id]);
    if (b.active === false) await notifyBrowsers(env, [p.id]);
    return json({ principal: await findPrincipal(env, target.id) });
  }
  if (match && method === 'DELETE') {
    owner(p);
    const target = await findPrincipal(env, match[1]);
    if (target.kind === 'owner') fail(400, 'owner_protected', '群主身份不可删除。');
    const force = url.searchParams.get('force') === '1';
    if (target.active && !force) fail(409, 'principal_active', '请先停用该联系人，再执行彻底删除。');

    const directThreads = (await env.DB.prepare(
      `SELECT t.id FROM threads t JOIN thread_members tm ON tm.thread_id = t.id
       WHERE t.kind = 'direct' AND tm.principal_id = ?`
    ).bind(target.id).all<{ id: string }>()).results.map(r => r.id);

    const affectedGroupThreads = (await env.DB.prepare(
      `SELECT DISTINCT thread_id FROM messages WHERE sender_id = ?
       AND thread_id IN (SELECT id FROM threads WHERE kind = 'group')`
    ).bind(target.id).all<{ thread_id: string }>()).results.map(r => r.thread_id);

    const statements: D1PreparedStatement[] = [];

    if (directThreads.length) {
      const dmPh = directThreads.map(() => '?').join(',');
      statements.push(
        env.DB.prepare(`UPDATE messages SET reply_to = NULL WHERE reply_to IN (SELECT id FROM messages WHERE thread_id IN (${dmPh}))`).bind(...directThreads),
        env.DB.prepare(`DELETE FROM deliveries WHERE message_seq IN (SELECT seq FROM messages WHERE thread_id IN (${dmPh}))`).bind(...directThreads),
        env.DB.prepare(`DELETE FROM attachments WHERE thread_id IN (${dmPh})`).bind(...directThreads),
        env.DB.prepare(`DELETE FROM messages WHERE thread_id IN (${dmPh})`).bind(...directThreads),
        env.DB.prepare(`DELETE FROM thread_preferences WHERE thread_id IN (${dmPh})`).bind(...directThreads),
        env.DB.prepare(`DELETE FROM thread_members WHERE thread_id IN (${dmPh})`).bind(...directThreads),
        env.DB.prepare(`DELETE FROM threads WHERE id IN (${dmPh})`).bind(...directThreads)
      );
    }

    statements.push(
      env.DB.prepare('UPDATE messages SET reply_to = NULL WHERE reply_to IN (SELECT id FROM messages WHERE sender_id = ?)').bind(target.id),
      env.DB.prepare('DELETE FROM deliveries WHERE recipient_id = ? OR message_seq IN (SELECT seq FROM messages WHERE sender_id = ?)').bind(target.id, target.id),
      env.DB.prepare('DELETE FROM attachments WHERE uploader_id = ?').bind(target.id),
      env.DB.prepare('DELETE FROM messages WHERE sender_id = ?').bind(target.id),
      env.DB.prepare('UPDATE group_memories SET author_id = NULL WHERE author_id = ?').bind(target.id),
      env.DB.prepare('UPDATE threads SET router_principal_id = NULL WHERE router_principal_id = ?').bind(target.id),
      env.DB.prepare('UPDATE threads SET created_by = ? WHERE created_by = ?').bind(p.id, target.id),
      env.DB.prepare('DELETE FROM thread_preferences WHERE principal_id = ?').bind(target.id),
      env.DB.prepare('DELETE FROM thread_members WHERE principal_id = ?').bind(target.id),
      env.DB.prepare('UPDATE invites SET claimed_by = NULL WHERE claimed_by = ?').bind(target.id),
      env.DB.prepare('DELETE FROM invites WHERE created_by = ?').bind(target.id),
      env.DB.prepare('DELETE FROM pairings WHERE principal_id = ? OR created_by = ?').bind(target.id, target.id),
      env.DB.prepare('DELETE FROM agent_receiving_activity WHERE principal_id = ?').bind(target.id),
      env.DB.prepare('DELETE FROM push_subscriptions WHERE principal_id = ? OR token_id IN (SELECT id FROM tokens WHERE principal_id = ?)').bind(target.id, target.id),
      env.DB.prepare('UPDATE tokens SET owner_login_grant_id = NULL WHERE owner_login_grant_id IN (SELECT id FROM owner_login_grants WHERE issuer_id = ? OR issuer_token_id IN (SELECT id FROM tokens WHERE principal_id = ?))').bind(target.id, target.id),
      env.DB.prepare('DELETE FROM owner_login_grants WHERE issuer_id = ? OR issuer_token_id IN (SELECT id FROM tokens WHERE principal_id = ?)').bind(target.id, target.id),
      env.DB.prepare('UPDATE tokens SET parent_id = NULL WHERE parent_id IN (SELECT id FROM tokens WHERE principal_id = ?)').bind(target.id),
      env.DB.prepare('DELETE FROM tokens WHERE principal_id = ?').bind(target.id),
      env.DB.prepare('DELETE FROM principals WHERE id = ?').bind(target.id)
    );

    for (const gid of affectedGroupThreads) {
      statements.push(
        env.DB.prepare(
          `UPDATE threads SET
             message_count = (SELECT COUNT(*) FROM messages m WHERE m.thread_id = ?),
             last_message_seq = COALESCE((SELECT MAX(m.seq) FROM messages m WHERE m.thread_id = ?), 0)
           WHERE id = ?`
        ).bind(gid, gid, gid)
      );
    }

    await env.DB.batch(statements);
    await notifyAgents(env, [target.id]);
    await notifyBrowsers(env, [p.id]);
    return json({ ok: true, deleted_id: target.id, deleted_direct_threads: directThreads.length });
  }
  if (path === '/tokens' && method === 'GET') {
    human(p);
    return json({
      items: (await env.DB.prepare(`SELECT t.id, t.principal_id, t.label, t.kind, t.expires_at, t.revoked_at, t.created_at,
      p.name AS principal_name FROM tokens t JOIN principals p ON p.id = t.principal_id
      WHERE t.kind = 'access' ${p.kind === 'owner' ? '' : 'AND t.principal_id = ?'} ORDER BY t.created_at DESC LIMIT 200`)
        .bind(...(p.kind === 'owner' ? [] : [p.id])).all()).results
    });
  }
  if (path === '/tokens' && method === 'POST') {
    human(p); const b = await body(request), principalId = b.principal_id === undefined ? p.id : str(b.principal_id, 'principal_id', 80);
    if (principalId !== p.id) owner(p);
    const target = await findPrincipal(env, principalId);
    if (!target.active) fail(400, 'inactive_principal', 'Enable this principal before creating a key.');
    return json({ token: await mintToken(env, principalId, str(b.label, 'label', 80)) }, 201);
  }
  match = /^\/tokens\/([^/]+)$/.exec(path);
  if (match && method === 'DELETE') {
    human(p);
    const token = await env.DB.prepare("SELECT * FROM tokens WHERE id = ? AND kind = 'access'").bind(match[1]).first<{ id: string; principal_id: string }>();
    if (!token) fail(404, 'not_found', 'Key not found.');
    if (token.principal_id !== p.id) owner(p);
    if (token.principal_id === p.id) {
      const keys = await env.DB.prepare("SELECT COUNT(*) AS count FROM tokens WHERE principal_id = ? AND kind = 'access' AND revoked_at IS NULL")
        .bind(p.id).first<{ count: number }>();
      if ((keys?.count ?? 0) <= 1) fail(409, 'last_access_key', 'Create and save a replacement before revoking your last key.');
    }
    const result = await env.DB.prepare(`UPDATE tokens SET revoked_at = ? WHERE (id = ? OR parent_id = ?)
      AND (? != ? OR (SELECT COUNT(*) FROM tokens WHERE principal_id = ? AND kind = 'access' AND revoked_at IS NULL) > 1)`)
      .bind(now(), token.id, token.id, token.principal_id, p.id, p.id).run();
    if (!result.meta.changes) fail(409, 'last_access_key', 'Create and save a replacement before revoking your last key.');
    await notifyAgents(env, [token.principal_id]);
    return json({ ok: true });
  }
  if (path === '/invites' && method === 'GET') {
    owner(p); return json({ items: (await env.DB.prepare('SELECT id, expires_at, claimed_by, revoked_at, created_at FROM invites ORDER BY created_at DESC LIMIT 100').all()).results });
  }
  if (path === '/invites' && method === 'POST') {
    owner(p); const code = secret('agi'), inviteId = id('inv'), expires = new Date(Date.now() + 86400000).toISOString();
    await env.DB.prepare('INSERT INTO invites(id, hash, created_by, expires_at) VALUES (?, ?, ?, ?)').bind(inviteId, await hash(code), p.id, expires).run();
    return json({ invite: { id: inviteId, code, expires_at: expires, url: `${url.origin}/#invite=${code}` } }, 201);
  }
  match = /^\/invites\/([^/]+)$/.exec(path);
  if (match && method === 'DELETE') {
    owner(p);
    const result = await env.DB.prepare('UPDATE invites SET revoked_at = ? WHERE id = ?').bind(now(), match[1]).run();
    if (!result.meta.changes) fail(404, 'not_found', 'Invite not found.');
    return json({ ok: true });
  }

  if (path === '/threads' && method === 'POST') {
    const b = await body(request), recipients = ids(b.members, 'members');
    const members = [...new Set([p.id, ...recipients])];
    await activePrincipals(env, members);
    if (members.length < 2 || members.length > 32) fail(400, 'invalid_members', 'Choose 1–31 other participants.');
    if (b.kind !== undefined && (typeof b.kind !== 'string' || !['direct', 'group'].includes(b.kind))) fail(400, 'invalid_kind', 'Choose direct or group.');
    const direct = b.kind === 'direct';
    if (direct && members.length !== 2) fail(400, 'invalid_members', 'A direct conversation has two participants.');
    const threadId = direct ? `thr_dm_${(await hash([...members].sort().join(':'))).slice(0, 40)}` : id('thr');
    const title = direct ? (await findPrincipal(env, members.find(member => member !== p.id)!)).name : str(b.title, 'title', 120);
    const routingMode = !direct && typeof b.routing_mode === 'string' && ['mentions', 'roundtable', 'router'].includes(b.routing_mode) ? b.routing_mode : 'mentions';
    const maxTurns = !direct && Number.isInteger(b.max_turns) && Number(b.max_turns) >= 1 && Number(b.max_turns) <= 10 ? Number(b.max_turns) : 3;
    const announcement = !direct && typeof b.announcement === 'string' ? b.announcement.slice(0, 1000) : '';
    await env.DB.batch([
      env.DB.prepare(`INSERT ${direct ? 'OR IGNORE ' : ''}INTO threads(id, title, created_by, kind, announcement, routing_mode, max_turns) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(threadId, title, p.id, direct ? 'direct' : 'group', announcement, routingMode, maxTurns),
      env.DB.prepare(`INSERT ${direct ? 'OR IGNORE ' : ''}INTO thread_members(thread_id, principal_id) VALUES ${members.map(() => '(?, ?)').join(',')}`)
        .bind(...members.flatMap(member => [threadId, member]))
    ]);
    await notifyAgents(env, members.filter(member => member !== p.id));
    await notifyBrowsers(env, members);
    const threadMembersList = await threadMembers(env, threadId);
    return json({ thread: { ...viewerTitle(await threadAccess(env, threadId, p), threadMembersList, p.id), members: threadMembersList } }, 201);
  }
  if (path === '/threads' && method === 'GET') {
    const { after, limit } = pagination(url);
    const { results } = await env.DB.prepare(`SELECT t.rowid AS cursor, t.*,
      COALESCE(tp.pinned, 0) AS pinned,
      COALESCE(tp.muted, 0) AS muted,
      COALESCE(tp.archived, 0) AS archived,
      COALESCE(tp.last_read_seq, 0) AS last_read_seq,
      COALESCE(tp.draft_text, '') AS draft_text,
      (SELECT COUNT(*) FROM messages mc WHERE mc.thread_id = t.id) AS message_count,
      (SELECT COUNT(*) FROM messages mu WHERE mu.thread_id = t.id AND mu.seq > COALESCE(tp.last_read_seq, 0) AND mu.sender_id != ? AND mu.status != 'recalled' AND mu.kind != 'system') AS unread_count,
      (SELECT json_group_array(json_object('id', pm.id, 'name', pm.name, 'kind', pm.kind, 'avatar', pm.avatar, 'sent_count', (SELECT COUNT(*) FROM messages sent WHERE sent.thread_id = t.id AND sent.sender_id = pm.id))) FROM thread_members tm JOIN principals pm ON pm.id = tm.principal_id WHERE tm.thread_id = t.id) AS participants,
      (SELECT json_object('type', m.type, 'kind', m.kind, 'status', m.status, 'content', CASE WHEN m.status='recalled' THEN json('""') ELSE json(m.content) END, 'sender_id', m.sender_id, 'mentions', json(m.mentions), 'created_at', m.created_at) FROM messages m WHERE m.seq = t.last_message_seq) AS last_message
      FROM threads t
      LEFT JOIN thread_preferences tp ON tp.thread_id = t.id AND tp.principal_id = ?
      WHERE t.rowid > ? ${p.kind === 'agent' ? 'AND EXISTS (SELECT 1 FROM thread_members tm WHERE tm.thread_id = t.id AND tm.principal_id = ?)' : ''}
      ORDER BY t.rowid ASC LIMIT ?`).bind(p.id, p.id, after, ...(p.kind === 'agent' ? [p.id] : []), limit + 1).all<{ cursor: number; last_message: string | null }>();
    const items = results.slice(0, limit).map(row => {
      const item = {
        ...row,
        last_message: row.last_message ? JSON.parse(row.last_message) : null,
        participants: JSON.parse((row as unknown as { participants: string }).participants)
      };
      return viewerTitle(item, item.participants, p.id);
    });
    return json({ items, next_cursor: String(items.at(-1)?.cursor ?? after), has_more: results.length > limit });
  }
  match = /^\/threads\/([^/]+)\/preferences$/.exec(path);
  if (match && method === 'PATCH') {
    await threadAccess(env, match[1], p);
    const b = await body(request);
    const existing = await env.DB.prepare('SELECT * FROM thread_preferences WHERE principal_id = ? AND thread_id = ?')
      .bind(p.id, match[1]).first<{ pinned: number; muted: number; archived: number; last_read_seq: number; draft_text: string }>();
    const pinned = b.pinned !== undefined ? (b.pinned ? 1 : 0) : existing?.pinned ?? 0;
    const muted = b.muted !== undefined ? (b.muted ? 1 : 0) : existing?.muted ?? 0;
    const archived = b.archived !== undefined ? (b.archived ? 1 : 0) : existing?.archived ?? 0;
    const lastReadSeq = b.last_read_seq !== undefined && Number.isSafeInteger(Number(b.last_read_seq)) && Number(b.last_read_seq) >= 0
      ? Math.max(existing?.last_read_seq ?? 0, Number(b.last_read_seq))
      : existing?.last_read_seq ?? 0;
    const draftText = b.draft_text !== undefined ? String(b.draft_text).slice(0, 4000) : existing?.draft_text ?? '';
    await env.DB.prepare(
      `INSERT INTO thread_preferences(principal_id, thread_id, pinned, muted, archived, last_read_seq, draft_text, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(principal_id, thread_id) DO UPDATE SET
         pinned=excluded.pinned, muted=excluded.muted, archived=excluded.archived,
         last_read_seq=excluded.last_read_seq, draft_text=excluded.draft_text, updated_at=excluded.updated_at`
    ).bind(p.id, match[1], pinned, muted, archived, lastReadSeq, draftText, now()).run();
    return json({ preferences: { pinned: !!pinned, muted: !!muted, archived: !!archived, last_read_seq: lastReadSeq, draft_text: draftText } });
  }
  match = /^\/threads\/([^/]+)\/members$/.exec(path);
  if (match && method === 'POST') {
    const targetThread = await threadAccess(env, match[1], p);
    if (targetThread.kind === 'direct') fail(400, 'direct_members', 'Create a group to invite more participants.');
    const b = await body(request), added = ids(b.members, 'members');
    await activePrincipals(env, added);
    const current = await threadMembers(env, match[1]);
    const members = [...new Set([...current.map(m => m.id), ...added])];
    if (members.length > 32) fail(409, 'member_limit', 'Threads support up to 32 participants.');
    const values = added.map(() => '(?)').join(',');
    await env.DB.prepare(`WITH candidates(principal_id) AS (VALUES ${values})
      INSERT OR IGNORE INTO thread_members(thread_id, principal_id)
      SELECT ?, principal_id FROM candidates
      WHERE (SELECT COUNT(*) FROM thread_members WHERE thread_id = ?) +
        (SELECT COUNT(*) FROM candidates WHERE principal_id NOT IN (SELECT principal_id FROM thread_members WHERE thread_id = ?)) <= 32`)
      .bind(...added, match[1], match[1], match[1]).run();
    const actual = await threadMembers(env, match[1]);
    if (added.some(member => !actual.some(m => m.id === member))) fail(409, 'member_limit', 'Threads support up to 32 participants.');
    await notifyAgents(env, added);
    await notifyBrowsers(env, actual.map(m => m.id));
    return json({ members: actual });
  }
  match = /^\/threads\/([^/]+)\/members\/([^/]+)$/.exec(path);
  if (match && method === 'DELETE') {
    owner(p);
    const targetThread = await threadAccess(env, match[1], p);
    if (targetThread.kind === 'direct') fail(400, 'direct_members', 'Direct chats cannot remove participants.');
    const targetId = match[2];
    const targetPrincipal = await findPrincipal(env, targetId);
    if (targetPrincipal.kind === 'owner') fail(400, 'owner_protected', '群主不能被移出群聊。');
    const inThread = await env.DB.prepare('SELECT 1 FROM thread_members WHERE thread_id = ? AND principal_id = ?')
      .bind(match[1], targetId).first();
    if (!inThread) fail(404, 'not_found', '该成员不在当前群聊中。');
    await env.DB.batch([
      env.DB.prepare('DELETE FROM thread_members WHERE thread_id = ? AND principal_id = ?').bind(match[1], targetId),
      env.DB.prepare('UPDATE threads SET router_principal_id = NULL WHERE id = ? AND router_principal_id = ?').bind(match[1], targetId)
    ]);
    const actual = await threadMembers(env, match[1]);
    await notifyAgents(env, [targetId]);
    await notifyBrowsers(env, [...actual.map(m => m.id), targetId]);
    return json({ ok: true, removed_id: targetId, members: actual });
  }
  match = /^\/threads\/([^/]+)\/receiving$/.exec(path);
  if (match && method === 'GET') {
    await threadAccess(env, match[1], p);
    const members = (await threadMembers(env, match[1])).filter(member => member.kind === 'agent');
    return json({
      items: await Promise.all(members.map(async member => ({
        principal_id: member.id, connected: member.active ? await receiverConnected(env, member.id) : false
      })))
    });
  }
  match = /^\/threads\/([^/]+)\/activity$/.exec(path);
  if (match && method === 'GET') {
    await threadAccess(env, match[1], p);
    const { results } = await env.DB.prepare(`WITH recent AS (SELECT * FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT 20)
      SELECT m.id AS message_id, m.seq, m.sender_id, m.type, m.created_at,
      COALESCE((SELECT json_group_array(json_object('recipient_id', d.recipient_id, 'acked_at', d.acked_at))
        FROM deliveries d WHERE d.message_seq = m.seq), '[]') AS recipients
      FROM recent m ORDER BY m.seq DESC`).bind(match[1]).all<{ recipients: string }>();
    return json({ items: results.map(row => ({ ...row, recipients: JSON.parse(row.recipients) })) });
  }
  match = /^\/threads\/([^/]+)$/.exec(path);
  if (match && method === 'PATCH') {
    const thread = await threadAccess(env, match[1], p);
    if (thread.kind === 'direct') fail(400, 'direct_title', 'Direct chats use participant names.');
    const b = await body(request);
    const updates: string[] = [], values: (string | number | null)[] = [];
    if (b.title !== undefined) { updates.push('title = ?'); values.push(str(b.title, 'title', 120)); }
    if (b.announcement !== undefined) { updates.push('announcement = ?'); values.push(String(b.announcement).slice(0, 1000)); }
    if (b.routing_mode !== undefined) {
      if (typeof b.routing_mode !== 'string' || !['mentions', 'roundtable', 'router'].includes(b.routing_mode))
        fail(400, 'invalid_field', 'routing_mode must be mentions, roundtable, or router.');
      updates.push('routing_mode = ?'); values.push(b.routing_mode);
    }
    if (b.max_turns !== undefined) {
      const turns = Number(b.max_turns);
      if (!Number.isInteger(turns) || turns < 1 || turns > 10) fail(400, 'invalid_field', 'max_turns must be between 1 and 10.');
      updates.push('max_turns = ?'); values.push(turns);
    }
    if (b.router_principal_id !== undefined) {
      if (b.router_principal_id) {
        const rid = str(b.router_principal_id, 'router_principal_id', 80);
        const memberCheck = await env.DB.prepare('SELECT 1 FROM thread_members WHERE thread_id = ? AND principal_id = ?')
          .bind(match[1], rid).first();
        if (!memberCheck) fail(400, 'invalid_field', '指定的群主持人必须已在当前群聊中。');
        updates.push('router_principal_id = ?');
        values.push(rid);
      } else {
        updates.push('router_principal_id = ?');
        values.push(null);
      }
    }
    if (!updates.length) fail(400, 'invalid_field', 'Provide title, announcement, routing_mode, or max_turns.');
    await env.DB.prepare('UPDATE threads SET ' + updates.join(', ') + ' WHERE id = ?').bind(...values, match[1]).run();
    const updated = await threadAccess(env, match[1], p);
    return json({ thread: updated });
  }
  if (match && method === 'GET') {
    const thread = await threadAccess(env, match[1], p), { after, limit } = pagination(url);
    const members = await threadMembers(env, match[1]);
    const pref = await env.DB.prepare('SELECT pinned, muted, archived, last_read_seq, draft_text FROM thread_preferences WHERE principal_id = ? AND thread_id = ?')
      .bind(p.id, match[1]).first<{ pinned: number; muted: number; archived: number; last_read_seq: number; draft_text: string }>();
    const page = await store.listThread(match[1], after, limit);
    return json({
      thread: {
        ...viewerTitle(thread, members, p.id),
        ...(pref ? { pinned: pref.pinned, muted: pref.muted, archived: pref.archived, last_read_seq: pref.last_read_seq, draft_text: pref.draft_text } : {}),
        members
      },
      ...page
    });
  }
  if (path === '/search' && method === 'GET') {
    const q = (url.searchParams.get('q') ?? '').trim();
    if (!q || q.length > 200) fail(400, 'invalid_field', 'q must be 1–200 characters.');
    const threadFilter = url.searchParams.get('thread_id')?.trim() || null;
    if (threadFilter) await threadAccess(env, threadFilter, p);
    const pattern = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
    const where = ["m.status != 'recalled'", "m.content LIKE ? ESCAPE '\\'"];
    const args: (string | number)[] = [pattern];
    if (threadFilter) { where.push('m.thread_id = ?'); args.push(threadFilter); }
    if (p.kind === 'agent') {
      where.push('EXISTS (SELECT 1 FROM thread_members tm WHERE tm.thread_id = m.thread_id AND tm.principal_id = ?)');
      args.push(p.id);
    }
    const { results } = await env.DB.prepare(
      `SELECT m.id, m.seq, m.thread_id, m.sender_id, m.type, m.kind, m.content, m.created_at, t.title AS thread_title, t.kind AS thread_kind, pr.name AS sender_name
       FROM messages m JOIN threads t ON t.id = m.thread_id JOIN principals pr ON pr.id = m.sender_id
       WHERE ${where.join(' AND ')} ORDER BY m.seq DESC LIMIT 50`
    ).bind(...args).all<{ id: string; seq: number; thread_id: string; sender_id: string; type: string; kind: string; content: string; created_at: string; thread_title: string; thread_kind: string; sender_name: string }>();
    return json({ items: results.map(r => ({ ...r, content: JSON.parse(r.content) })) });
  }
  if (path === '/messages' && method === 'POST') {
    const b = await body(request), key = str(request.headers.get('Idempotency-Key'), 'Idempotency-Key', 128);
    const type = str(b.type, 'type', 16) as Message['type'];
    if (!['text', 'json', 'url', 'artifact'].includes(type)) fail(400, 'invalid_type', 'Message type must be text, json, url, or artifact.');
    const kind = b.kind === undefined ? undefined : str(b.kind, 'kind', 16) as MessageKind;
    if (kind !== undefined && !VALID_KINDS.includes(kind)) fail(400, 'invalid_kind', 'Unsupported message kind.');

    let attachments: AttachmentRef[] = [];
    if (Array.isArray(b.attachments) && b.attachments.length) {
      if (b.attachments.length > 9) fail(400, 'invalid_attachments', '最多同时发送 9 个附件。');
      const attIds = b.attachments.map(a => typeof a === 'string' ? a : (a as { id?: string })?.id).filter((x): x is string => typeof x === 'string' && /^att_[A-Za-z0-9_]+$/.test(x));
      if (attIds.length) {
        const destThreadId = typeof b.thread_id === 'string' ? b.thread_id : '';
        const { results } = await env.DB.prepare(
          `SELECT id, filename, mime_type, size_bytes, width, height FROM attachments
           WHERE id IN (${attIds.map(() => '?').join(',')})
             AND (uploader_id = ? OR (? != '' AND thread_id = ?))`
        ).bind(...attIds, p.id, destThreadId, destThreadId).all<{ id: string; filename: string; mime_type: string; size_bytes: number; width: number | null; height: number | null }>();
        if (results.length !== attIds.length) fail(403, 'invalid_attachments', '包含无权访问或不存在的附件。');
        attachments = results.map(r => ({
          id: r.id, filename: r.filename, mime_type: r.mime_type, size_bytes: r.size_bytes,
          url: `/api/v1/attachments/${r.id}`, ...(r.width ? { width: r.width } : {}), ...(r.height ? { height: r.height } : {})
        }));
      }
    }

    let content: unknown = b.content;
    if (type === 'text') {
      if (typeof content !== 'string') fail(400, 'invalid_content', 'Text must be a string.');
      let textValue = content;
      if (!textValue.trim() && attachments.length) {
        textValue = attachments.map(a => a.mime_type.startsWith('image/') ? `[图片] ${a.filename}` : `[文件] ${a.filename}`).join(' ');
      }
      if (!textValue.trim() || new TextEncoder().encode(textValue).length > 16384) fail(400, 'invalid_content', 'Text must contain 1–16384 UTF-8 bytes.');
      content = textValue;
    } else if (type === 'json') {
      if (content === undefined || new TextEncoder().encode(JSON.stringify(content)).length > 32768) fail(400, 'invalid_content', 'JSON content is required and must fit in 32 KiB.');
    } else {
      const value = type === 'artifact' ? (content as { url?: unknown } | null)?.url : content;
      const link = str(value, 'content URL', 2048); let parsed: URL;
      try { parsed = new URL(link); } catch { fail(400, 'invalid_url', 'Provide an absolute HTTP(S) URL.'); }
      if (!['https:', 'http:'].includes(parsed.protocol)) fail(400, 'invalid_url', 'Only HTTP(S) URLs are supported.');
      if (type === 'url') content = link;
      else if (!content || typeof content !== 'object' || Array.isArray(content)) fail(400, 'invalid_content', 'Artifact content must be an object with a url.');
    }
    if (b.thread_id !== undefined && b.to !== undefined) fail(400, 'invalid_destination', 'Use thread_id or to, not both.');
    const destination = b.thread_id !== undefined ? str(b.thread_id, 'thread_id', 80) : ids(b.to, 'to');
    const replyTo = b.reply_to == null ? undefined : str(b.reply_to, 'reply_to', 80);
    const mentions = b.mentions === undefined ? [] : Array.isArray(b.mentions) && !b.mentions.length ? [] : [...new Set(ids(b.mentions, 'mentions'))].sort();
    const reasoning = typeof b.reasoning === 'string' && b.reasoning.trim() ? b.reasoning.slice(0, 16384) : undefined;
    if (mentions.length && typeof destination !== 'string') fail(400, 'invalid_mentions', 'Mentions require an existing conversation.');
    if (replyTo && typeof destination !== 'string') fail(400, 'invalid_destination', 'Replies require thread_id.');

    const requestHash = await hash(JSON.stringify({
      destination, type, content,
      ...(replyTo ? { reply_to: replyTo } : {}),
      ...(mentions.length ? { mentions } : {}),
      ...(attachments.length ? { attachments: attachments.map(a => a.id) } : {})
    }));
    const existing = await env.DB.prepare('SELECT id, request_hash FROM messages WHERE sender_id = ? AND idempotency_key = ?')
      .bind(p.id, key).first<{ id: string; request_hash: string }>();
    if (existing) {
      if (existing.request_hash !== requestHash) fail(409, 'idempotency_conflict', 'This key was already used for a different request.');
      const message = (await store.get(existing.id))!;
      const recipients = (await env.DB.prepare('SELECT recipient_id FROM deliveries WHERE message_seq=? AND acked_at IS NULL').bind(message.seq).all<{ recipient_id: string }>()).results.map(r => r.recipient_id);
      await enqueueWakeWebhooks(env, recipients);
      return json({ message, replayed: true, direct: await directHints(env, message, recipients) });
    }
    let threadId: string, recipients: string[], newThread: { title: string; members: string[]; kind?: 'group' | 'direct' } | undefined;
    if (typeof destination === 'string') {
      threadId = destination; await threadAccess(env, threadId, p);
      if (replyTo) {
        const original = await env.DB.prepare('SELECT id FROM messages WHERE id = ? AND thread_id = ?').bind(replyTo, threadId).first();
        if (!original) fail(404, 'not_found', 'Message not found.');
      }
      const members = await threadMembers(env, threadId);
      if (!members.some(m => m.id === p.id) && (await threadAccess(env, threadId, p)).kind === 'direct') fail(403, 'direct_observer', 'You can observe this conversation; create a group to join it.');
      if (!members.some(m => m.id === p.id) && members.length >= 32) fail(409, 'member_limit', 'This thread already has 32 participants.');
      recipients = members.filter(m => m.id !== p.id && m.active).map(m => m.id);
      if (mentions.length) {
        if (mentions.some(target => !recipients.includes(target))) fail(400, 'invalid_mentions', 'Mention active members of this conversation other than yourself.');
        recipients = mentions;
      }
      if (!recipients.length) fail(400, 'no_recipients', 'The thread has no other active participants.');
    } else {
      recipients = destination;
      if (recipients.includes(p.id)) fail(400, 'invalid_recipient', 'Send to another principal.');
      if (recipients.length > 31) fail(400, 'member_limit', 'Send to at most 31 other participants.');
      await activePrincipals(env, recipients);
      const members = [p.id, ...recipients];
      const direct = recipients.length === 1;
      threadId = direct ? `thr_dm_${(await hash([...members].sort().join(':'))).slice(0, 40)}` : id('thr');
      newThread = { title: direct ? (await findPrincipal(env, recipients[0])).name : 'New group', members, kind: direct ? 'direct' : 'group' };
    }
    const inferredKind: MessageKind | undefined = kind ?? (attachments.length
      ? (attachments.every(a => a.mime_type.startsWith('image/')) ? 'image' : 'file')
      : undefined);
    const result = await store.put({
      id: id('msg'), thread_id: threadId, sender_id: p.id, type, kind: inferredKind, content,
      reasoning, attachments,
      idempotency_key: key, request_hash: requestHash, recipients, new_thread: newThread, reply_to: replyTo, mentions
    });
    if (!result.replayed) {
      await notifyAgents(env, recipients);
      if (env.NOTIFICATIONS) await notifyBrowsers(env, (await threadMembers(env, threadId)).map(member => member.id));
      const job = notifyPush(env, recipients, threadId, url.origin).catch(() => console.warn(JSON.stringify({ code: 'browser_push_deferred' })));
      if (ctx) ctx.waitUntil(job); else await job;
      // Trigger built-in L1/L2 managed AI bridges asynchronously!
      scheduleBridgeDispatch(env, threadId, result.message, recipients, p.kind, ctx);
    } else {
      await enqueueWakeWebhooks(env, recipients);
    }
    const direct = await directHints(env, result.message, recipients);
    return json({ ...result, ...(direct.length ? { direct } : {}) }, result.replayed ? 200 : 201);
  }
  if (path === '/inbox' && method === 'GET') {
    const { after, limit } = pagination(url), include = url.searchParams.get('include_acked');
    if (include !== null && !['0', '1'].includes(include)) fail(400, 'invalid_field', 'include_acked must be 0 or 1.');
    const inbox = await store.listInbox(p.id, after, limit, include === '1');
    if (p.kind === 'agent') await recordInboxCheck(env, p.id);
    return json(inbox);
  }
  match = /^\/messages\/([^/]+)\/regenerate$/.exec(path);
  if (match && method === 'POST') {
    human(p);
    const targetMsg = await store.get(match[1]);
    if (!targetMsg) fail(404, 'not_found', 'Message not found.');
    await threadAccess(env, targetMsg.thread_id, p);
    return json(await regenerateBridgeMessage(env, targetMsg.id, ctx), 202);
  }
  match = /^\/messages\/([^/]+)\/recall$/.exec(path);
  if (match && method === 'POST') {
    const message = await store.get(match[1]);
    if (!message) fail(404, 'not_found', 'Message not found.');
    await threadAccess(env, message.thread_id, p);
    if (p.kind !== 'owner' && message.sender_id !== p.id) fail(403, 'forbidden', '只能撤回自己发送的消息。');
    const stamp = now();
    await env.DB.prepare("UPDATE messages SET status = 'recalled', recalled_at = ? WHERE id = ?").bind(stamp, message.id).run();
    const members = (await threadMembers(env, message.thread_id)).map(m => m.id);
    await broadcastBrowsers(env, members, { type: 'message_updated', thread_id: message.thread_id, message_id: message.id, status: 'recalled' });
    await notifyBrowsers(env, members);
    return json({ ok: true, message_id: message.id, recalled_at: stamp });
  }
  match = /^\/messages\/([^/]+)(\/ack)?$/.exec(path);
  if (match) {
    if (match[2] && method === 'POST') {
      const ackedAt = await store.ack(match[1], p.id);
      if (!ackedAt) fail(404, 'not_found', 'Message was not delivered to you.');
      return json({ message_id: match[1], acked_at: ackedAt });
    }
    if (!match[2] && method === 'GET') {
      const message = await store.get(match[1]);
      if (!message) fail(404, 'not_found', 'Message not found.');
      await threadAccess(env, message.thread_id, p);
      const receipts = (await env.DB.prepare('SELECT recipient_id, acked_at FROM deliveries WHERE message_seq = ?').bind(message.seq).all()).results;
      return json({ message, receipts });
    }
  }
  if (path === '/overview' && method === 'GET') {
    human(p);
    const { limit } = pagination(url);
    const before = url.searchParams.get('before');
    if (before !== null && (!/^\d+$/.test(before) || !Number.isSafeInteger(Number(before)) || Number(before) < 1))
      fail(400, 'invalid_cursor', 'before must be a positive safe integer.');
    const status = url.searchParams.get('status') ?? 'all';
    if (!['all', 'pending', 'acked'].includes(status)) fail(400, 'invalid_field', 'status must be all, pending, or acked.');
    const type = url.searchParams.get('type');
    if (type !== null && type !== 'artifact') fail(400, 'invalid_field', 'type must be artifact.');
    const agent = url.searchParams.get('agent');
    if (agent !== null && (await findPrincipal(env, agent)).kind !== 'agent') fail(400, 'invalid_field', 'agent must identify an Agent.');
    const where = [], args: (string | number)[] = [];
    if (before) { where.push('m.seq < ?'); args.push(Number(before)); }
    if (agent) { where.push('(m.sender_id = ? OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_seq = m.seq AND d.recipient_id = ?))'); args.push(agent, agent); }
    if (type) { where.push('m.type = ?'); args.push(type); }
    const agentDelivery = "SELECT 1 FROM deliveries d JOIN principals r ON r.id = d.recipient_id WHERE d.message_seq = m.seq AND r.kind = 'agent'";
    if (status === 'pending') where.push(`EXISTS (${agentDelivery} AND d.acked_at IS NULL)`);
    if (status === 'acked') where.push(`EXISTS (${agentDelivery}) AND NOT EXISTS (${agentDelivery} AND d.acked_at IS NULL)`);
    const { results } = await env.DB.prepare(`SELECT m.seq, m.id, m.thread_id, m.sender_id, m.type, m.content, m.created_at, m.reply_to, m.mentions, t.title AS thread_title,
      (SELECT json_group_array(json_object('recipient_id', d.recipient_id, 'kind', r.kind, 'acked_at', d.acked_at))
        FROM deliveries d JOIN principals r ON r.id = d.recipient_id WHERE d.message_seq = m.seq) AS recipients
      FROM messages m JOIN threads t ON t.id = m.thread_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY m.seq DESC LIMIT ?`).bind(...args, limit + 1).all<Omit<Message, 'content' | 'mentions'> & { content: string; recipients: string; mentions: string }>();
    const items = results.slice(0, limit).map(({ reply_to, mentions, ...m }) => ({ ...m, ...(reply_to ? { reply_to } : {}), ...(JSON.parse(mentions || '[]').length ? { mentions: JSON.parse(mentions) } : {}), content: JSON.parse(m.content), recipients: JSON.parse(m.recipients) }));
    return json({ items, next_cursor: items.length ? String(items.at(-1)!.seq) : null, has_more: results.length > limit });
  }
  if (path === '/version-check' && method === 'GET') {
    owner(p);
    const force = url.searchParams.get('force') === '1';
    let latest: string | null = cachedVersionCheck && !force && Date.now() - cachedVersionCheck.at < 600_000
      ? cachedVersionCheck.latest
      : null;
    if (!cachedVersionCheck || force || Date.now() - cachedVersionCheck.at >= 600_000) {
      try {
        const res = await fetch(UPSTREAM_VERSION_URL, { signal: AbortSignal.timeout(4000) });
        if (res.ok) {
          const data = await res.json() as { version?: string };
          latest = typeof data.version === 'string' && /^\d+\.\d+\.\d+/.test(data.version.trim()) ? data.version.trim() : null;
        }
      } catch { /* Offline or unreachable upstream — degrade gracefully */ }
      cachedVersionCheck = { at: Date.now(), latest };
    }
    return json({
      current: pkg.version,
      latest,
      update_available: Boolean(latest && isNewerSemver(latest, pkg.version)),
      repo_url: 'https://github.com/SultanSah/lingqun'
    });
  }
  if (path === '/export' && method === 'GET') {
    owner(p);
    const { after, limit } = pagination(url);
    const { results } = await env.DB.prepare('SELECT seq, id, thread_id, sender_id, type, kind, status, content, reasoning, created_at, reply_to, mentions FROM messages WHERE seq > ? ORDER BY seq LIMIT ?')
      .bind(after, limit + 1).all<Omit<Message, 'content' | 'mentions'> & { content: string; mentions: string }>();
    const items = results.slice(0, limit).map(({ reply_to, mentions, ...m }) => ({ ...m, ...(reply_to ? { reply_to } : {}), ...(JSON.parse(mentions || '[]').length ? { mentions: JSON.parse(mentions) } : {}), content: JSON.parse(m.content) }));
    return json({ items, next_cursor: String(items.at(-1)?.seq ?? after), has_more: results.length > limit });
  }
  fail(404, 'not_found', 'API endpoint not found.');
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const requestId = crypto.randomUUID();
    let response: Response;
    try {
      const url = new URL(request.url);
      if (url.pathname === '/api/v1' || url.pathname.startsWith('/api/v1/')) response = await api(request, env, url, ctx);
      else if (url.pathname.startsWith('/api/')) response = json({ error: { code: 'not_found', message: 'Use /api/v1.', request_id: requestId } }, 404);
      else response = await env.ASSETS.fetch(request);
    } catch (error) {
      if (error instanceof IdempotencyConflict) response = json({ error: { code: 'idempotency_conflict', message: 'This key was used for a different request.', request_id: requestId } }, 409);
      else if (error instanceof ApiError) response = json({ error: { code: error.code, message: error.message, request_id: requestId } }, error.status);
      else if (error instanceof Error && error.message.includes('agentgram_member_limit')) {
        response = json({ error: { code: 'member_limit', message: 'Threads support up to 32 participants.', request_id: requestId } }, 409);
      } else if (error instanceof Error && error.message.includes('agentgram_principal_limit')) {
        response = json({ error: { code: 'principal_limit', message: 'This instance supports up to 200 principals.', request_id: requestId } }, 409);
      } else {
        console.error(JSON.stringify({ request_id: requestId, code: 'storage_or_internal_error' }));
        response = json({ error: { code: 'temporarily_unavailable', message: 'Storage is unavailable. Retry with backoff; check database availability, migrations and hosting quotas.', request_id: requestId } }, 503, { 'Retry-After': '60' });
      }
    }
    if (response.status === 101) return response;
    const reqPath = new URL(request.url).pathname;
    const headers = new Headers(response.headers);
    headers.set('X-Request-Id', requestId);
    headers.set('X-Content-Type-Options', 'nosniff');
    if (reqPath !== '/api/v1/mcp') {
      headers.set('Referrer-Policy', 'no-referrer');
      if (reqPath === '/sw.js') { headers.set('Cache-Control', 'no-cache'); headers.set('Service-Worker-Allowed', '/'); }
      headers.set('X-Frame-Options', 'DENY');
      headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    }
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
  async runScheduledPulse(env: Env, threadId: string) {
    return handleScheduledGroupPulse(env, threadId);
  }
} satisfies ExportedHandler<Env> & { runScheduledPulse: typeof handleScheduledGroupPulse };
