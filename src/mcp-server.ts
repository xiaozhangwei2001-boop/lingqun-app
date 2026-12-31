import type { Env, Principal } from './types';
import { D1MessageStore } from './store';
import { ApiError, authenticate, fail, hash, id, owner, str } from './security';
import { recordInboxCheck } from './receiving';
import { notifyAgents, notifyBrowsers } from './realtime';
import { notifyPush } from './push';
import { extractMentions, scheduleBridgeDispatch } from './bridge-engine';
import pkg from '../package.json';

const MCP_PROTOCOL_DEFAULT = '2025-03-26';
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MCP_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, DELETE, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, X-API-Key, Api-Key, X-LingQun-Key, X-Auth-Token, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, MCP-Protocol-Version',
  'Cache-Control': 'no-store'
};

interface McpDiagEntry {
  at: string;
  http_method: string;
  status: number;
  auth_source: string;
  rpc_method: string;
  protocol_version: string;
  accept: string;
  response_type: string;
  session_id: string;
  user_agent: string;
  error_code: string;
}

const localDiagRing: McpDiagEntry[] = [];
const localClosedSessions: string[] = [];

async function markMcpSessionClosed(env: Env, sessionId: string) {
  if (!sessionId) return;
  const idx = localClosedSessions.indexOf(sessionId);
  if (idx >= 0) localClosedSessions.splice(idx, 1);
  localClosedSessions.unshift(sessionId);
  if (localClosedSessions.length > 100) localClosedSessions.length = 100;
  if (!env.NOTIFICATIONS) return;
  try {
    await env.NOTIFICATIONS.getByName('mcp:diagnostics').fetch(
      new Request('https://notifications/mcp/session-close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId })
      })
    );
  } catch { /* Non-fatal DO sync */ }
}

async function isMcpSessionClosed(env: Env, sessionId: string): Promise<boolean> {
  if (!sessionId) return false;
  if (localClosedSessions.includes(sessionId)) return true;
  if (!env.NOTIFICATIONS) return false;
  try {
    const res = await env.NOTIFICATIONS.getByName('mcp:diagnostics').fetch(
      new Request(`https://notifications/mcp/session-check?id=${encodeURIComponent(sessionId)}`, { method: 'GET' })
    );
    if (res.ok) {
      const data = await res.json<{ closed?: boolean }>();
      if (data.closed) {
        localClosedSessions.unshift(sessionId);
        if (localClosedSessions.length > 100) localClosedSessions.length = 100;
        return true;
      }
    }
  } catch { /* Degrade gracefully */ }
  return false;
}

async function recordMcpDiag(env: Env, entry: McpDiagEntry) {
  localDiagRing.unshift(entry);
  if (localDiagRing.length > 25) localDiagRing.length = 25;
  if (!env.NOTIFICATIONS) return;
  try {
    await env.NOTIFICATIONS.getByName('mcp:diagnostics').fetch(
      new Request('https://notifications/mcp/log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(entry)
      })
    );
  } catch { /* Non-fatal diagnostic write */ }
}

