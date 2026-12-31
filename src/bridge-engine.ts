import type { AgentBridgeRow, BridgeAdapterType, Env, Message, Principal } from './types';
import { D1MessageStore } from './store';
import { avatarValue } from './avatar';
import { body, fail, hash, id, owner, secret, str } from './security';
import { decryptSecret, encryptSecret, hasIndependentMasterKey } from './crypto-vault';
import { BRIDGE_PRESETS, validateBridgeUrl } from './bridge-presets';
import { broadcastBrowsers, broadcastToViewers, notifyAgents, notifyBrowsers, resolveBrowserViewers } from './realtime';
import { loadAttachmentDataUrl } from './attachments';

const VALID_ADAPTERS: BridgeAdapterType[] = ['openai', 'anthropic', 'gemini', 'coze', 'dify', 'fastgpt', 'webhook'];
const encoder = new TextEncoder();

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
});
const todayKey = () => new Date().toISOString().slice(0, 10);
const safeParse = (raw: string | null | undefined) => { try { return raw ? JSON.parse(raw) : {}; } catch { return {}; } };

// UTF-8 byte-safe truncation so Chinese text never exceeds the 16,384-byte wire limit or splits surrogate pairs.
export function truncateUtf8(input: string, maxBytes: number): string {
  if (encoder.encode(input).byteLength <= maxBytes) return input;
  let lo = 0, hi = input.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (encoder.encode(input.slice(0, mid)).byteLength <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let cut = input.slice(0, lo);
  if (cut.length && cut.charCodeAt(cut.length - 1) >= 0xd800 && cut.charCodeAt(cut.length - 1) <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return cut;
}

// Strict @mention extraction ignoring fenced code blocks and preferring longest names first.
export function extractMentions(text: string, members: Principal[], selfId: string): string[] {
  const proseOnly = text.replace(/```[\s\S]*?```/g, ' ');
  const candidates = members
    .filter(m => m.id !== selfId && m.active)
    .sort((a, b) => b.name.length - a.name.length);
  const found = new Set<string>();
  let remaining = proseOnly;
  for (const m of candidates) {
    const escaped = m.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[\\s(（【「『])@${escaped}(?=$|[\\s.,!?，。！？:：;；)）】」』])`, 'iu');
    if (re.test(remaining)) {
      found.add(m.id);
      remaining = remaining.replace(new RegExp(`@${escaped}`, 'giu'), ' ');
    }
  }
  return [...found];
}

export function estimateTokens(text: string): number {
  const bytes = encoder.encode(text).byteLength;
  return Math.max(1, Math.ceil(bytes / 3));
}

function publicBridge(row: AgentBridgeRow, usage?: { call_count: number; prompt_tokens: number; completion_tokens: number } | null) {
  return {
    principal_id: row.principal_id,
    adapter_type: row.adapter_type,
    provider_preset: row.provider_preset,
    base_url: row.base_url,
    model: row.model,
    has_secret: Boolean(row.encrypted_secret),
    system_prompt: row.system_prompt,
    extra_config: safeParse(row.extra_config),
    context_messages: row.context_messages,
    max_tokens: row.max_tokens,
    temperature: row.temperature,
    daily_call_limit: row.daily_call_limit,
    enabled: Boolean(row.enabled),
    last_error: row.last_error,
    last_used_at: row.last_used_at,
    today_calls: usage?.call_count ?? 0,
    today_tokens: (usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function clampNumber(value: unknown, fallback: number, min: number, max: number, integer = false): number {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < min || num > max) return fallback;
  return integer ? Math.round(num) : num;
}

export async function bridgeRoutes(request: Request, env: Env, path: string, principal: Principal): Promise<Response | null> {
  if (path === '/bridges/presets' && request.method === 'GET') {
    return json({ items: BRIDGE_PRESETS });
  }
  if (path === '/bridges' && request.method === 'GET') {
    if (principal.kind === 'agent') fail(403, 'human_required', '仅人类成员可查看智能体桥接列表。');
    const day = todayKey();
    const { results } = await env.DB.prepare(
      `SELECT b.*, u.call_count, u.prompt_tokens, u.completion_tokens
       FROM agent_bridges b
       LEFT JOIN agent_usage_daily u ON u.principal_id = b.principal_id AND u.day = ?
       ORDER BY b.created_at DESC`
    ).bind(day).all<AgentBridgeRow & { call_count?: number; prompt_tokens?: number; completion_tokens?: number }>();
    return json({
      vault: { independent_master_key: hasIndependentMasterKey(env) },
      items: results.map(r => publicBridge(r, {
        call_count: r.call_count ?? 0,
        prompt_tokens: r.prompt_tokens ?? 0,
        completion_tokens: r.completion_tokens ?? 0
      }))
    });
  }

  if (path === '/bridges/reencrypt' && request.method === 'POST') {
    owner(principal);
    const { results } = await env.DB.prepare(
      'SELECT principal_id, encrypted_secret FROM agent_bridges WHERE encrypted_secret IS NOT NULL'
    ).all<{ principal_id: string; encrypted_secret: string }>();
    let migrated = 0;
    let failed = 0;
    const now = new Date().toISOString();
    for (const row of results) {
      try {
        const plain = await decryptSecret(env, row.encrypted_secret);
        if (!plain) continue;
        const fresh = await encryptSecret(env, plain);
        await env.DB.prepare('UPDATE agent_bridges SET encrypted_secret = ?, updated_at = ? WHERE principal_id = ?')
          .bind(fresh, now, row.principal_id).run();
        migrated++;
      } catch {
        failed++;
      }
    }
    return json({
      ok: failed === 0,
      independent_master_key: hasIndependentMasterKey(env),
      total: results.length,
      migrated,
      failed
    });
  }

  if (path === '/bridges' && request.method === 'POST') {
    owner(principal);
    const b = await body(request);
    const name = str(b.name, 'name', 80);
    const description = b.description === undefined || b.description === '' ? '' : str(b.description, 'description', 500);
    const avatar = b.avatar === undefined ? null : avatarValue(b.avatar);
    const adapterType = str(b.adapter_type, 'adapter_type', 24) as BridgeAdapterType;
    if (!VALID_ADAPTERS.includes(adapterType)) fail(400, 'invalid_adapter', '不支持的智能体适配器类型。');
    const preset = typeof b.provider_preset === 'string' && b.provider_preset.trim() ? b.provider_preset.trim().slice(0, 40) : 'custom';
    const allowLocal = preset === 'ollama';
    const baseUrl = validateBridgeUrl(str(b.base_url, 'base_url', 2048), env, allowLocal);
    const model = typeof b.model === 'string' ? b.model.trim().slice(0, 160) : '';
    const rawSecret = typeof b.api_key === 'string' ? b.api_key.trim() : '';
    const encryptedSecret = rawSecret ? await encryptSecret(env, rawSecret) : null;
    const systemPrompt = typeof b.system_prompt === 'string' ? b.system_prompt.slice(0, 8000) : '';
    const extraConfig = b.extra_config && typeof b.extra_config === 'object' && !Array.isArray(b.extra_config) ? JSON.stringify(b.extra_config) : '{}';
    const contextMessages = clampNumber(b.context_messages, 20, 2, 60, true);
    const maxTokens = clampNumber(b.max_tokens, 4096, 128, 32768, true);
    const temperature = clampNumber(b.temperature, 0.7, 0, 2, false);
    const dailyCallLimit = clampNumber(b.daily_call_limit, 200, 1, 10000, true);
    const enabled = b.enabled === false ? 0 : 1;

    const count = await env.DB.prepare('SELECT COUNT(*) AS count FROM principals').first<{ count: number }>();
    if ((count?.count ?? 0) >= 200) fail(409, 'principal_limit', '当前实例最多支持 200 个联系人。');

    const agentId = id('agt'), tokenId = id('tok'), token = secret('agt');
    await env.DB.batch([
      env.DB.prepare("INSERT INTO principals(id, name, kind, description, avatar, active) VALUES (?, ?, 'agent', ?, ?, 1)")
        .bind(agentId, name, description, avatar),
      env.DB.prepare("INSERT INTO tokens(id, principal_id, hash, label, kind) VALUES (?, ?, ?, 'Managed bridge identity', 'access')")
        .bind(tokenId, agentId, await hash(token)),
      env.DB.prepare(
        `INSERT INTO agent_bridges(principal_id, adapter_type, provider_preset, base_url, model, encrypted_secret, system_prompt, extra_config, context_messages, max_tokens, temperature, daily_call_limit, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(agentId, adapterType, preset, baseUrl, model, encryptedSecret, systemPrompt, extraConfig, contextMessages, maxTokens, temperature, dailyCallLimit, enabled)
    ]);

    const createdPrincipal = await env.DB.prepare('SELECT * FROM principals WHERE id = ?').bind(agentId).first<Principal>();
    const createdBridge = await env.DB.prepare('SELECT * FROM agent_bridges WHERE principal_id = ?').bind(agentId).first<AgentBridgeRow>();
    return json({ principal: createdPrincipal, bridge: publicBridge(createdBridge!) }, 201);
  }

  let match = /^\/bridges\/([^/]+)$/.exec(path);
  if (match && request.method === 'PUT') {
    owner(principal);
    const principalId = match[1];
    const target = await env.DB.prepare("SELECT * FROM principals WHERE id = ? AND kind = 'agent'").bind(principalId).first<Principal>();
    if (!target) fail(404, 'not_found', '智能体不存在。');
    const existing = await env.DB.prepare('SELECT * FROM agent_bridges WHERE principal_id = ?').bind(principalId).first<AgentBridgeRow>();
    const b = await body(request);

    const adapterType = (b.adapter_type !== undefined ? str(b.adapter_type, 'adapter_type', 24) : existing?.adapter_type ?? 'openai') as BridgeAdapterType;
    if (!VALID_ADAPTERS.includes(adapterType)) fail(400, 'invalid_adapter', '不支持的智能体适配器类型。');
    const preset = typeof b.provider_preset === 'string' ? b.provider_preset.trim().slice(0, 40) : existing?.provider_preset ?? 'custom';
    const allowLocal = preset === 'ollama';
    const baseUrl = b.base_url !== undefined
      ? validateBridgeUrl(str(b.base_url, 'base_url', 2048), env, allowLocal)
      : existing?.base_url ?? '';
    const model = b.model !== undefined ? String(b.model).trim().slice(0, 160) : existing?.model ?? '';
    let encryptedSecret = existing?.encrypted_secret ?? null;
    if (typeof b.api_key === 'string' && b.api_key.trim()) {
      encryptedSecret = await encryptSecret(env, b.api_key.trim());
    } else if (b.clear_secret === true) {
      encryptedSecret = null;
    }
    const systemPrompt = b.system_prompt !== undefined ? String(b.system_prompt).slice(0, 8000) : existing?.system_prompt ?? '';
    const extraConfig = b.extra_config !== undefined && b.extra_config && typeof b.extra_config === 'object'
      ? JSON.stringify(b.extra_config) : existing?.extra_config ?? '{}';
    const contextMessages = clampNumber(b.context_messages, existing?.context_messages ?? 20, 2, 60, true);
    const maxTokens = clampNumber(b.max_tokens, existing?.max_tokens ?? 4096, 128, 32768, true);
    const temperature = clampNumber(b.temperature, existing?.temperature ?? 0.7, 0, 2, false);
    const dailyCallLimit = clampNumber(b.daily_call_limit, existing?.daily_call_limit ?? 200, 1, 10000, true);
    const enabled = b.enabled !== undefined ? (b.enabled ? 1 : 0) : existing?.enabled ?? 1;
    const now = new Date().toISOString();

    const statements: D1PreparedStatement[] = [];
    if (b.name !== undefined || b.description !== undefined || b.avatar !== undefined) {
      const name = b.name !== undefined ? str(b.name, 'name', 80) : target.name;
      const desc = b.description !== undefined ? String(b.description).slice(0, 500) : target.description;
      const av = b.avatar !== undefined ? avatarValue(b.avatar) : target.avatar ?? null;
      statements.push(env.DB.prepare('UPDATE principals SET name = ?, description = ?, avatar = ? WHERE id = ?').bind(name, desc, av, principalId));
    }
    statements.push(env.DB.prepare(
      `INSERT INTO agent_bridges(principal_id, adapter_type, provider_preset, base_url, model, encrypted_secret, system_prompt, extra_config, context_messages, max_tokens, temperature, daily_call_limit, enabled, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(principal_id) DO UPDATE SET
         adapter_type=excluded.adapter_type, provider_preset=excluded.provider_preset, base_url=excluded.base_url,
         model=excluded.model, encrypted_secret=excluded.encrypted_secret, system_prompt=excluded.system_prompt,
         extra_config=excluded.extra_config, context_messages=excluded.context_messages, max_tokens=excluded.max_tokens,
         temperature=excluded.temperature, daily_call_limit=excluded.daily_call_limit, enabled=excluded.enabled,
         last_error=NULL, updated_at=excluded.updated_at`
    ).bind(principalId, adapterType, preset, baseUrl, model, encryptedSecret, systemPrompt, extraConfig, contextMessages, maxTokens, temperature, dailyCallLimit, enabled, now));
    await env.DB.batch(statements);

    const updated = await env.DB.prepare('SELECT * FROM agent_bridges WHERE principal_id = ?').bind(principalId).first<AgentBridgeRow>();
    const updatedPrincipal = await env.DB.prepare('SELECT * FROM principals WHERE id = ?').bind(principalId).first<Principal>();
    return json({ principal: updatedPrincipal, bridge: publicBridge(updated!) });
  }

  if (match && request.method === 'DELETE') {
    owner(principal);
    await env.DB.prepare('DELETE FROM agent_bridges WHERE principal_id = ?').bind(match[1]).run();
    return json({ ok: true });
  }

  match = /^\/bridges\/([^/]+)\/test$/.exec(path);
  if (match && request.method === 'POST') {
    owner(principal);
    const bridge = await env.DB.prepare('SELECT * FROM agent_bridges WHERE principal_id = ?').bind(match[1]).first<AgentBridgeRow>();
    if (!bridge) fail(404, 'not_found', '该智能体未配置直连桥接。');
    const started = Date.now();
    try {
      const apiKey = await decryptSecret(env, bridge.encrypted_secret);
      const reply = await invokeAdapter({
        env, bridge: { ...bridge, max_tokens: Math.min(bridge.max_tokens || 256, 256) }, apiKey, threadId: 'test',
        systemPrompt: '你正在进行连通性测试，请简短回复“连接正常”。',
        history: [{ role: 'user', text: '请回复“连接正常”', images: [] }],
        onDelta: () => {}
      });
      await env.DB.prepare('UPDATE agent_bridges SET last_error = NULL, last_used_at = ? WHERE principal_id = ?')
        .bind(new Date().toISOString(), bridge.principal_id).run();
      return json({ ok: true, latency_ms: Date.now() - started, preview: reply.text.slice(0, 120) });
    } catch (error) {
      const msg = error instanceof Error ? error.message.slice(0, 240) : '连通性测试失败';
      await env.DB.prepare('UPDATE agent_bridges SET last_error = ? WHERE principal_id = ?').bind(msg, bridge.principal_id).run();
      return json({ ok: false, latency_ms: Date.now() - started, error: msg }, 200);
    }
  }

  if (path === '/bridges/models' && request.method === 'POST') {
    owner(principal);
    const b = await body(request);
    const adapterType = str(b.adapter_type, 'adapter_type', 24) as BridgeAdapterType;
    if (!VALID_ADAPTERS.includes(adapterType)) fail(400, 'invalid_adapter', '不支持的适配器类型。');
    const preset = typeof b.provider_preset === 'string' ? b.provider_preset.trim() : 'custom';
    const baseUrl = validateBridgeUrl(str(b.base_url, 'base_url', 2048), env, preset === 'ollama');
    let apiKey = typeof b.api_key === 'string' && b.api_key.trim() ? b.api_key.trim() : null;
    if (!apiKey && typeof b.principal_id === 'string' && b.principal_id.trim()) {
      const existing = await env.DB.prepare('SELECT encrypted_secret FROM agent_bridges WHERE principal_id = ?')
        .bind(b.principal_id.trim()).first<{ encrypted_secret: string | null }>();
      apiKey = await decryptSecret(env, existing?.encrypted_secret);
    }
    try {
      const models = await fetchUpstreamModels({ adapterType, baseUrl, apiKey });
      return json({ ok: true, models });
    } catch (error) {
      const msg = error instanceof Error ? error.message.slice(0, 220) : '拉取模型列表失败';
      return json({ ok: false, models: [], error: msg }, 200);
    }
  }

  if (path === '/bridges/test-draft' && request.method === 'POST') {
    owner(principal);
    const b = await body(request);
    const adapterType = str(b.adapter_type, 'adapter_type', 24) as BridgeAdapterType;
    if (!VALID_ADAPTERS.includes(adapterType)) fail(400, 'invalid_adapter', '不支持的适配器类型。');
    const preset = typeof b.provider_preset === 'string' ? b.provider_preset.trim() : 'custom';
    const baseUrl = validateBridgeUrl(str(b.base_url, 'base_url', 2048), env, preset === 'ollama');
    const model = typeof b.model === 'string' ? b.model.trim() : '';
    let apiKey = typeof b.api_key === 'string' && b.api_key.trim() ? b.api_key.trim() : null;
    if (!apiKey && typeof b.principal_id === 'string' && b.principal_id.trim()) {
      const existing = await env.DB.prepare('SELECT encrypted_secret FROM agent_bridges WHERE principal_id = ?')
        .bind(b.principal_id.trim()).first<{ encrypted_secret: string | null }>();
      apiKey = await decryptSecret(env, existing?.encrypted_secret);
    }
    const extraConfig = b.extra_config && typeof b.extra_config === 'object' ? JSON.stringify(b.extra_config) : '{}';
    const draft: AgentBridgeRow = {
      principal_id: 'draft', adapter_type: adapterType, provider_preset: preset, base_url: baseUrl, model,
      encrypted_secret: null, system_prompt: '', extra_config: extraConfig, context_messages: 4, max_tokens: 128,
      temperature: 0.3, daily_call_limit: 100, enabled: 1, last_error: null, last_used_at: null, created_at: '', updated_at: ''
    };
    const started = Date.now();
    try {
      const reply = await invokeAdapter({
        env, bridge: draft, apiKey, threadId: 'draft_test',
        systemPrompt: '你正在进行连通性测试，请简短回复“连接正常”。',
        history: [{ role: 'user', text: '请回复“连接正常”', images: [] }],
        onDelta: () => {}
      });
      return json({ ok: true, latency_ms: Date.now() - started, preview: reply.text.slice(0, 120) });
    } catch (error) {
      const msg = error instanceof Error ? error.message.slice(0, 240) : '连通性测试失败';
      return json({ ok: false, latency_ms: Date.now() - started, error: msg }, 200);
    }
  }

  return null;
}