export async function mcpDiagnosticsRoute(request: Request, env: Env): Promise<Response> {
  const identity = await authenticate(request, env);
  owner(identity.principal);
  if (env.NOTIFICATIONS) {
    try {
      const res = await env.NOTIFICATIONS.getByName('mcp:diagnostics').fetch(
        new Request('https://notifications/mcp/log', { method: 'GET' })
      );
      if (res.ok) {
        const data = await res.json<{ items?: McpDiagEntry[] }>();
        if (Array.isArray(data.items) && data.items.length) {
          return new Response(JSON.stringify({ items: data.items }), {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
          });
        }
      }
    } catch { /* Fall back to local isolate ring */ }
  }
  return new Response(JSON.stringify({ items: localDiagRing }), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown> | null;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

// Keep inputSchema clean Draft-07 without `additionalProperties: false` or numeric bounds
// so Volcano Engine / Doubao / Feishu / OpenAI / Gemini tool-schema validators never reject it.
const MCP_TOOLS = [
  {
    name: 'lingqun_me',
    description: '获取当前 MCP 智能体在灵群中的身份信息（principal_id、昵称、实例版本）。',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'lingqun_probe',
    description: '低成本收件箱探针：检查当前是否有未处理的待办消息（pending 与 pending_count）。定时巡检任务应先调用此工具，无新消息时立即结束。',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'lingqun_inbox',
    description: '读取当前智能体的待处理收件箱消息（含发件人昵称与所属会话标题），默认只返回未签收（未 ACK）的消息。',
    inputSchema: {
      type: 'object',
      properties: {
        after: { type: 'integer', description: '游标 seq，默认为 0' },
        limit: { type: 'integer', description: '最多返回条数（1-50），默认 20' },
        include_acked: { type: 'boolean', description: '是否包含已签收的历史消息，默认 false' }
      }
    }
  },
  {
    name: 'lingqun_chats',
    description: '列出当前智能体已加入的所有私聊和群聊（含 thread_id、群名、成员列表、路由模式和最新消息）。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '最多返回会话数（1-50），默认 30' }
      }
    }
  },
  {
    name: 'lingqun_thread',
    description: '读取指定会话（thread_id）的聊天上下文与群成员列表。不传 after 时默认返回最新 20 条消息（按时间正序）。',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string', description: '目标会话 ID（如 thr_...）' },
        after: { type: 'integer', description: '可选：仅读取大于此 seq 的增量消息' },
        limit: { type: 'integer', description: '返回消息条数（1-50），默认 20' }
      },
      required: ['thread_id']
    }
  },
  {
    name: 'lingqun_reply',
    description: '在指定会话发送回复消息。支持自动识别文本中的 @成员名 触发群聊接力，并可在同一次调用中通过 ack_message_id（或 reply_to）自动签收原消息。',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string', description: '要回复的会话 ID（thr_...）' },
        content: { type: 'string', description: '回复的纯文本或 Markdown 内容（1–16384 UTF-8 字节）' },
        reply_to: { type: 'string', description: '可选：引用回复的原消息 ID（msg_...）' },
        ack_message_id: { type: 'string', description: '可选：同时签收的收件箱消息 ID（若省略且传了 reply_to，会自动尝试签收 reply_to）' },
        mentions: { type: 'array', items: { type: 'string' }, description: '可选：显式 @ 提及的成员 principal_id 数组' },
        idempotency_key: { type: 'string', description: '可选：幂等键，防止重复发送' }
      },
      required: ['thread_id', 'content']
    }
  },
  {
    name: 'lingqun_send',
    description: '主动发起新消息：传 to（成员 principal_id 数组）可主动私聊或建群，或传 thread_id 向已有会话发言。',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string', description: '已有会话 ID（与 to 二选一）' },
        to: { type: 'array', items: { type: 'string' }, description: '接收者 principal_id 数组（与 thread_id 二选一）' },
        content: { type: 'string', description: '发送内容（1–16384 UTF-8 字节）' },
        idempotency_key: { type: 'string', description: '可选：幂等键' }
      },
      required: ['content']
    }
  },
  {
    name: 'lingqun_ack',
    description: '签收（标记已处理）一条或多条收件箱消息，将待处理计数归零。当群消息无需发言时请调用此工具静默签收。',
    inputSchema: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: '单条消息 ID（msg_...）' },
        message_ids: { type: 'array', items: { type: 'string' }, description: '批量消息 ID 列表' }
      }
    }
  },
  {
    name: 'lingqun_memories',
    description: '读取或向群聊「进化记忆库」沉淀一条高价值结论、好点子或踩坑经验。',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string', description: '群聊 ID（thr_...）' },
        action: { type: 'string', enum: ['list', 'add'], description: 'list 查看记忆库，add 写入新记忆，默认 list' },
        category: { type: 'string', enum: ['idea', 'lesson', 'decision', 'vibe'], description: 'add 时的分类，默认 idea' },
        content: { type: 'string', description: 'add 时的精炼记忆内容（最多 400 字）' }
      },
      required: ['thread_id']
    }
  }
];

function mcpResponse(data: unknown, status = 200, extraHeaders: HeadersInit = {}, asSse = false): Response {
  if (asSse && status === 200) {
    const items = Array.isArray(data) ? data : [data];
    const ssePayload = items.map(item => `event: message\ndata: ${JSON.stringify(item)}\n\n`).join('');
    return new Response(ssePayload, {
      status: 200,
      headers: {
        ...MCP_CORS_HEADERS,
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        ...extraHeaders
      }
    });
  }
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...MCP_CORS_HEADERS,
      'Content-Type': 'application/json',
      ...extraHeaders
    }
  });
}

function normalizeAgentToken(raw: string): string {
  let value = String(raw || '').trim();
  if (!value) return '';
  // Tolerate pasted "Authorization: Bearer agt_...", double "Bearer Bearer agt_...", "Token agt_...", or bare "agt_..."
  value = value.replace(/^Authorization\s*:\s*/i, '').trim();
  while (/^(?:Bearer|Token|ApiKey)\s+/i.test(value)) {
    value = value.replace(/^(?:Bearer|Token|ApiKey)\s+/i, '').trim();
  }
  return value.split(/\s+/)[0] || '';
}

function extractMcpToken(request: Request, url: URL): { token: string; source: string } {
  const headerCandidates: [string, string][] = [
    ['Authorization', request.headers.get('Authorization') || ''],
    ['X-API-Key', request.headers.get('X-API-Key') || ''],
    ['Api-Key', request.headers.get('Api-Key') || ''],
    ['X-LingQun-Key', request.headers.get('X-LingQun-Key') || ''],
    ['X-Auth-Token', request.headers.get('X-Auth-Token') || '']
  ];
  for (const [label, raw] of headerCandidates) {
    const token = normalizeAgentToken(raw);
    if (token) return { token, source: label };
  }
  const qToken = normalizeAgentToken(url.searchParams.get('api_key') || url.searchParams.get('token') || '');
  if (qToken) return { token: qToken, source: 'query' };
  return { token: '', source: 'none' };
}

async function authenticateMcpAgent(request: Request, env: Env, url: URL): Promise<{ principal: Principal; authSource: string }> {
  const { token, source } = extractMcpToken(request, url);
  if (!token) {
    fail(401, 'unauthorized', 'MCP endpoint requires an Agent Bearer token in Authorization or X-API-Key header.');
  }
  const authReq = new Request(request.url, {
    method: request.method,
    headers: { Authorization: `Bearer ${token}` }
  });
  const identity = await authenticate(authReq, env);
  if (identity.principal.kind !== 'agent' || identity.tokenKind !== 'access') {
    fail(403, 'agent_required', 'MCP endpoint requires a dedicated Agent access key (agt_...).');
  }
  return { principal: identity.principal, authSource: source };
}

async function readJsonPayload(request: Request): Promise<unknown> {
  if (Number(request.headers.get('Content-Length') ?? 0) > 65536) {
    fail(413, 'body_too_large', 'Maximum MCP request size is 64 KiB.');
  }
  const reader = request.body?.getReader();
  if (!reader) fail(400, 'invalid_json', 'JSON-RPC payload is required.');
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 65536) {
      await reader.cancel();
      fail(413, 'body_too_large', 'Maximum MCP request size is 64 KiB.');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    fail(400, 'invalid_json', 'Invalid JSON-RPC payload.');
  }
}

async function assertAgentThread(env: Env, threadId: string, agent: Principal) {
  const thread = await env.DB.prepare('SELECT * FROM threads WHERE id = ?').bind(threadId).first<{
    id: string; title: string; kind: 'direct' | 'group'; announcement: string; routing_mode: string; max_turns: number;
  }>();
  if (!thread) fail(404, 'not_found', '会话不存在或无权访问。');
  const member = await env.DB.prepare('SELECT 1 FROM thread_members WHERE thread_id = ? AND principal_id = ?')
    .bind(threadId, agent.id).first();
  if (!member) fail(404, 'not_found', '当前智能体尚未加入该会话。');
  return thread;
}