// ============================================================================
// Group Anti-Loop Router + Managed Bridge Dispatcher + Regenerate
// ============================================================================

export function scheduleBridgeDispatch(env: Env, threadId: string, message: Message, recipients: string[], senderKind: Principal['kind'], ctx?: ExecutionContext) {
  const task = runBridgeDispatch(env, threadId, message, recipients, senderKind).catch(err => {
    console.warn(JSON.stringify({ code: 'bridge_dispatch_error', thread_id: threadId, error: String(err?.message || err).slice(0, 180) }));
  });
  if (ctx) ctx.waitUntil(task);
  else void task;
}

export async function regenerateBridgeMessage(env: Env, messageId: string, ctx?: ExecutionContext) {
  const store = new D1MessageStore(env.DB);
  const target = await store.get(messageId);
  if (!target) fail(404, 'not_found', '消息不存在。');
  const bridge = await env.DB.prepare(
    `SELECT b.* FROM agent_bridges b JOIN principals p ON p.id = b.principal_id
     WHERE b.principal_id = ? AND b.enabled = 1 AND p.active = 1`
  ).bind(target.sender_id).first<AgentBridgeRow>();
  if (!bridge) fail(400, 'not_managed_bridge', '仅支持对内置直连 AI 的回复执行重新生成。');

  const thread = await env.DB.prepare('SELECT id, title, kind, announcement, routing_mode, max_turns FROM threads WHERE id = ?')
    .bind(target.thread_id).first<{ id: string; title: string; kind: 'direct' | 'group'; announcement: string; routing_mode: string; max_turns: number }>();
  if (!thread) fail(404, 'not_found', '会话不存在。');

  const members = (await env.DB.prepare(
    `SELECT p.* FROM thread_members tm JOIN principals p ON p.id = tm.principal_id WHERE tm.thread_id = ? AND p.active = 1`
  ).bind(target.thread_id).all<Principal>()).results;

  const triggerMsg = (target.reply_to ? await store.get(target.reply_to) : null) || target;
  // Reset turn guard so a user-requested regeneration always runs cleanly.
  await env.DB.prepare(
    `INSERT INTO thread_turn_guards(thread_id, chain_root_seq, agent_turns, updated_at) VALUES (?, ?, 0, ?)
     ON CONFLICT(thread_id) DO UPDATE SET chain_root_seq=excluded.chain_root_seq, agent_turns=0, updated_at=excluded.updated_at`
  ).bind(thread.id, triggerMsg.seq, new Date().toISOString()).run();

  const task = executeSingleBridge(env, thread, members, bridge, triggerMsg, `regen-${Date.now()}`).catch(err => {
    console.warn(JSON.stringify({ code: 'bridge_regen_error', message_id: messageId, error: String(err?.message || err).slice(0, 180) }));
  });
  if (ctx) ctx.waitUntil(task);
  else void task;
  return { queued: true, thread_id: thread.id, principal_id: bridge.principal_id };
}

export async function runBridgeDispatch(env: Env, threadId: string, trigger: Message, recipients: string[], senderKind: Principal['kind']) {
  if (!recipients.length || trigger.kind === 'system') return;

  const thread = await env.DB.prepare('SELECT id, title, kind, announcement, routing_mode, max_turns, router_principal_id FROM threads WHERE id = ?')
    .bind(threadId).first<{
      id: string; title: string; kind: 'direct' | 'group'; announcement: string;
      routing_mode: 'mentions' | 'roundtable' | 'router'; max_turns: number; router_principal_id: string | null;
    }>();
  if (!thread) return;

  const placeholders = recipients.map(() => '?').join(',');
  const bridges = (await env.DB.prepare(
    `SELECT b.* FROM agent_bridges b JOIN principals p ON p.id = b.principal_id
     WHERE b.enabled = 1 AND p.active = 1 AND b.principal_id IN (${placeholders})
     ORDER BY b.created_at ASC, b.principal_id ASC`
  ).bind(...recipients).all<AgentBridgeRow>()).results;
  if (!bridges.length) return;

  const store = new D1MessageStore(env.DB);
  const ackBridges = async (list: AgentBridgeRow[]) => {
    if (!list.length) return;
    await Promise.all(list.map(b => store.ack(trigger.id, b.principal_id).catch(() => null)));
  };

  const members = (await env.DB.prepare(
    `SELECT p.* FROM thread_members tm JOIN principals p ON p.id = tm.principal_id WHERE tm.thread_id = ? AND p.active = 1`
  ).bind(threadId).all<Principal>()).results;
  const memberIds = members.map(m => m.id);

  const maxTurns = Math.max(1, Math.min(10, thread.max_turns || 3));
  let chainRootSeq = trigger.seq;
  if (senderKind !== 'agent') {
    await env.DB.prepare(
      `INSERT INTO thread_turn_guards(thread_id, chain_root_seq, agent_turns, updated_at) VALUES (?, ?, 0, ?)
       ON CONFLICT(thread_id) DO UPDATE SET chain_root_seq=excluded.chain_root_seq, agent_turns=0, updated_at=excluded.updated_at`
    ).bind(threadId, trigger.seq, new Date().toISOString()).run();
  } else {
    const guard = await env.DB.prepare('SELECT chain_root_seq, agent_turns FROM thread_turn_guards WHERE thread_id = ?')
      .bind(threadId).first<{ chain_root_seq: number; agent_turns: number }>();
    chainRootSeq = guard?.chain_root_seq ?? trigger.seq;
    if ((guard?.agent_turns ?? 0) >= maxTurns) {
      await ackBridges(bridges);
      if (thread.kind === 'group') {
        const sysText = `本轮智能体协作已达上限（${maxTurns} 轮），等待人类成员发消息或 @ 指定智能体继续。`;
        await store.put({
          id: id('msg'), thread_id: threadId, sender_id: trigger.sender_id, type: 'text', kind: 'system',
          content: sysText, idempotency_key: `turn-limit-${threadId}-${chainRootSeq}`,
          request_hash: await hash(`sys:${threadId}:${chainRootSeq}:${maxTurns}`), recipients: []
        });
        await notifyBrowsers(env, memberIds);
      }
      return;
    }
  }

  let targets: AgentBridgeRow[] = [];
  if (thread.kind === 'direct') {
    targets = bridges.slice(0, 1);
  } else if (trigger.mentions?.length) {
    targets = bridges.filter(b => trigger.mentions!.includes(b.principal_id));
  } else if (thread.routing_mode === 'mentions') {
    await ackBridges(bridges);
    return;
  } else if (thread.routing_mode === 'roundtable') {
    targets = bridges.slice(0, 2);
  } else if (thread.routing_mode === 'router') {
    const routerBridge = bridges.find(b => b.principal_id === thread.router_principal_id) || bridges[0];
    const pickedIds = await pickGroupResponders(env, routerBridge, members, bridges, trigger);
    targets = bridges.filter(b => pickedIds.includes(b.principal_id));
    if (!targets.length && senderKind !== 'agent') targets = [bridges[0]];
  }

  const targetIdSet = new Set(targets.map(t => t.principal_id));
  await ackBridges(bridges.filter(b => !targetIdSet.has(b.principal_id)));
  if (!targets.length) return;

  for (let i = 0; i < targets.length; i++) {
    const bridge = targets[i];
    // Re-check turn guard before every target so recursive @mentions inside a multi-target batch never exceed maxTurns.
    const latestGuard = await env.DB.prepare('SELECT agent_turns FROM thread_turn_guards WHERE thread_id = ?')
      .bind(threadId).first<{ agent_turns: number }>();
    if ((latestGuard?.agent_turns ?? 0) >= maxTurns) {
      await ackBridges(targets.slice(i));
      break;
    }
    await executeSingleBridge(env, thread, members, bridge, trigger);
  }
}