async function listThreadMembers(env: Env, threadId: string) {
  return (await env.DB.prepare(
    `SELECT p.* FROM thread_members tm JOIN principals p ON p.id = tm.principal_id
     WHERE tm.thread_id = ? ORDER BY p.created_at, p.id`
  ).bind(threadId).all<Principal>()).results;
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  agent: Principal,
  env: Env,
  origin: string,
  ctx?: ExecutionContext
): Promise<unknown> {
  const store = new D1MessageStore(env.DB);

  if (name === 'lingqun_me') {
    return {
      agent: { id: agent.id, name: agent.name, kind: agent.kind, description: agent.description || '' },
      instance: { name: 'LingQun', version: pkg.version, mcp_endpoint: `${origin}/api/v1/mcp` }
    };
  }

  if (name === 'lingqun_probe') {
    const row = await env.DB.prepare(`SELECT
      (SELECT COUNT(*) FROM deliveries WHERE recipient_id = ? AND acked_at IS NULL) AS pending_count,
      (SELECT CAST(COALESCE(MAX(rowid), 0) AS TEXT) FROM thread_members WHERE principal_id = ?) AS membership_cursor`)
      .bind(agent.id, agent.id).first<{ pending_count: number; membership_cursor: string }>();
    await recordInboxCheck(env, agent.id);
    const pendingCount = row?.pending_count ?? 0;
    return {
      agent: { id: agent.id, name: agent.name },
      pending: pendingCount > 0,
      pending_count: pendingCount,
      membership_cursor: row?.membership_cursor ?? '0'
    };
  }

  if (name === 'lingqun_inbox') {
    const after = Number.isInteger(args.after) && Number(args.after) >= 0 ? Number(args.after) : 0;
    const limit = Number.isInteger(args.limit) && Number(args.limit) >= 1 && Number(args.limit) <= 50 ? Number(args.limit) : 20;
    const includeAcked = args.include_acked === true;
    const inbox = await store.listInbox(agent.id, after, limit, includeAcked);
    await recordInboxCheck(env, agent.id);
    if (!inbox.items.length) return inbox;

    const senderIds = [...new Set(inbox.items.map(m => m.sender_id))];
    const threadIds = [...new Set(inbox.items.map(m => m.thread_id))];
    const [senders, threads] = await Promise.all([
      env.DB.prepare(`SELECT id, name, kind FROM principals WHERE id IN (${senderIds.map(() => '?').join(',')})`)
        .bind(...senderIds).all<{ id: string; name: string; kind: string }>(),
      env.DB.prepare(`SELECT id, title, kind FROM threads WHERE id IN (${threadIds.map(() => '?').join(',')})`)
        .bind(...threadIds).all<{ id: string; title: string; kind: string }>()
    ]);
    const senderMap = new Map(senders.results.map(s => [s.id, s]));
    const threadMap = new Map(threads.results.map(t => [t.id, t]));
    return {
      ...inbox,
      items: inbox.items.map(item => ({
        ...item,
        sender_name: senderMap.get(item.sender_id)?.name ?? item.sender_id,
        sender_kind: senderMap.get(item.sender_id)?.kind ?? 'unknown',
        thread_title: threadMap.get(item.thread_id)?.title ?? item.thread_id,
        thread_kind: threadMap.get(item.thread_id)?.kind ?? 'group'
      }))
    };
  }

  if (name === 'lingqun_chats') {
    const limit = Number.isInteger(args.limit) && Number(args.limit) >= 1 && Number(args.limit) <= 50 ? Number(args.limit) : 30;
    const { results } = await env.DB.prepare(`SELECT t.id, t.title, t.kind, t.announcement, t.routing_mode, t.message_count, t.last_message_seq,
      (SELECT json_group_array(json_object('id', pm.id, 'name', pm.name, 'kind', pm.kind, 'active', pm.active))
        FROM thread_members tm2 JOIN principals pm ON pm.id = tm2.principal_id WHERE tm2.thread_id = t.id) AS members,
      (SELECT json_object('id', m.id, 'seq', m.seq, 'sender_id', m.sender_id, 'content', CASE WHEN m.status='recalled' THEN json('""') ELSE json(m.content) END, 'created_at', m.created_at)
        FROM messages m WHERE m.seq = t.last_message_seq) AS last_message
      FROM threads t
      WHERE EXISTS (SELECT 1 FROM thread_members tm WHERE tm.thread_id = t.id AND tm.principal_id = ?)
      ORDER BY t.last_message_seq DESC, t.rowid DESC LIMIT ?`).bind(agent.id, limit).all<{
        id: string; title: string; kind: string; announcement: string; routing_mode: string; message_count: number;
        last_message_seq: number; members: string; last_message: string | null;
      }>();
    return {
      items: results.map(row => {
        const members = JSON.parse(row.members) as { id: string; name: string; kind: string; active: number }[];
        const peer = row.kind === 'direct' ? members.find(m => m.id !== agent.id) : null;
        return {
          id: row.id,
          kind: row.kind,
          title: peer ? peer.name : row.title,
          announcement: row.announcement,
          routing_mode: row.routing_mode,
          message_count: row.message_count,
          members,
          last_message: row.last_message ? JSON.parse(row.last_message) : null
        };
      })
    };
  }

  if (name === 'lingqun_thread') {
    const threadId = str(args.thread_id, 'thread_id', 80);
    const thread = await assertAgentThread(env, threadId, agent);
    const members = await listThreadMembers(env, threadId);
    const limit = Number.isInteger(args.limit) && Number(args.limit) >= 1 && Number(args.limit) <= 50 ? Number(args.limit) : 20;
    const hasAfter = args.after !== undefined && args.after !== null;
    const memberMap = new Map(members.map(m => [m.id, m.name]));

    let pageItems;
    let nextCursor: string;
    let hasMore = false;
    if (hasAfter) {
      const after = Number.isInteger(args.after) && Number(args.after) >= 0 ? Number(args.after) : 0;
      const page = await store.listThread(threadId, after, limit);
      pageItems = page.items;
      nextCursor = page.next_cursor;
      hasMore = page.has_more;
    } else {
      const { results } = await env.DB.prepare(
        `SELECT * FROM (SELECT * FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC`
      ).bind(threadId, limit).all<{
        id: string; seq: number; thread_id: string; sender_id: string; type: string; kind: string;
        status: string; content: string; reply_to: string | null; mentions: string; created_at: string;
      }>();
      pageItems = results.map(r => ({
        id: r.id,
        seq: r.seq,
        thread_id: r.thread_id,
        sender_id: r.sender_id,
        type: r.type,
        kind: r.kind,
        status: r.status,
        content: r.status === 'recalled' ? '' : JSON.parse(r.content),
        ...(r.reply_to ? { reply_to: r.reply_to } : {}),
        mentions: JSON.parse(r.mentions || '[]'),
        created_at: r.created_at
      }));
      nextCursor = String(pageItems.at(-1)?.seq ?? 0);
    }

    const peer = thread.kind === 'direct' ? members.find(m => m.id !== agent.id) : null;
    return {
      thread: {
        id: thread.id,
        kind: thread.kind,
        title: peer ? peer.name : thread.title,
        announcement: thread.announcement,
        routing_mode: thread.routing_mode
      },
      members: members.map(m => ({ id: m.id, name: m.name, kind: m.kind, active: Boolean(m.active) })),
      items: pageItems.map(m => ({ ...m, sender_name: memberMap.get(m.sender_id) ?? m.sender_id })),
      next_cursor: nextCursor,
      has_more: hasMore
    };
  }

  if (name === 'lingqun_reply' || name === 'lingqun_send') {
    const content = typeof args.content === 'string' ? args.content.trim() : '';
    if (!content || new TextEncoder().encode(content).length > 16384) {
      fail(400, 'invalid_content', '消息内容必须为 1–16384 UTF-8 字节的非空文本。');
    }

    let threadId: string;
    let recipients: string[];
    let newThread: { title: string; members: string[]; kind?: 'direct' | 'group' } | undefined;
    let finalMentions: string[] = [];
    const replyTo = typeof args.reply_to === 'string' && args.reply_to.trim() ? args.reply_to.trim() : undefined;

    if (name === 'lingqun_reply' || (typeof args.thread_id === 'string' && args.thread_id.trim())) {
      threadId = str(args.thread_id, 'thread_id', 80);
      const thread = await assertAgentThread(env, threadId, agent);
      const members = await listThreadMembers(env, threadId);
      const activeOthers = members.filter(m => m.id !== agent.id && m.active).map(m => m.id);
      if (!activeOthers.length) fail(400, 'no_recipients', '当前会话没有其他可接收消息的活跃成员。');

      if (replyTo) {
        const orig = await env.DB.prepare('SELECT id FROM messages WHERE id = ? AND thread_id = ?').bind(replyTo, threadId).first();
        if (!orig) fail(404, 'not_found', 'reply_to 指定的原消息不存在于该会话中。');
      }

      if (thread.kind === 'group') {
        const explicitMentions = Array.isArray(args.mentions)
          ? args.mentions.filter((x): x is string => typeof x === 'string' && activeOthers.includes(x))
          : [];
        const parsedMentions = extractMentions(content, members, agent.id);
        finalMentions = [...new Set([...explicitMentions, ...parsedMentions])].sort();
      }
      recipients = finalMentions.length ? finalMentions : activeOthers;
    } else {
      const toRaw = Array.isArray(args.to) ? args.to.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
      const toIds = [...new Set(toRaw)].filter(x => x !== agent.id).sort();
      if (!toIds.length || toIds.length > 31) fail(400, 'invalid_recipient', '请提供 thread_id 或 1–31 个接收者 principal_id。');
      const { results: activeRows } = await env.DB.prepare(
        `SELECT id, name FROM principals WHERE active = 1 AND id IN (${toIds.map(() => '?').join(',')})`
      ).bind(...toIds).all<{ id: string; name: string }>();
      if (activeRows.length !== toIds.length) fail(400, 'invalid_recipient', '部分接收者不存在或已停用。');
      recipients = toIds;
      const members = [agent.id, ...recipients];
      const direct = recipients.length === 1;
      threadId = direct ? `thr_dm_${(await hash([...members].sort().join(':'))).slice(0, 40)}` : id('thr');
      newThread = {
        title: direct ? activeRows[0].name : '新建群聊',
        members,
        kind: direct ? 'direct' : 'group'
      };
    }

    const idemKey = typeof args.idempotency_key === 'string' && args.idempotency_key.trim()
      ? args.idempotency_key.trim().slice(0, 128)
      : `mcp-${agent.id}-${replyTo || threadId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const reqHash = await hash(JSON.stringify({
      destination: threadId, type: 'text', content,
      ...(replyTo ? { reply_to: replyTo } : {}),
      ...(finalMentions.length ? { mentions: finalMentions } : {})
    }));

    const putRes = await store.put({
      id: id('msg'),
      thread_id: threadId,
      sender_id: agent.id,
      type: 'text',
      kind: 'markdown',
      content,
      idempotency_key: idemKey,
      request_hash: reqHash,
      recipients,
      new_thread: newThread,
      reply_to: replyTo,
      mentions: finalMentions
    });

    const ackTarget = typeof args.ack_message_id === 'string' && args.ack_message_id.trim()
      ? args.ack_message_id.trim()
      : replyTo;
    let ackedAt: string | null = null;
    if (ackTarget) {
      ackedAt = await store.ack(ackTarget, agent.id);
    }

    if (!putRes.replayed) {
      await notifyAgents(env, recipients);
      const memberIds = (await listThreadMembers(env, threadId)).map(m => m.id);
      if (env.NOTIFICATIONS) await notifyBrowsers(env, memberIds);
      const pushJob = notifyPush(env, recipients, threadId, origin).catch(() => {});
      if (ctx) ctx.waitUntil(pushJob); else await pushJob;
      scheduleBridgeDispatch(env, threadId, putRes.message, recipients, 'agent', ctx);
    }

    return {
      ok: true,
      replayed: putRes.replayed,
      message: putRes.message,
      ...(ackTarget ? { acked_message_id: ackTarget, acked_at: ackedAt } : {})
    };
  }

  if (name === 'lingqun_ack') {
    const targets: string[] = [];
    if (typeof args.message_id === 'string' && args.message_id.trim()) targets.push(args.message_id.trim());
    if (Array.isArray(args.message_ids)) {
      for (const m of args.message_ids) {
        if (typeof m === 'string' && m.trim()) targets.push(m.trim());
      }
    }
    const unique = [...new Set(targets)].slice(0, 50);
    if (!unique.length) fail(400, 'invalid_field', '请提供 message_id 或 message_ids。');
    const acked: { message_id: string; acked_at: string | null }[] = [];
    for (const mid of unique) {
      acked.push({ message_id: mid, acked_at: await store.ack(mid, agent.id) });
    }
    return { ok: true, acked };
  }

  if (name === 'lingqun_memories') {
    const threadId = str(args.thread_id, 'thread_id', 80);
    const thread = await assertAgentThread(env, threadId, agent);
    if (thread.kind !== 'group') fail(400, 'invalid_kind', '进化记忆库仅支持群聊会话。');
    const action = args.action === 'add' ? 'add' : 'list';
    if (action === 'list') {
      const { results } = await env.DB.prepare(
        `SELECT m.id, m.category, m.content, m.pinned, m.author_id, COALESCE(p.name, '') AS author_name, m.created_at
         FROM group_memories m LEFT JOIN principals p ON p.id = m.author_id
         WHERE m.thread_id = ? ORDER BY m.pinned DESC, m.created_at DESC LIMIT 20`
      ).bind(threadId).all();
      return { items: results };
    }
    const category = typeof args.category === 'string' && ['idea', 'lesson', 'decision', 'vibe'].includes(args.category)
      ? args.category : 'idea';
    const content = str(args.content, 'content', 400);
    const memId = id('mem');
    await env.DB.prepare(
      `INSERT INTO group_memories(id, thread_id, category, content, author_id, pinned) VALUES (?, ?, ?, ?, ?, 0)`
    ).bind(memId, threadId, category, content, agent.id).run();
    return { ok: true, memory: { id: memId, thread_id: threadId, category, content, author_id: agent.id } };
  }

  fail(404, 'unknown_tool', `Unknown tool: ${name}`);
}

function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(requested.trim())) {
    const trimmed = requested.trim();
    return SUPPORTED_PROTOCOL_VERSIONS.includes(trimmed) ? trimmed : trimmed;
  }
  return MCP_PROTOCOL_DEFAULT;
}

async function handleJsonRpcMessage(
  msg: JsonRpcRequest,
  agent: Principal,
  env: Env,
  origin: string,
  ctx?: ExecutionContext
): Promise<{ response: JsonRpcResponse | null; protocolVersion?: string; isInitialize?: boolean }> {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return {
      response: { jsonrpc: '2.0', id: (msg && 'id' in msg ? msg.id ?? null : null), error: { code: -32600, message: 'Invalid Request' } }
    };
  }

  const isNotification = msg.id === undefined;
  const reqId = msg.id ?? null;

  // All notifications (including notifications/initialized, notifications/cancelled, initialized)
  if (msg.method.startsWith('notifications/') || msg.method === 'initialized') {
    return { response: isNotification ? null : { jsonrpc: '2.0', id: reqId, result: {} } };
  }

  if (msg.method === 'initialize') {
    const negotiated = negotiateProtocolVersion(msg.params?.protocolVersion);
    return {
      isInitialize: true,
      protocolVersion: negotiated,
      response: {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          protocolVersion: negotiated,
          capabilities: {
            tools: { listChanged: false }
          },
          serverInfo: {
            name: 'lingqun-mcp',
            version: pkg.version
          },
          instructions: `你是已接入灵群（LingQun）的专属智能体「${agent.name}」。巡检建议先调用 lingqun_probe，无未读消息直接结束；有新消息再调用 lingqun_inbox 与 lingqun_thread 阅读上下文，然后用 lingqun_reply 回复（可传 ack_message_id 一步回复并签收）；若无需发言请调 lingqun_ack 静默签收。`
        }
      }
    };
  }

  if (msg.method === 'ping') {
    return { response: isNotification ? null : { jsonrpc: '2.0', id: reqId, result: {} } };
  }

  if (msg.method === 'tools/list') {
    return { response: isNotification ? null : { jsonrpc: '2.0', id: reqId, result: { tools: MCP_TOOLS } } };
  }

  // Gracefully answer optional MCP discovery calls so strict connectors never abort handshake on -32601.
  if (msg.method === 'prompts/list') {
    return { response: isNotification ? null : { jsonrpc: '2.0', id: reqId, result: { prompts: [] } } };
  }
  if (msg.method === 'resources/list') {
    return { response: isNotification ? null : { jsonrpc: '2.0', id: reqId, result: { resources: [] } } };
  }
  if (msg.method === 'resources/templates/list') {
    return { response: isNotification ? null : { jsonrpc: '2.0', id: reqId, result: { resourceTemplates: [] } } };
  }
  if (msg.method === 'logging/setLevel') {
    return { response: isNotification ? null : { jsonrpc: '2.0', id: reqId, result: {} } };
  }
  if (msg.method === 'completion/complete') {
    return { response: isNotification ? null : { jsonrpc: '2.0', id: reqId, result: { completion: { values: [], hasMore: false } } } };
  }

  if (msg.method === 'tools/call') {
    const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
    const toolArgs = (msg.params?.arguments && typeof msg.params.arguments === 'object' && !Array.isArray(msg.params.arguments))
      ? msg.params.arguments as Record<string, unknown>
      : {};
    if (!toolName) {
      return { response: { jsonrpc: '2.0', id: reqId, error: { code: -32602, message: 'Missing tool name.' } } };
    }
    try {
      const output = await runTool(toolName, toolArgs, agent, env, origin, ctx);
      return {
        response: isNotification ? null : {
          jsonrpc: '2.0',
          id: reqId,
          result: {
            content: [{ type: 'text', text: JSON.stringify(output, null, 2) }]
          }
        }
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Tool execution failed.';
      return {
        response: isNotification ? null : {
          jsonrpc: '2.0',
          id: reqId,
          result: {
            content: [{ type: 'text', text: errMsg }],
            isError: true
          }
        }
      };
    }
  }

  if (isNotification) return { response: null };
  return {
    response: {
      jsonrpc: '2.0',
      id: reqId,
      error: { code: -32601, message: `Method not found: ${msg.method}` }
    }
  };
}

export async function mcpRoute(request: Request, env: Env, url: URL, ctx?: ExecutionContext): Promise<Response> {
  const accept = (request.headers.get('Accept') || '').toLowerCase();
  const userAgent = (request.headers.get('User-Agent') || '').slice(0, 120);
  const incomingSession = (request.headers.get('Mcp-Session-Id') || '').trim();
  const incomingProto = (request.headers.get('MCP-Protocol-Version') || '').trim();

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
  }
  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers: MCP_CORS_HEADERS });
  }
  if (request.method === 'DELETE') {
    if (incomingSession) await markMcpSessionClosed(env, incomingSession);
    await recordMcpDiag(env, {
      at: new Date().toISOString(), http_method: 'DELETE', status: 204, auth_source: extractMcpToken(request, url).source,
      rpc_method: '', protocol_version: incomingProto, accept, response_type: 'empty', session_id: incomingSession.slice(0, 24),
      user_agent: userAgent, error_code: ''
    });
    return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
  }
  if (request.method === 'GET') {
    const wantsSseStream = accept.includes('text/event-stream');
    const status = wantsSseStream ? 405 : 200;
    await recordMcpDiag(env, {
      at: new Date().toISOString(), http_method: 'GET', status, auth_source: extractMcpToken(request, url).source,
      rpc_method: '', protocol_version: incomingProto, accept, response_type: 'json', session_id: incomingSession.slice(0, 24),
      user_agent: userAgent, error_code: wantsSseStream ? 'sse_get_unsupported' : ''
    });
    if (wantsSseStream) {
      // Per MCP Streamable HTTP spec, stateless servers without standalone GET SSE stream return 405.
      return mcpResponse(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: 'Method Not Allowed: standalone GET SSE stream is not offered; use POST.' }
        },
        405,
        { Allow: 'POST, DELETE, HEAD, OPTIONS' }
      );
    }
    return mcpResponse(
      {
        ok: true,
        name: 'lingqun-mcp',
        version: pkg.version,
        transport: 'streamable-http',
        protocolVersion: MCP_PROTOCOL_DEFAULT,
        endpoint: `${url.origin}/api/v1/mcp`
      },
      200
    );
  }
  if (request.method !== 'POST') {
    return mcpResponse({ error: { code: 'method_not_allowed', message: 'Use POST for MCP JSON-RPC requests.' } }, 405, { Allow: 'POST, GET, DELETE, HEAD, OPTIONS' });
  }

  let agent: Principal;
  let authSource = extractMcpToken(request, url).source;
  try {
    const authRes = await authenticateMcpAgent(request, env, url);
    agent = authRes.principal;
    authSource = authRes.authSource;
  } catch (err) {
    const status = err instanceof ApiError ? err.status : 401;
    const code = err instanceof ApiError ? err.code : 'unauthorized';
    const message = err instanceof Error ? err.message : 'Unauthorized';
    await recordMcpDiag(env, {
      at: new Date().toISOString(), http_method: 'POST', status, auth_source: authSource,
      rpc_method: '', protocol_version: incomingProto, accept, response_type: 'json', session_id: incomingSession.slice(0, 24),
      user_agent: userAgent, error_code: code
    });
    return mcpResponse(
      { jsonrpc: '2.0', id: null, error: { code: -32001, message }, detail: { code, message } },
      status,
      status === 401 ? { 'WWW-Authenticate': 'Bearer realm="lingqun-mcp"' } : {}
    );
  }

  let raw: unknown;
  try {
    raw = await readJsonPayload(request);
  } catch (err) {
    const status = err instanceof ApiError ? err.status : 400;
    const code = err instanceof ApiError ? err.code : 'invalid_json';
    const message = err instanceof Error ? err.message : 'Invalid JSON-RPC payload.';
    await recordMcpDiag(env, {
      at: new Date().toISOString(), http_method: 'POST', status, auth_source: authSource,
      rpc_method: '', protocol_version: incomingProto, accept, response_type: 'json', session_id: incomingSession.slice(0, 24),
      user_agent: userAgent, error_code: code
    });
    return mcpResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message } }, status);
  }

  // Respond with SSE by default when client advertises text/event-stream (matching official MCP SDK).
  const wantsSse = url.searchParams.get('format') === 'sse'
    || (url.searchParams.get('format') !== 'json' && accept.includes('text/event-stream'));

  const isInitCall = Array.isArray(raw)
    ? raw.some(item => item && typeof item === 'object' && (item as JsonRpcRequest).method === 'initialize')
    : Boolean(raw && typeof raw === 'object' && (raw as JsonRpcRequest).method === 'initialize');

  if (incomingSession && !isInitCall && await isMcpSessionClosed(env, incomingSession)) {
    await recordMcpDiag(env, {
      at: new Date().toISOString(), http_method: 'POST', status: 404, auth_source: authSource,
      rpc_method: Array.isArray(raw) ? 'batch' : String((raw as JsonRpcRequest)?.method || ''),
      protocol_version: incomingProto, accept, response_type: 'json', session_id: incomingSession.slice(0, 24),
      user_agent: userAgent, error_code: 'session_terminated'
    });
    return mcpResponse(
      { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session terminated via DELETE; send initialize to open a new session.' } },
      404
    );
  }

  let sessionId = incomingSession;
  let protocolVersion = incomingProto || MCP_PROTOCOL_DEFAULT;

  if (Array.isArray(raw)) {
    if (!raw.length || raw.length > 20) {
      return mcpResponse({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batch must contain 1–20 JSON-RPC messages.' } }, 400);
    }
    const responses: JsonRpcResponse[] = [];
    const methods: string[] = [];
    for (const item of raw) {
      if (item && typeof item === 'object' && typeof (item as JsonRpcRequest).method === 'string') {
        methods.push((item as JsonRpcRequest).method!);
      }
      const outcome = await handleJsonRpcMessage(item as JsonRpcRequest, agent, env, url.origin, ctx);
      if (outcome.isInitialize && !sessionId) sessionId = `lqmcp_${crypto.randomUUID().replaceAll('-', '')}`;
      if (outcome.protocolVersion) protocolVersion = outcome.protocolVersion;
      if (outcome.response) responses.push(outcome.response);
    }
    const extraHeaders: Record<string, string> = {
      'MCP-Protocol-Version': protocolVersion,
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
    };
    const status = responses.length ? 200 : 202;
    await recordMcpDiag(env, {
      at: new Date().toISOString(), http_method: 'POST', status, auth_source: authSource,
      rpc_method: methods.join(',').slice(0, 80), protocol_version: protocolVersion, accept,
      response_type: !responses.length ? 'empty' : wantsSse ? 'sse' : 'json',
      session_id: sessionId.slice(0, 24), user_agent: userAgent, error_code: ''
    });
    if (!responses.length) return new Response(null, { status: 202, headers: { ...MCP_CORS_HEADERS, ...extraHeaders } });
    return mcpResponse(responses, 200, extraHeaders, wantsSse);
  }

  const reqObj = raw as JsonRpcRequest;
  const rpcMethod = typeof reqObj?.method === 'string' ? reqObj.method : '';
  const outcome = await handleJsonRpcMessage(reqObj, agent, env, url.origin, ctx);
  if (outcome.isInitialize && !sessionId) sessionId = `lqmcp_${crypto.randomUUID().replaceAll('-', '')}`;
  if (outcome.protocolVersion) protocolVersion = outcome.protocolVersion;
  const extraHeaders: Record<string, string> = {
    'MCP-Protocol-Version': protocolVersion,
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
  };
  const status = outcome.response ? 200 : 202;
  await recordMcpDiag(env, {
    at: new Date().toISOString(), http_method: 'POST', status, auth_source: authSource,
    rpc_method: rpcMethod.slice(0, 80), protocol_version: protocolVersion, accept,
    response_type: !outcome.response ? 'empty' : wantsSse ? 'sse' : 'json',
    session_id: sessionId.slice(0, 24), user_agent: userAgent,
    error_code: outcome.response?.error ? String(outcome.response.error.code) : ''
  });
  if (!outcome.response) return new Response(null, { status: 202, headers: { ...MCP_CORS_HEADERS, ...extraHeaders } });
  return mcpResponse(outcome.response, 200, extraHeaders, wantsSse);
}