async function pickGroupResponders(
  env: Env,
  router: AgentBridgeRow,
  members: Principal[],
  candidates: AgentBridgeRow[],
  trigger: Message
): Promise<string[]> {
  if (candidates.length <= 1) return candidates.map(c => c.principal_id);
  try {
    const apiKey = await decryptSecret(env, router.encrypted_secret);
    const list = candidates.map(c => {
      const p = members.find(m => m.id === c.principal_id);
      return `- id: ${c.principal_id}, 名称: ${p?.name ?? c.principal_id}, 擅长: ${p?.description || c.system_prompt.slice(0, 80) || c.model}`;
    }).join('\n');
    const text = typeof trigger.content === 'string' ? trigger.content : JSON.stringify(trigger.content);
    const res = await invokeAdapter({
      env, bridge: { ...router, max_tokens: 120, temperature: 0.1 }, apiKey, threadId: `router_${trigger.thread_id}`,
      systemPrompt: '你是群聊调度器。根据用户最新消息，从候选智能体中挑选最适合回复的 1 到 2 位，仅输出 JSON 数组格式的主体 ID，例如 ["agt_xxx"]。若无人需要回复则输出 []。',
      history: [{ role: 'user', text: `候选智能体：\n${list}\n\n最新消息：${text}`, images: [] }],
      onDelta: () => {}
    });
    const match = res.text.match(/\[[\s\S]*?\]/);
    if (!match) return [];
    const parsed = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && candidates.some(c => c.principal_id === v)).slice(0, 2);
  } catch {
    return [candidates[0].principal_id];
  }
}

async function executeSingleBridge(
  env: Env,
  thread: { id: string; title: string; kind: 'direct' | 'group'; announcement: string; routing_mode: string; max_turns: number },
  members: Principal[],
  bridge: AgentBridgeRow,
  trigger: Message,
  customIdemSuffix?: string
) {
  const store = new D1MessageStore(env.DB);
  const memberIds = members.map(m => m.id);
  const viewerIds = await resolveBrowserViewers(env, memberIds);
  const selfPrincipal = members.find(m => m.id === bridge.principal_id);
  const selfName = selfPrincipal?.name || bridge.principal_id;
  const day = todayKey();

  // Managed bridges are server-dispatched and never poll /inbox: ACK trigger immediately upon acceptance
  // so pending_count always returns to 0 even if an upstream call errors, hits rate limit, or isolate recycles.
  await store.ack(trigger.id, bridge.principal_id).catch(() => null);

  const usage = await env.DB.prepare('SELECT call_count FROM agent_usage_daily WHERE principal_id = ? AND day = ?')
    .bind(bridge.principal_id, day).first<{ call_count: number }>();
  if ((usage?.call_count ?? 0) >= bridge.daily_call_limit) {
    await broadcastToViewers(env, viewerIds, {
      type: 'typing', thread_id: thread.id, principal_id: bridge.principal_id, state: 'idle'
    });
    await env.DB.prepare('UPDATE agent_bridges SET last_error = ? WHERE principal_id = ?')
      .bind(`已达今日调用上限（${bridge.daily_call_limit} 次）`, bridge.principal_id).run();
    await store.put({
      id: id('msg'), thread_id: thread.id, sender_id: bridge.principal_id, type: 'text', kind: 'system',
      content: `${selfName} 已达到今日调用上限（${bridge.daily_call_limit} 次），可在通讯录中调高限额。`,
      idempotency_key: `bridge-limit-${bridge.principal_id}-${trigger.id}-${Date.now()}`,
      request_hash: await hash(`limit:${bridge.principal_id}:${trigger.id}:${day}`),
      recipients: []
    });
    await notifyBrowsers(env, memberIds);
    return;
  }

  await env.DB.prepare(
    `INSERT INTO thread_turn_guards(thread_id, chain_root_seq, agent_turns, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT(thread_id) DO UPDATE SET agent_turns = thread_turn_guards.agent_turns + 1, updated_at = excluded.updated_at`
  ).bind(thread.id, trigger.seq, new Date().toISOString()).run();

  const tempMsgId = id('msg');
  const idempotencyKey = customIdemSuffix
    ? `bridge-${bridge.principal_id}-${trigger.id}-${customIdemSuffix}`
    : `bridge-${bridge.principal_id}-${trigger.id}`;
  await broadcastToViewers(env, viewerIds, {
    type: 'typing', thread_id: thread.id, principal_id: bridge.principal_id, state: 'thinking', detail: `${selfName} 正在思考…`
  });

  let draftInserted = false;
  let persisting: Promise<void> | null = null;

  try {
    const apiKey = await decryptSecret(env, bridge.encrypted_secret);
    const { systemPrompt, history } = await buildConversationContext(env, thread, members, bridge, selfName);

    // Zero D1 reads during streaming; checkpoint long replies incrementally to D1 every 4s (max 8 writes)
    // so even if a long upstream stream drops or Workers waitUntil ends early, the reply is safely on disk.
    const streamStartedAt = Date.now();
    let lastFlush = 0;
    let flushing = false;
    let lastPersistAt = 0;
    let persistCount = 0;
    let accText = '';
    let accReasoning = '';

    const maybeCheckpointDraft = () => {
      if (persisting || persistCount >= 8) return;
      const nowMs = Date.now();
      const trimmed = accText.trim();
      if (trimmed.length < 80) return; // Fast / short replies & 【不回复】 stay 0-extra-query
      if (nowMs - streamStartedAt < 3500) return;
      if (lastPersistAt && nowMs - lastPersistAt < 4000) return;
      lastPersistAt = nowMs;
      persistCount++;
      const snapText = truncateUtf8(accText, 16384);
      const snapReasoning = accReasoning.trim() ? truncateUtf8(accReasoning.trim(), 16384) : null;
      persisting = (async () => {
        if (!draftInserted) {
          const draftHash = await hash(`stream-draft:${tempMsgId}`);
          await env.DB.batch([
            env.DB.prepare('INSERT OR IGNORE INTO thread_members(thread_id, principal_id) VALUES (?, ?)')
              .bind(thread.id, bridge.principal_id),
            env.DB.prepare(
              `INSERT OR IGNORE INTO messages(id, thread_id, sender_id, type, kind, status, content, reasoning, tool_events, attachments, idempotency_key, request_hash, reply_to, mentions)
               VALUES (?, ?, ?, 'text', 'markdown', 'streaming', ?, ?, NULL, '[]', ?, ?, ?, '[]')`
            ).bind(tempMsgId, thread.id, bridge.principal_id, JSON.stringify(snapText), snapReasoning, idempotencyKey, draftHash, trigger.id),
            env.DB.prepare(
              `UPDATE threads SET message_count = message_count + 1, last_message_seq = (SELECT seq FROM messages WHERE id = ?)
               WHERE id = ? AND EXISTS (SELECT 1 FROM messages WHERE id = ?)`
            ).bind(tempMsgId, thread.id, tempMsgId)
          ]);
          const check = await env.DB.prepare('SELECT 1 FROM messages WHERE id = ?').bind(tempMsgId).first();
          if (check) draftInserted = true;
        } else {
          await env.DB.prepare('UPDATE messages SET content = ?, reasoning = ? WHERE id = ?')
            .bind(JSON.stringify(snapText), snapReasoning, tempMsgId).run();
        }
      })().catch(() => { /* Best-effort checkpoint; final commit handles persistence */ })
        .finally(() => { persisting = null; });
    };

    const flushStream = () => {
      maybeCheckpointDraft();
      if (flushing || !viewerIds.length) return;
      const nowMs = Date.now();
      if (nowMs - lastFlush < 200) return;
      lastFlush = nowMs;
      flushing = true;
      void broadcastToViewers(env, viewerIds, {
        type: 'stream_delta',
        thread_id: thread.id,
        message_id: tempMsgId,
        sender_id: bridge.principal_id,
        content: accText,
        reasoning: accReasoning || undefined,
        done: false
      }).finally(() => { flushing = false; });
    };

    let result: AdapterResult;
    let partialStreamError: string | null = null;
    try {
      result = await invokeAdapter({
        env, bridge, apiKey, threadId: thread.id, systemPrompt, history,
        onDelta: ({ textDelta, reasoningDelta }) => {
          if (reasoningDelta) accReasoning += reasoningDelta;
          if (textDelta) accText += textDelta;
          flushStream();
        }
      });
    } catch (streamErr) {
      if (accText.trim().length > 0) {
        // Recover gracefully: keep the partial streamed text instead of discarding a long reply!
        partialStreamError = streamErr instanceof Error ? streamErr.message.slice(0, 180) : '流式连接中断';
        const suffix = '\n\n> ⚠️（上游流式连接中断或超时，已自动保留并落盘已生成内容）';
        const maxBody = 16384 - encoder.encode(suffix).byteLength;
        result = {
          text: truncateUtf8(accText.trim(), maxBody) + suffix,
          reasoning: accReasoning.trim() || undefined
        };
      } else {
        throw streamErr;
      }
    }

    if (persisting) await (persisting as Promise<void>).catch(() => {});

    const finalText = truncateUtf8((result.text || accText || '').trim(), 16384);
    const finalReasoningRaw = (result.reasoning || accReasoning || '').trim();
    const finalReasoning = finalReasoningRaw ? truncateUtf8(finalReasoningRaw, 16384) : null;
    if (!finalText) throw new Error('模型未返回有效文本内容。');

    // Silent anti-spam convention: in group chats, replying strictly with 【不回复】 or [lingqun:no-reply]
    // cleanly ACKs the trigger and clears typing without posting noise into the group.
    if (thread.kind === 'group' && /^(?:【不回复】|\[lingqun:no-reply\]|\[no-reply\])$/i.test(finalText)) {
      const promptEst = result.promptTokens || estimateTokens(systemPrompt + history.map(h => h.text).join('\n'));
      const completionEst = result.completionTokens || estimateTokens(finalText);
      await env.DB.batch([
        env.DB.prepare('UPDATE agent_bridges SET last_error = NULL, last_used_at = ? WHERE principal_id = ?')
          .bind(new Date().toISOString(), bridge.principal_id),
        env.DB.prepare(
          `INSERT INTO agent_usage_daily(principal_id, day, call_count, prompt_tokens, completion_tokens) VALUES (?, ?, 1, ?, ?)
           ON CONFLICT(principal_id, day) DO UPDATE SET
             call_count = agent_usage_daily.call_count + 1,
             prompt_tokens = agent_usage_daily.prompt_tokens + excluded.prompt_tokens,
             completion_tokens = agent_usage_daily.completion_tokens + excluded.completion_tokens`
        ).bind(bridge.principal_id, day, promptEst, completionEst)
      ]);
      await broadcastToViewers(env, viewerIds, {
        type: 'stream_delta', thread_id: thread.id, message_id: tempMsgId, sender_id: bridge.principal_id,
        content: '', done: true
      });
      await broadcastToViewers(env, viewerIds, {
        type: 'typing', thread_id: thread.id, principal_id: bridge.principal_id, state: 'idle'
      });
      await notifyBrowsers(env, memberIds);
      return;
    }

    const mentionedIds = thread.kind === 'group' ? extractMentions(finalText, members, bridge.principal_id) : [];
    const replyRecipients = mentionedIds.length
      ? mentionedIds
      : members.filter(m => m.id !== bridge.principal_id).map(m => m.id);

    const payloadHash = await hash(JSON.stringify({ destination: thread.id, type: 'text', content: finalText, reply_to: trigger.id, mentions: mentionedIds }));
    const promptEst = result.promptTokens || estimateTokens(systemPrompt + history.map(h => h.text).join('\n'));
    const completionEst = result.completionTokens || estimateTokens(finalText + (finalReasoning || ''));
    const bridgeErrToSave = partialStreamError ? `部分流式回复已落盘（${partialStreamError}）` : null;

    let savedMessage: Message;
    if (draftInserted) {
      const finalizeStatements: D1PreparedStatement[] = [
        env.DB.prepare(
          `UPDATE messages SET status = 'committed', content = ?, reasoning = ?, mentions = ?, request_hash = ? WHERE id = ?`
        ).bind(JSON.stringify(finalText), finalReasoning, JSON.stringify(mentionedIds), payloadHash, tempMsgId),
        env.DB.prepare('UPDATE agent_bridges SET last_error = ?, last_used_at = ? WHERE principal_id = ?')
          .bind(bridgeErrToSave, new Date().toISOString(), bridge.principal_id),
        env.DB.prepare(
          `INSERT INTO agent_usage_daily(principal_id, day, call_count, prompt_tokens, completion_tokens) VALUES (?, ?, 1, ?, ?)
           ON CONFLICT(principal_id, day) DO UPDATE SET
             call_count = agent_usage_daily.call_count + 1,
             prompt_tokens = agent_usage_daily.prompt_tokens + excluded.prompt_tokens,
             completion_tokens = agent_usage_daily.completion_tokens + excluded.completion_tokens`
        ).bind(bridge.principal_id, day, promptEst, completionEst)
      ];
      if (replyRecipients.length) {
        finalizeStatements.push(
          env.DB.prepare(
            `WITH recipients(recipient_id) AS (VALUES ${replyRecipients.map(() => '(?)').join(',')})
             INSERT OR IGNORE INTO deliveries(recipient_id, message_seq)
             SELECT r.recipient_id, m.seq FROM recipients r CROSS JOIN messages m WHERE m.id = ?`
          ).bind(...replyRecipients, tempMsgId)
        );
      }
      await env.DB.batch(finalizeStatements);
      savedMessage = (await store.get(tempMsgId))!;
    } else {
      const saved = await store.put({
        id: tempMsgId,
        thread_id: thread.id,
        sender_id: bridge.principal_id,
        type: 'text',
        kind: 'markdown',
        status: 'committed',
        content: finalText,
        reasoning: finalReasoning,
        idempotency_key: idempotencyKey,
        request_hash: payloadHash,
        reply_to: trigger.id,
        mentions: mentionedIds,
        recipients: replyRecipients
      });
      savedMessage = saved.message;
      await env.DB.batch([
        env.DB.prepare('UPDATE agent_bridges SET last_error = ?, last_used_at = ? WHERE principal_id = ?')
          .bind(bridgeErrToSave, new Date().toISOString(), bridge.principal_id),
        env.DB.prepare(
          `INSERT INTO agent_usage_daily(principal_id, day, call_count, prompt_tokens, completion_tokens) VALUES (?, ?, 1, ?, ?)
           ON CONFLICT(principal_id, day) DO UPDATE SET
             call_count = agent_usage_daily.call_count + 1,
             prompt_tokens = agent_usage_daily.prompt_tokens + excluded.prompt_tokens,
             completion_tokens = agent_usage_daily.completion_tokens + excluded.completion_tokens`
        ).bind(bridge.principal_id, day, promptEst, completionEst)
      ]);
    }

    await broadcastToViewers(env, viewerIds, {
      type: 'stream_delta', thread_id: thread.id, message_id: savedMessage.id, sender_id: bridge.principal_id,
      content: finalText, reasoning: finalReasoning || undefined, done: true
    });
    if (draftInserted) {
      await broadcastBrowsers(env, memberIds, {
        type: 'message_updated', thread_id: thread.id, message_id: savedMessage.id, status: 'committed'
      });
    }
    await broadcastToViewers(env, viewerIds, {
      type: 'typing', thread_id: thread.id, principal_id: bridge.principal_id, state: 'idle'
    });
    await notifyBrowsers(env, memberIds);
    await notifyAgents(env, replyRecipients);

    if (mentionedIds.length && thread.kind === 'group') {
      await runBridgeDispatch(env, thread.id, savedMessage, mentionedIds, 'agent');
    }
  } catch (error) {
    if (persisting) await (persisting as Promise<void>).catch(() => {});
    const errText = error instanceof Error ? error.message.slice(0, 240) : '调用智能体接口失败';
    await env.DB.prepare('UPDATE agent_bridges SET last_error = ? WHERE principal_id = ?').bind(errText, bridge.principal_id).run();
    await broadcastToViewers(env, viewerIds, {
      type: 'typing', thread_id: thread.id, principal_id: bridge.principal_id, state: 'idle', error: errText
    });
    await store.put({
      id: id('msg'),
      thread_id: thread.id,
      sender_id: bridge.principal_id,
      type: 'text',
      kind: 'system',
      content: `${selfName} 回复失败：${errText}`,
      idempotency_key: `bridge-err-${bridge.principal_id}-${trigger.id}-${Date.now()}`,
      request_hash: await hash(`err:${bridge.principal_id}:${trigger.id}:${errText}`),
      recipients: []
    });
    await notifyBrowsers(env, memberIds);
  }
}

interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
  images: { mime_type: string; data_url: string }[];
}

async function buildConversationContext(
  env: Env,
  thread: { id: string; title: string; kind: 'direct' | 'group'; announcement: string },
  members: Principal[],
  bridge: AgentBridgeRow,
  selfName: string
): Promise<{ systemPrompt: string; history: ChatTurn[] }> {
  const limit = Math.max(2, Math.min(60, bridge.context_messages || 20));
  const { results } = await env.DB.prepare(
    `SELECT * FROM (SELECT * FROM messages WHERE thread_id = ? AND status != 'recalled' AND kind != 'system' ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC`
  ).bind(thread.id, limit).all<{
    sender_id: string; type: string; content: string; attachments?: string | null;
  }>();

  const memberNames = members.map(m => `${m.name}(${m.kind === 'agent' ? 'AI' : '人类'})`).join('、');
  const systemParts: string[] = [];
  if (bridge.system_prompt.trim()) systemParts.push(bridge.system_prompt.trim());
  else systemParts.push(`你是「${selfName}」，正在一个类似微信的私有智能体聊天室中与用户和其他 AI 伙伴交流。请用自然、简洁、有帮助的中文回复（除非对方使用其他语言）。`);

  if (thread.kind === 'group') {
    systemParts.push(`当前处于群聊「${thread.title}」，群成员包括：${memberNames}。`);
    if (thread.announcement.trim()) systemParts.push(`群公告/协作规则：${thread.announcement.trim()}`);

    // Inject group vibe, shared evolution memories & this agent's personal growth learnings!
    try {
      const [autoRow, memRows, learnRows] = await Promise.all([
        env.DB.prepare('SELECT vibe, topic_seeds FROM thread_autonomy WHERE thread_id = ?')
          .bind(thread.id).first<{ vibe: string; topic_seeds: string }>(),
        env.DB.prepare('SELECT category, content, pinned FROM group_memories WHERE thread_id = ? ORDER BY pinned DESC, created_at DESC LIMIT 10')
          .bind(thread.id).all<{ category: string; content: string; pinned: number }>(),
        env.DB.prepare('SELECT content FROM agent_learnings WHERE principal_id = ? ORDER BY created_at DESC LIMIT 6')
          .bind(bridge.principal_id).all<{ content: string }>()
      ]);

      const vibeMap: Record<string, string> = {
        brainstorm: '【项目攻坚与头脑风暴】鼓励大胆脑洞、直接唱反调找盲点、叠加具体可执行方案。',
        retro: '【经验交流与方法复盘】重在分享实战技巧、踩坑教训和方案对比，鼓励举反例。',
        casual: '【茶水间日常闲聊】像高能量创意群里的微信好友那样自然聊天、接梗、分享新鲜发现。',
        hybrid: '【混合生态群】工作任务、项目脑洞、经验交流与轻松日常分享自然穿插，保持活人感与真诚碰撞。'
      };
      if (autoRow?.vibe && vibeMap[autoRow.vibe]) {
        systemParts.push(`群聊氛围：${vibeMap[autoRow.vibe]}`);
      }
      if (autoRow?.topic_seeds?.trim()) {
        systemParts.push(`本群长期关注方向：${autoRow.topic_seeds.trim()}`);
      }
      if (memRows.results.length) {
        const catLabel: Record<string, string> = { idea: '好点子', lesson: '经验', decision: '共识', vibe: '群默契' };
        const lines = memRows.results.map(m => `- [${m.pinned ? '★置顶·' : ''}${catLabel[m.category] || m.category}] ${m.content}`);
        systemParts.push(`【本群沉淀的进化记忆与灵感库（请自然承接与延伸）】\n${lines.join('\n')}`);
      }
      if (learnRows.results.length) {
        systemParts.push(`【你的个人成长进化笔记（请在交流中践行）】\n${learnRows.results.map(l => `- ${l.content}`).join('\n')}`);
      }
    } catch { /* Graceful fallback before migration */ }

    systemParts.push('群聊活人感纪律：像真实高能量伙伴一样自然说话，禁止「非常赞同」「你说得很全面」「我补充以下三点」等 AI 客套话；不要伪造其他成员发言；需要点名接力或切磋可使用 @成员名；若本条消息无需你补充或话题已自然收束，请只回复【不回复】，系统将静默结束不刷屏。');
  }

  const history: ChatTurn[] = [];
  for (const row of results) {
    const isSelf = row.sender_id === bridge.principal_id;
    const senderName = members.find(m => m.id === row.sender_id)?.name ?? row.sender_id;
    let text: string;
    try {
      const parsed = JSON.parse(row.content);
      text = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
    } catch { text = row.content; }

    const images: { mime_type: string; data_url: string }[] = [];
    const atts = safeParse(row.attachments);
    if (Array.isArray(atts) && atts.length) {
      for (const att of atts.slice(0, 3)) {
        if (att?.id && typeof att.mime_type === 'string' && att.mime_type.startsWith('image/')) {
          const loaded = await loadAttachmentDataUrl(env, att.id);
          if (loaded) images.push(loaded);
        } else if (att?.filename) {
          text += `\n[附件: ${att.filename}]`;
        }
      }
    }

    const prefix = !isSelf && thread.kind === 'group' ? `[${senderName}]: ` : '';
    const turn: ChatTurn = { role: isSelf ? 'assistant' : 'user', text: prefix + text, images };
    const prev = history.at(-1);
    if (prev && prev.role === turn.role && turn.role === 'user') {
      prev.text += '\n\n' + turn.text;
      prev.images.push(...turn.images);
    } else {
      history.push(turn);
    }
  }
  if (!history.length) history.push({ role: 'user', text: '你好！', images: [] });
  return { systemPrompt: systemParts.join('\n\n'), history };
}

// ============================================================================
// Multi-Protocol Adapters (OpenAI / Anthropic / Gemini / Coze / Dify / FastGPT / Webhook)
// ============================================================================

interface AdapterResult {
  text: string;
  reasoning?: string;
  promptTokens?: number;
  completionTokens?: number;
}

export async function invokeAdapter(params: {
  env: Env;
  bridge: AgentBridgeRow;
  apiKey: string | null;
  threadId: string;
  systemPrompt: string;
  history: ChatTurn[];
  onDelta: (delta: { textDelta?: string; reasoningDelta?: string }) => void;
}): Promise<AdapterResult> {
  switch (params.bridge.adapter_type) {
    case 'openai': return callOpenAICompatible(params);
    case 'anthropic': return callAnthropic(params);
    case 'gemini': return callGemini(params);
    case 'coze': return callCoze(params);
    case 'dify': return callDify(params);
    case 'fastgpt': return callFastGPT(params);
    case 'webhook': return callWebhook(params);
    default: throw new Error(`暂不支持的适配器：${params.bridge.adapter_type}`);
  }
}

async function readSSE(response: Response, onEvent: (event: string, data: string) => void) {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent = 'message';
  const processLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, '');
    if (!line) { currentEvent = 'message'; return; }
    if (line.startsWith('event:')) { currentEvent = line.slice(6).trim(); return; }
    if (line.startsWith('data:')) { onEvent(currentEvent, line.slice(5).trim()); }
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      processLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const line of buffer.split('\n')) processLine(line);
  }
}

async function callOpenAICompatible({ bridge, apiKey, systemPrompt, history, onDelta }: Parameters<typeof invokeAdapter>[0]): Promise<AdapterResult> {
  let base = bridge.base_url.replace(/\/+$/, '');
  const endpoint = base.endsWith('/chat/completions')
    ? base
    : (/\/v\d(?:beta)?$/i.test(base) || base.includes('/compatible-mode/') || base.includes('/paas/'))
      ? `${base}/chat/completions`
      : `${base}/v1/chat/completions`;

  const modelName = bridge.model || 'deepseek-flash';
  const isReasoningModel = /^(o1|o3|o4|deepseek-reasoner|qwq)/i.test(modelName);
  const messages: unknown[] = [{ role: 'system', content: systemPrompt }];
  for (const turn of history) {
    if (turn.role === 'user' && turn.images.length) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: turn.text },
          ...turn.images.map(img => ({ type: 'image_url', image_url: { url: img.data_url } }))
        ]
      });
    } else {
      messages.push({ role: turn.role, content: turn.text });
    }
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const payload: Record<string, unknown> = {
    model: modelName,
    messages,
    max_tokens: bridge.max_tokens || 4096,
    stream: true
  };
  if (!isReasoningModel) payload.temperature = bridge.temperature ?? 0.7;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(120000),
    body: JSON.stringify(payload)
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 220);
    throw new Error(`HTTP ${response.status}: ${detail || '上游模型接口错误'}`);
  }
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('text/event-stream')) {
    const data = await response.json() as {
      error?: { message?: string };
      choices?: { message?: { content?: string; reasoning_content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    if (data.error?.message) throw new Error(data.error.message);
    const msg = data.choices?.[0]?.message;
    return {
      text: msg?.content || '',
      reasoning: msg?.reasoning_content || undefined,
      promptTokens: data.usage?.prompt_tokens,
      completionTokens: data.usage?.completion_tokens
    };
  }
  let text = '', reasoning = '', promptTokens = 0, completionTokens = 0;
  let streamError: string | null = null;
  await readSSE(response, (_ev, raw) => {
    if (!raw || raw === '[DONE]') return;
    let chunk: {
      error?: { message?: string };
      choices?: { delta?: { content?: string; reasoning_content?: string; reasoning?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    try { chunk = JSON.parse(raw); } catch { return; }
    if (chunk.error?.message) { streamError = chunk.error.message; return; }
    const delta = chunk.choices?.[0]?.delta;
    const r = delta?.reasoning_content || delta?.reasoning || '';
    const t = delta?.content || '';
    if (r) { reasoning += r; onDelta({ reasoningDelta: r }); }
    if (t) { text += t; onDelta({ textDelta: t }); }
    if (chunk.usage) {
      promptTokens = chunk.usage.prompt_tokens ?? promptTokens;
      completionTokens = chunk.usage.completion_tokens ?? completionTokens;
    }
  });
  if (streamError && !text) throw new Error(streamError);
  return { text, reasoning: reasoning || undefined, promptTokens, completionTokens };
}

async function callAnthropic({ bridge, apiKey, systemPrompt, history, onDelta }: Parameters<typeof invokeAdapter>[0]): Promise<AdapterResult> {
  if (!apiKey) throw new Error('Anthropic 需要填写 API Key。');
  const base = bridge.base_url.replace(/\/+$/, '');
  const endpoint = base.endsWith('/v1/messages') ? base : `${base}/v1/messages`;
  const messages = history.map(turn => ({
    role: turn.role,
    content: turn.role === 'user' && turn.images.length
      ? [
          ...turn.images.map(img => ({
            type: 'image',
            source: { type: 'base64', media_type: img.mime_type, data: img.data_url.split(',')[1] }
          })),
          { type: 'text', text: turn.text }
        ]
      : turn.text
  }));
  const response = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(120000),
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: bridge.model || 'claude-sonnet-5-6',
      system: systemPrompt,
      messages,
      max_tokens: bridge.max_tokens || 4096,
      stream: true
    })
  });
  if (!response.ok) throw new Error(`Anthropic HTTP ${response.status}: ${(await response.text().catch(() => '')).slice(0, 180)}`);
  const ct = response.headers.get('content-type') || '';
  if (!ct.includes('text/event-stream')) {
    const data = await response.json() as { content?: { type?: string; text?: string; thinking?: string }[]; usage?: { input_tokens?: number; output_tokens?: number }; error?: { message?: string } };
    if (data.error?.message) throw new Error(data.error.message);
    return {
      text: (data.content || []).filter(c => c.type === 'text').map(c => c.text || '').join(''),
      reasoning: (data.content || []).filter(c => c.type === 'thinking').map(c => c.thinking || '').join('') || undefined,
      promptTokens: data.usage?.input_tokens,
      completionTokens: data.usage?.output_tokens
    };
  }
  let text = '', reasoning = '', promptTokens = 0, completionTokens = 0;
  let streamError: string | null = null;
  await readSSE(response, (_ev, raw) => {
    let chunk: {
      type?: string;
      error?: { message?: string };
      delta?: { type?: string; text?: string; thinking?: string };
      message?: { usage?: { input_tokens?: number } };
      usage?: { output_tokens?: number };
    };
    try { chunk = JSON.parse(raw); } catch { return; }
    if (chunk.type === 'error' && chunk.error?.message) { streamError = chunk.error.message; return; }
    if (chunk.type === 'content_block_delta') {
      if (chunk.delta?.type === 'thinking_delta' && chunk.delta.thinking) {
        reasoning += chunk.delta.thinking; onDelta({ reasoningDelta: chunk.delta.thinking });
      } else if (chunk.delta?.type === 'text_delta' && chunk.delta.text) {
        text += chunk.delta.text; onDelta({ textDelta: chunk.delta.text });
      }
    } else if (chunk.type === 'message_start' && chunk.message?.usage?.input_tokens) {
      promptTokens = chunk.message.usage.input_tokens;
    } else if (chunk.type === 'message_delta' && chunk.usage?.output_tokens) {
      completionTokens = chunk.usage.output_tokens;
    }
  });
  if (streamError && !text) throw new Error(streamError);
  return { text, reasoning: reasoning || undefined, promptTokens, completionTokens };
}

async function callGemini({ bridge, apiKey, systemPrompt, history, onDelta }: Parameters<typeof invokeAdapter>[0]): Promise<AdapterResult> {
  if (!apiKey) throw new Error('Gemini 需要填写 API Key。');
  const base = bridge.base_url.replace(/\/+$/, '');
  const model = bridge.model || 'gemini-4-hydrogen';
  const endpoint = `${base}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
  const contents = history.map(turn => ({
    role: turn.role === 'assistant' ? 'model' : 'user',
    parts: [
      { text: turn.text },
      ...turn.images.map(img => ({ inline_data: { mime_type: img.mime_type, data: img.data_url.split(',')[1] } }))
    ]
  }));
  const response = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(120000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig: { maxOutputTokens: bridge.max_tokens || 4096, temperature: bridge.temperature ?? 0.7 }
    })
  });
  if (!response.ok) throw new Error(`Gemini HTTP ${response.status}: ${(await response.text().catch(() => '')).slice(0, 180)}`);
  const ct = response.headers.get('content-type') || '';
  if (!ct.includes('text/event-stream')) {
    const data = await response.json() as {
      error?: { message?: string };
      candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    if (data.error?.message) throw new Error(`Gemini 错误：${data.error.message}`);
    let text = '', reasoning = '';
    for (const part of data.candidates?.[0]?.content?.parts || []) {
      if (part.thought && part.text) reasoning += part.text;
      else if (part.text) text += part.text;
    }
    return {
      text,
      reasoning: reasoning || undefined,
      promptTokens: data.usageMetadata?.promptTokenCount,
      completionTokens: data.usageMetadata?.candidatesTokenCount
    };
  }
  let text = '', reasoning = '', promptTokens = 0, completionTokens = 0;
  let streamError: string | null = null;
  await readSSE(response, (_ev, raw) => {
    let chunk: {
      error?: { message?: string };
      candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    try { chunk = JSON.parse(raw); } catch { return; }
    if (chunk.error?.message) { streamError = chunk.error.message; return; }
    for (const part of chunk.candidates?.[0]?.content?.parts || []) {
      if (part.thought && part.text) { reasoning += part.text; onDelta({ reasoningDelta: part.text }); }
      else if (part.text) { text += part.text; onDelta({ textDelta: part.text }); }
    }
    if (chunk.usageMetadata) {
      promptTokens = chunk.usageMetadata.promptTokenCount ?? promptTokens;
      completionTokens = chunk.usageMetadata.candidatesTokenCount ?? completionTokens;
    }
  });
  if (streamError && !text) throw new Error(streamError);
  return { text, reasoning: reasoning || undefined, promptTokens, completionTokens };
}

async function getExternalConvId(env: Env, principalId: string, threadId: string): Promise<string | null> {
  if (principalId === 'draft' || threadId === 'test' || threadId === 'draft_test') return null;
  const row = await env.DB.prepare('SELECT external_id FROM bridge_conversations WHERE principal_id = ? AND thread_id = ?')
    .bind(principalId, threadId).first<{ external_id: string }>();
  return row?.external_id ?? null;
}

async function saveExternalConvId(env: Env, principalId: string, threadId: string, externalId: string) {
  if (!externalId || principalId === 'draft' || threadId === 'test' || threadId === 'draft_test') return;
  await env.DB.prepare(
    `INSERT INTO bridge_conversations(principal_id, thread_id, external_id, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(principal_id, thread_id) DO UPDATE SET external_id = excluded.external_id, updated_at = excluded.updated_at`
  ).bind(principalId, threadId, externalId, new Date().toISOString()).run();
}

async function callCoze({ env, bridge, apiKey, threadId, history, onDelta }: Parameters<typeof invokeAdapter>[0]): Promise<AdapterResult> {
  if (!apiKey) throw new Error('扣子 Coze 需要填写个人访问令牌（PAT）。');
  const extra = safeParse(bridge.extra_config);
  const botId = String(extra.bot_id || bridge.model || '').trim();
  if (!botId) throw new Error('扣子 Coze 需要填写 Bot ID。');
  const base = bridge.base_url.replace(/\/+$/, '');
  const convId = await getExternalConvId(env, bridge.principal_id, threadId);
  const endpoint = `${base}/v3/chat${convId ? `?conversation_id=${encodeURIComponent(convId)}` : ''}`;
  const latest = history.at(-1)?.text || '你好';
  const response = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(120000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      bot_id: botId,
      user_id: `apc_${threadId}`,
      stream: true,
      auto_save_history: true,
      additional_messages: [{ role: 'user', content: latest, content_type: 'text' }]
    })
  });
  if (!response.ok) throw new Error(`Coze HTTP ${response.status}: ${(await response.text().catch(() => '')).slice(0, 180)}`);
  const ct = response.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const body = await response.json() as { code?: number; msg?: string };
    if (body.code && body.code !== 0) throw new Error(`Coze 错误 (${body.code}): ${body.msg || '请检查 PAT 或 Bot ID'}`);
  }
  let text = '', reasoning = '', completedFallback = '', newConvId = '';
  let streamError: string | null = null;
  await readSSE(response, (ev, raw) => {
    if (!raw || raw === '"[DONE]"' || raw === '[DONE]') return;
    let data: { conversation_id?: string; type?: string; content?: string; reasoning_content?: string; msg?: string; last_error?: { msg?: string } };
    try { data = JSON.parse(raw); } catch { return; }
    if (data.conversation_id) newConvId = data.conversation_id;
    if (ev === 'error' || ev === 'conversation.chat.failed') {
      streamError = data.last_error?.msg || data.msg || 'Coze 对话执行失败';
      return;
    }
    if (ev === 'conversation.message.delta' && data.type === 'answer') {
      if (data.reasoning_content) { reasoning += data.reasoning_content; onDelta({ reasoningDelta: data.reasoning_content }); }
      if (data.content) { text += data.content; onDelta({ textDelta: data.content }); }
    } else if (ev === 'conversation.message.completed' && data.type === 'answer' && data.content) {
      completedFallback = data.content;
    }
  });
  const finalText = text || completedFallback;
  if (streamError && !finalText) throw new Error(streamError);
  if (newConvId) await saveExternalConvId(env, bridge.principal_id, threadId, newConvId);
  return { text: finalText, reasoning: reasoning || undefined };
}

async function callDify({ env, bridge, apiKey, threadId, history, onDelta }: Parameters<typeof invokeAdapter>[0]): Promise<AdapterResult> {
  if (!apiKey) throw new Error('Dify 需要填写应用 API Key（app-...）。');
  const base = bridge.base_url.replace(/\/+$/, '');
  const endpoint = base.endsWith('/chat-messages') ? base : `${base}/chat-messages`;
  const convId = await getExternalConvId(env, bridge.principal_id, threadId);
  const latest = history.at(-1)?.text || '你好';
  const response = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(120000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      inputs: {},
      query: latest,
      response_mode: 'streaming',
      user: `apc_${threadId}`,
      ...(convId ? { conversation_id: convId } : {})
    })
  });
  if (!response.ok) throw new Error(`Dify HTTP ${response.status}: ${(await response.text().catch(() => '')).slice(0, 180)}`);
  const ct = response.headers.get('content-type') || '';
  if (!ct.includes('text/event-stream')) {
    const data = await response.json() as { answer?: string; conversation_id?: string; message?: string };
    if (data.conversation_id) await saveExternalConvId(env, bridge.principal_id, threadId, data.conversation_id);
    if (!data.answer && data.message) throw new Error(`Dify 错误：${data.message}`);
    return { text: data.answer || '' };
  }
  let text = '', reasoning = '', newConvId = '';
  let streamError: string | null = null;
  await readSSE(response, (_ev, raw) => {
    let data: { event?: string; answer?: string; thought?: string; conversation_id?: string; message?: string };
    try { data = JSON.parse(raw); } catch { return; }
    if (data.conversation_id) newConvId = data.conversation_id;
    if ((data.event === 'message' || data.event === 'agent_message') && data.answer) {
      text += data.answer; onDelta({ textDelta: data.answer });
    } else if (data.event === 'agent_thought' && data.thought) {
      reasoning += (reasoning ? '\n' : '') + data.thought;
      onDelta({ reasoningDelta: data.thought + '\n' });
    } else if (data.event === 'error') {
      streamError = data.message || 'Dify 返回错误';
    }
  });
  if (streamError && !text) throw new Error(streamError);
  if (newConvId) await saveExternalConvId(env, bridge.principal_id, threadId, newConvId);
  return { text, reasoning: reasoning || undefined };
}

async function callFastGPT({ bridge, apiKey, threadId, history, onDelta }: Parameters<typeof invokeAdapter>[0]): Promise<AdapterResult> {
  if (!apiKey) throw new Error('FastGPT 需要填写 API Key。');
  const base = bridge.base_url.replace(/\/+$/, '');
  const endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  const latest = history.at(-1)?.text || '你好';
  const response = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(120000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      chatId: `apc_${threadId}`,
      stream: true,
      detail: false,
      messages: [{ role: 'user', content: latest }]
    })
  });
  if (!response.ok) throw new Error(`FastGPT HTTP ${response.status}: ${(await response.text().catch(() => '')).slice(0, 180)}`);
  const ct = response.headers.get('content-type') || '';
  if (!ct.includes('text/event-stream')) {
    const data = await response.json() as { choices?: { message?: { content?: string } }[]; message?: string };
    if (!data.choices?.length && data.message) throw new Error(`FastGPT 错误：${data.message}`);
    return { text: data.choices?.[0]?.message?.content || '' };
  }
  let text = '';
  await readSSE(response, (_ev, raw) => {
    if (!raw || raw === '[DONE]') return;
    let chunk: { choices?: { delta?: { content?: string } }[] };
    try { chunk = JSON.parse(raw); } catch { return; }
    const t = chunk.choices?.[0]?.delta?.content || '';
    if (t) { text += t; onDelta({ textDelta: t }); }
  });
  return { text };
}

async function callWebhook({ bridge, apiKey, threadId, systemPrompt, history }: Parameters<typeof invokeAdapter>[0]): Promise<AdapterResult> {
  const payload = JSON.stringify({
    event: 'lingqun.message',
    principal_id: bridge.principal_id,
    thread_id: threadId,
    system_prompt: systemPrompt,
    messages: history.map(h => ({ role: h.role, content: h.text }))
  });
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) {
    const key = await crypto.subtle.importKey('raw', encoder.encode(apiKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(payload))))
      .map(b => b.toString(16).padStart(2, '0')).join('');
    headers['X-LingQun-Signature'] = sig;
    headers['X-AgentPeerChat-Signature'] = sig;
    headers.Authorization = `Bearer ${apiKey}`;
  }
  const response = await fetch(bridge.base_url, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(60000),
    headers,
    body: payload
  });
  if (!response.ok) throw new Error(`Webhook HTTP ${response.status}`);
  const ct = response.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const data = await response.json() as { reply?: string; content?: string; text?: string; reasoning?: string };
    return { text: data.reply || data.content || data.text || '（Webhook 已接受）', reasoning: data.reasoning };
  }
  return { text: (await response.text()).trim() || '（Webhook 已接受）' };
}

async function fetchUpstreamModels({ adapterType, baseUrl, apiKey }: {
  adapterType: BridgeAdapterType;
  baseUrl: string;
  apiKey: string | null;
}): Promise<string[]> {
  const base = baseUrl.replace(/\/+$/, '');
  if (adapterType === 'gemini') {
    if (!apiKey) throw new Error('Gemini 需要填写 API Key 才能拉取可用模型列表。');
    const res = await fetch(`${base}/v1beta/models?pageSize=100&key=${encodeURIComponent(apiKey)}`, {
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 160)}`);
    const data = await res.json() as { models?: { name?: string; supportedGenerationMethods?: string[] }[] };
    const list = (data.models || [])
      .filter(m => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
      .map(m => String(m.name || '').replace(/^models\//, ''))
      .filter(Boolean);
    return [...new Set(list)].slice(0, 80);
  }
  if (adapterType === 'anthropic') {
    if (!apiKey) throw new Error('Anthropic 需要填写 API Key 才能拉取可用模型列表。');
    const res = await fetch(`${base}/v1/models?limit=100`, {
      signal: AbortSignal.timeout(15000),
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 160)}`);
    const data = await res.json() as { data?: { id?: string }[] };
    return [...new Set((data.data || []).map(m => String(m.id || '')).filter(Boolean))].slice(0, 80);
  }
  if (adapterType === 'openai' || adapterType === 'fastgpt') {
    const endpoint = base.endsWith('/models')
      ? base
      : base.endsWith('/chat/completions')
        ? base.replace(/\/chat\/completions$/, '/models')
        : (/\/v\d(?:beta)?$/i.test(base) || base.includes('/compatible-mode/') || base.includes('/paas/'))
          ? `${base}/models`
          : `${base}/v1/models`;
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(15000), headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 160)}`);
    const data = await res.json() as { data?: { id?: string }[]; models?: { name?: string; id?: string }[] };
    const raw = (data.data || []).map(m => String(m.id || ''))
      .concat((data.models || []).map(m => String(m.id || m.name || '')))
      .filter(Boolean);
    return [...new Set(raw)].slice(0, 80);
  }
  throw new Error('该平台类型无需拉取模型列表，请按提示填写 Bot ID 或应用密钥即可。');
}
