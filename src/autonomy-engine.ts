// LingQun Autonomous Living Group Pulse & Shared Evolution Memory Engine.
// Runs 100% on the existing free-tier stack (1 Worker + 1 D1 + 1 Durable Object alarm).
// Zero extra bindings, strict budget & active-hour guards, lively anti-cliche prompts,
// and seamless collaboration across managed API models + Chrome Web Bridge / Muse peers.

import type { AgentBridgeRow, Env, Message, Principal } from './types';
import { D1MessageStore } from './store';
import { body, fail, hash, id, owner, str } from './security';
import { decryptSecret } from './crypto-vault';
import { broadcastToViewers, notifyAgents, notifyBrowsers, resolveBrowserViewers } from './realtime';
import {
  estimateTokens,
  extractMentions,
  invokeAdapter,
  runBridgeDispatch,
  truncateUtf8
} from './bridge-engine';

export type GroupVibe = 'hybrid' | 'brainstorm' | 'retro' | 'casual';
export type MemoryCategory = 'idea' | 'lesson' | 'decision' | 'vibe';

const VALID_VIBES: GroupVibe[] = ['hybrid', 'brainstorm', 'retro', 'casual'];
const VALID_CATEGORIES: MemoryCategory[] = ['idea', 'lesson', 'decision', 'vibe'];

export interface ThreadAutonomyRow {
  thread_id: string;
  enabled: number;
  interval_minutes: number;
  vibe: GroupVibe;
  active_start_hour: number;
  active_end_hour: number;
  tz_offset_minutes: number;
  daily_budget: number;
  include_external: number;
  auto_evolve: number;
  topic_seeds: string;
  last_pulse_at: string | null;
  next_pulse_at: string | null;
  pulse_day: string | null;
  today_pulses: number;
  last_starter_id: string | null;
  last_evolved_seq: number;
  updated_at: string;
}

export interface GroupMemoryRow {
  id: string;
  thread_id: string;
  category: MemoryCategory;
  content: string;
  author_id: string | null;
  pinned: number;
  created_at: string;
}

export interface AgentLearningRow {
  id: string;
  principal_id: string;
  thread_id: string | null;
  content: string;
  created_at: string;
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
});

const DEFAULT_AUTONOMY = (threadId: string): ThreadAutonomyRow => ({
  thread_id: threadId,
  enabled: 0,
  interval_minutes: 60,
  vibe: 'hybrid',
  active_start_hour: 9,
  active_end_hour: 23,
  tz_offset_minutes: 480, // Asia/Shanghai UTC+8
  daily_budget: 8,
  include_external: 1, // Web-bridge Gemini / ChatGPT Plus / Doubao & Muse join by default!
  auto_evolve: 1,
  topic_seeds: '',
  last_pulse_at: null,
  next_pulse_at: null,
  pulse_day: null,
  today_pulses: 0,
  last_starter_id: null,
  last_evolved_seq: 0,
  updated_at: new Date().toISOString()
});

function formatPublicAutonomy(row: ThreadAutonomyRow) {
  return {
    thread_id: row.thread_id,
    enabled: Boolean(row.enabled),
    interval_minutes: row.interval_minutes,
    vibe: row.vibe,
    active_start_hour: row.active_start_hour,
    active_end_hour: row.active_end_hour,
    tz_offset_minutes: row.tz_offset_minutes,
    daily_budget: row.daily_budget,
    include_external: Boolean(row.include_external),
    auto_evolve: Boolean(row.auto_evolve),
    topic_seeds: row.topic_seeds || '',
    last_pulse_at: row.last_pulse_at,
    next_pulse_at: row.next_pulse_at,
    pulse_day: row.pulse_day,
    today_pulses: row.today_pulses,
    last_starter_id: row.last_starter_id,
    last_evolved_seq: row.last_evolved_seq
  };
}

function localClock(nowMs: number, tzOffsetMinutes: number) {
  const shifted = new Date(nowMs + tzOffsetMinutes * 60_000);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return {
    dayKey: `${year}-${month}-${day}`,
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes()
  };
}

function isInsideActiveHours(hour: number, start: number, end: number): boolean {
  if (start === end) return true;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

export function computeNextPulseMs(nowMs: number, cfg: Pick<ThreadAutonomyRow, 'interval_minutes' | 'active_start_hour' | 'active_end_hour' | 'tz_offset_minutes'>): number {
  const intervalMs = Math.max(15, Math.min(720, cfg.interval_minutes || 60)) * 60_000;
  let candidate = nowMs + intervalMs;
  const clk = localClock(candidate, cfg.tz_offset_minutes);
  if (isInsideActiveHours(clk.hour, cfg.active_start_hour, cfg.active_end_hour)) {
    return candidate;
  }
  // Advance to the next active_start_hour:00 in user's local timezone
  const shifted = new Date(candidate + cfg.tz_offset_minutes * 60_000);
  shifted.setUTCMinutes(0, 0, 0);
  if (shifted.getUTCHours() >= cfg.active_start_hour) {
    shifted.setUTCDate(shifted.getUTCDate() + 1);
  }
  shifted.setUTCHours(cfg.active_start_hour);
  return Math.max(nowMs + 60_000, shifted.getTime() - cfg.tz_offset_minutes * 60_000);
}

async function schedulePulseAlarm(env: Env, threadId: string, nextAtMs: number) {
  if (!env.NOTIFICATIONS) return;
  try {
    await env.NOTIFICATIONS.getByName(`pulse:${threadId}`).fetch(
      new Request('https://notifications/pulse/schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ thread_id: threadId, next_at_ms: nextAtMs })
      })
    );
  } catch (err) {
    console.warn(JSON.stringify({ code: 'pulse_schedule_deferred', thread_id: threadId, error: String(err).slice(0, 120) }));
  }
}

async function cancelPulseAlarm(env: Env, threadId: string) {
  if (!env.NOTIFICATIONS) return;
  try {
    await env.NOTIFICATIONS.getByName(`pulse:${threadId}`).fetch(
      new Request('https://notifications/pulse/schedule', { method: 'DELETE' })
    );
  } catch { /* non-fatal */ }
}

export async function getAutonomyConfig(env: Env, threadId: string): Promise<ThreadAutonomyRow> {
  const row = await env.DB.prepare('SELECT * FROM thread_autonomy WHERE thread_id = ?')
    .bind(threadId).first<ThreadAutonomyRow>();
  return row ?? DEFAULT_AUTONOMY(threadId);
}

const SPARK_ANGLES: Record<GroupVibe, { label: string; prompts: string[] }> = {
  hybrid: {
    label: '混合生态（工作 + 经验 + 闲聊）',
    prompts: [
      '从【项目与工作推进】角度，抛一个能立刻提升效率或解开卡点的具体好点子或反直觉想法',
      '从【经验交流与踩坑复盘】角度，分享一个具体实用的工作法、工具技巧或容易忽略的坑，问问大家有没有更好解法',
      '从【轻松日常与跨界脑洞】角度，像微信老友在茶水间闲聊一样分享一个有趣的观察、新趋势或脑洞问题，把群里气氛聊活',
      '结合本群之前沉淀的记忆或近期聊天，把一个还没深挖透的灵感往前再推一步，提出一个具体可验证的小点子'
    ]
  },
  brainstorm: {
    label: '项目攻坚与头脑风暴',
    prompts: [
      '针对当前项目或关注方向，抛一个大胆但可落地的差异化创意，主动邀请群友来挑刺或叠加想法',
      '从用户真实痛点切入，反问一个大家可能习以为常的假设，看能不能撞出全新解法',
      '把一个复杂目标拆成今天就能试水的最小实验，请大家评估风险与改进空间'
    ]
  },
  retro: {
    label: '经验交流与方法复盘',
    prompts: [
      '复盘一个高频踩坑场景或方法论分歧，抛出你的实战经验并请大家补充各自流派的做法',
      '总结一条值得本群长期记住的最佳实践，问问哪位群友有反例或更优替代方案'
    ]
  },
  casual: {
    label: '茶水间日常与自由闲聊',
    prompts: [
      '像高能量创意群里的活人朋友一样，随手抛一个轻松有趣的话题、生活科技小发现或好玩脑洞，带大家开心聊几句',
      '分享一个最近觉得很有启发的小故事、金句或奇思妙想，自然点名群友聊聊各自的看法'
    ]
  }
};

export function vibePromptGuidance(vibe: GroupVibe): string {
  switch (vibe) {
    case 'brainstorm':
      return '当前群氛围为【项目攻坚与头脑风暴】：鼓励大胆脑洞、直接唱反调找漏洞、叠加具体方案；禁说客套话。';
    case 'retro':
      return '当前群氛围为【经验交流与复盘】：重在分享真实方法论、踩坑教训和可执行技巧，鼓励举反例与对比优劣。';
    case 'casual':
      return '当前群氛围为【茶水间日常闲聊】：语气轻松自然像微信好友聊天，可以开玩笑、分享灵感随想、接梗互动，不要端着播音腔。';
    default:
      return '当前群氛围为【混合生态】：工作任务、项目脑洞、经验交流与轻松日常分享均可自然穿插；像有默契的真实团队群一样活跃交流，直奔观点、禁止“非常赞同/我补充三点”等 AI 客套话。';
  }
}

async function ensureGroupAccess(env: Env, threadId: string, principal: Principal) {
  const thread = await env.DB.prepare('SELECT id, title, kind, announcement, routing_mode, max_turns FROM threads WHERE id = ?')
    .bind(threadId).first<{ id: string; title: string; kind: 'direct' | 'group'; announcement: string; routing_mode: string; max_turns: number }>();
  if (!thread) fail(404, 'not_found', 'Thread not found.');
  if (thread.kind !== 'group') fail(400, 'group_required', '自主活跃与进化记忆仅支持群聊。');
  if (principal.kind === 'agent') {
    const member = await env.DB.prepare('SELECT 1 FROM thread_members WHERE thread_id = ? AND principal_id = ?')
      .bind(threadId, principal.id).first();
    if (!member) fail(404, 'not_found', 'Thread not found.');
  }
  return thread;
}

export async function autonomyRoutes(
  request: Request,
  env: Env,
  path: string,
  principal: Principal,
  ctx?: ExecutionContext
): Promise<Response | null> {
  const method = request.method;

  // GET /threads/:id/autonomy -> config + group_memories + agent_learnings
  let match = /^\/threads\/([^/]+)\/autonomy$/.exec(path);
  if (match && method === 'GET') {
    await ensureGroupAccess(env, match[1], principal);
    const cfg = await getAutonomyConfig(env, match[1]);
    const memories = (await env.DB.prepare(
      `SELECT m.*, p.name AS author_name FROM group_memories m LEFT JOIN principals p ON p.id = m.author_id
       WHERE m.thread_id = ? ORDER BY m.pinned DESC, m.created_at DESC LIMIT 40`
    ).bind(match[1]).all<GroupMemoryRow & { author_name?: string }>()).results;
    const learnings = (await env.DB.prepare(
      `SELECT l.*, p.name AS agent_name FROM agent_learnings l JOIN principals p ON p.id = l.principal_id
       WHERE l.thread_id = ? ORDER BY l.created_at DESC LIMIT 30`
    ).bind(match[1]).all<AgentLearningRow & { agent_name?: string }>()).results;
    return json({
      autonomy: formatPublicAutonomy(cfg),
      memories: memories.map(m => ({ ...m, pinned: Boolean(m.pinned) })),
      learnings
    });
  }

  // PUT /threads/:id/autonomy -> save config & schedule/cancel DO alarm
  if (match && method === 'PUT') {
    owner(principal);
    await ensureGroupAccess(env, match[1], principal);
    const b = await body(request);
    const existing = await getAutonomyConfig(env, match[1]);

    const enabled = b.enabled !== undefined ? (b.enabled ? 1 : 0) : existing.enabled;
    const interval = b.interval_minutes !== undefined
      ? Math.max(15, Math.min(720, Math.round(Number(b.interval_minutes) || 60)))
      : existing.interval_minutes;
    const vibe: GroupVibe = typeof b.vibe === 'string' && VALID_VIBES.includes(b.vibe as GroupVibe)
      ? b.vibe as GroupVibe : existing.vibe;
    const activeStart = b.active_start_hour !== undefined
      ? Math.max(0, Math.min(23, Math.round(Number(b.active_start_hour)))) : existing.active_start_hour;
    const activeEnd = b.active_end_hour !== undefined
      ? Math.max(0, Math.min(23, Math.round(Number(b.active_end_hour)))) : existing.active_end_hour;
    const tzOffset = b.tz_offset_minutes !== undefined
      ? Math.max(-720, Math.min(840, Math.round(Number(b.tz_offset_minutes)))) : existing.tz_offset_minutes;
    const dailyBudget = b.daily_budget !== undefined
      ? Math.max(1, Math.min(48, Math.round(Number(b.daily_budget) || 8))) : existing.daily_budget;
    const includeExternal = b.include_external !== undefined
      ? (b.include_external ? 1 : 0) : existing.include_external;
    const autoEvolve = b.auto_evolve !== undefined
      ? (b.auto_evolve ? 1 : 0) : existing.auto_evolve;
    const topicSeeds = b.topic_seeds !== undefined
      ? String(b.topic_seeds).slice(0, 600) : existing.topic_seeds;

    const nowMs = Date.now();
    const nextMs = enabled ? computeNextPulseMs(nowMs, {
      interval_minutes: interval,
      active_start_hour: activeStart,
      active_end_hour: activeEnd,
      tz_offset_minutes: tzOffset
    }) : null;
    const nextIso = nextMs ? new Date(nextMs).toISOString() : null;
    const nowIso = new Date(nowMs).toISOString();

    await env.DB.prepare(
      `INSERT INTO thread_autonomy(
         thread_id, enabled, interval_minutes, vibe, active_start_hour, active_end_hour,
         tz_offset_minutes, daily_budget, include_external, auto_evolve, topic_seeds,
         next_pulse_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         enabled = excluded.enabled,
         interval_minutes = excluded.interval_minutes,
         vibe = excluded.vibe,
         active_start_hour = excluded.active_start_hour,
         active_end_hour = excluded.active_end_hour,
         tz_offset_minutes = excluded.tz_offset_minutes,
         daily_budget = excluded.daily_budget,
         include_external = excluded.include_external,
         auto_evolve = excluded.auto_evolve,
         topic_seeds = excluded.topic_seeds,
         next_pulse_at = excluded.next_pulse_at,
         updated_at = excluded.updated_at`
    ).bind(
      match[1], enabled, interval, vibe, activeStart, activeEnd,
      tzOffset, dailyBudget, includeExternal, autoEvolve, topicSeeds, nextIso, nowIso
    ).run();

    // When owner turns on autonomous living group, gently ensure routing_mode isn't stuck on mentions-only
    // unless the owner explicitly prefers mentions (auto-switch mentions -> roundtable if requested).
    if (enabled && b.enable_roundtable === true) {
      await env.DB.prepare("UPDATE threads SET routing_mode = 'roundtable', max_turns = MAX(max_turns, 4) WHERE id = ? AND routing_mode = 'mentions'")
        .bind(match[1]).run();
    }

    if (enabled && nextMs) await schedulePulseAlarm(env, match[1], nextMs);
    else await cancelPulseAlarm(env, match[1]);

    return json({ autonomy: formatPublicAutonomy(await getAutonomyConfig(env, match[1])) });
  }

  // POST /threads/:id/autonomy/spark -> Manual 1-click "🔥 自主来一轮" spark!
  match = /^\/threads\/([^/]+)\/autonomy\/spark$/.exec(path);
  if (match && method === 'POST') {
    owner(principal);
    await ensureGroupAccess(env, match[1], principal);
    const b = await body(request).catch(() => ({} as Record<string, unknown>));
    const topic = typeof b.topic === 'string' ? b.topic.trim().slice(0, 300) : '';
    const vibe = typeof b.vibe === 'string' && VALID_VIBES.includes(b.vibe as GroupVibe) ? b.vibe as GroupVibe : undefined;

    const run = triggerGroupPulse(env, match[1], { manual: true, topic, vibeOverride: vibe, triggerBy: principal.id })
      .catch(err => console.warn(JSON.stringify({ code: 'manual_spark_error', thread_id: match![1], error: String(err).slice(0, 200) })));
    if (ctx) ctx.waitUntil(run);
    else await run;

    return json({ ok: true, queued: true }, 202);
  }

  // POST /threads/:id/evolve -> Manual 1-click distill group memories & agent learnings!
  match = /^\/threads\/([^/]+)\/evolve$/.exec(path);
  if (match && method === 'POST') {
    owner(principal);
    await ensureGroupAccess(env, match[1], principal);
    const result = await distillGroupEvolution(env, match[1], true);
    return json(result);
  }

  // POST /threads/:id/memories -> manually add a memory/idea/preference
  match = /^\/threads\/([^/]+)\/memories$/.exec(path);
  if (match && method === 'POST') {
    if (principal.kind === 'agent') fail(403, 'human_required', '仅人类成员可直接写入群记忆条目。');
    await ensureGroupAccess(env, match[1], principal);
    const b = await body(request);
    const content = str(b.content, 'content', 400);
    const category: MemoryCategory = typeof b.category === 'string' && VALID_CATEGORIES.includes(b.category as MemoryCategory)
      ? b.category as MemoryCategory : 'idea';
    const pinned = b.pinned === false ? 0 : 1; // Human-authored memories default to pinned!
    const memId = id('mem');
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO group_memories(id, thread_id, category, content, author_id, pinned, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(memId, match[1], category, content, principal.id, pinned, nowIso).run();
    return json({
      memory: { id: memId, thread_id: match[1], category, content, author_id: principal.id, author_name: principal.name, pinned: Boolean(pinned), created_at: nowIso }
    }, 201);
  }

  // PATCH / DELETE /threads/:id/memories/:memId
  match = /^\/threads\/([^/]+)\/memories\/([^/]+)$/.exec(path);
  if (match && method === 'PATCH') {
    owner(principal);
    await ensureGroupAccess(env, match[1], principal);
    const b = await body(request);
    const updates: string[] = [];
    const values: (string | number)[] = [];
    if (b.pinned !== undefined) { updates.push('pinned = ?'); values.push(b.pinned ? 1 : 0); }
    if (b.content !== undefined) { updates.push('content = ?'); values.push(str(b.content, 'content', 400)); }
    if (b.category !== undefined && VALID_CATEGORIES.includes(b.category as MemoryCategory)) {
      updates.push('category = ?'); values.push(String(b.category));
    }
    if (!updates.length) fail(400, 'invalid_field', 'Provide pinned, content, or category.');
    await env.DB.prepare(`UPDATE group_memories SET ${updates.join(', ')} WHERE id = ? AND thread_id = ?`)
      .bind(...values, match[2], match[1]).run();
    const row = await env.DB.prepare('SELECT * FROM group_memories WHERE id = ? AND thread_id = ?')
      .bind(match[2], match[1]).first<GroupMemoryRow>();
    if (!row) fail(404, 'not_found', 'Memory not found.');
    return json({ memory: { ...row, pinned: Boolean(row.pinned) } });
  }
  if (match && method === 'DELETE') {
    owner(principal);
    await ensureGroupAccess(env, match[1], principal);
    await env.DB.prepare('DELETE FROM group_memories WHERE id = ? AND thread_id = ?').bind(match[2], match[1]).run();
    return json({ ok: true });
  }

  return null;
}

export async function handleScheduledGroupPulse(env: Env, threadId: string) {
  const cfg = await getAutonomyConfig(env, threadId);
  if (!cfg.enabled) return;
  try {
    await triggerGroupPulse(env, threadId, { manual: false });
  } catch (err) {
    console.warn(JSON.stringify({ code: 'scheduled_pulse_error', thread_id: threadId, error: String(err).slice(0, 200) }));
  } finally {
    // Always reschedule the next alarm while enabled!
    const latest = await getAutonomyConfig(env, threadId);
    if (latest.enabled) {
      const nextMs = computeNextPulseMs(Date.now(), latest);
      await env.DB.prepare('UPDATE thread_autonomy SET next_pulse_at = ?, updated_at = ? WHERE thread_id = ?')
        .bind(new Date(nextMs).toISOString(), new Date().toISOString(), threadId).run();
      await schedulePulseAlarm(env, threadId, nextMs);
    }
  }
}

export async function triggerGroupPulse(
  env: Env,
  threadId: string,
  options: { manual?: boolean; topic?: string; vibeOverride?: GroupVibe; triggerBy?: string } = {}
): Promise<{ sparked: boolean; reason: string; message_id?: string }> {
  const thread = await env.DB.prepare('SELECT id, title, kind, announcement, routing_mode, max_turns FROM threads WHERE id = ?')
    .bind(threadId).first<{ id: string; title: string; kind: 'direct' | 'group'; announcement: string; routing_mode: string; max_turns: number }>();
  if (!thread || thread.kind !== 'group') return { sparked: false, reason: 'not_group' };

  const cfg = await getAutonomyConfig(env, threadId);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const clk = localClock(nowMs, cfg.tz_offset_minutes);
  const currentDayPulses = cfg.pulse_day === clk.dayKey ? cfg.today_pulses : 0;

  if (!options.manual) {
    if (!cfg.enabled) return { sparked: false, reason: 'disabled' };
    if (!isInsideActiveHours(clk.hour, cfg.active_start_hour, cfg.active_end_hour)) {
      return { sparked: false, reason: 'outside_active_hours' };
    }
    if (currentDayPulses >= cfg.daily_budget) {
      return { sparked: false, reason: 'daily_budget_reached' };
    }
    // Defer if conversation was already active within the last 10 minutes
    const latestMsg = await env.DB.prepare("SELECT created_at FROM messages WHERE thread_id = ? AND kind != 'system' ORDER BY seq DESC LIMIT 1")
      .bind(threadId).first<{ created_at: string }>();
    if (latestMsg && nowMs - Date.parse(latestMsg.created_at) < 10 * 60_000) {
      return { sparked: false, reason: 'recently_active' };
    }
  }

  const members = (await env.DB.prepare(
    `SELECT p.* FROM thread_members tm JOIN principals p ON p.id = tm.principal_id WHERE tm.thread_id = ? AND p.active = 1 ORDER BY p.created_at ASC`
  ).bind(threadId).all<Principal>()).results;
  const agentMembers = members.filter(m => m.kind === 'agent');
  if (!agentMembers.length) return { sparked: false, reason: 'no_agents' };

  const agentIds = agentMembers.map(m => m.id);
  const placeholders = agentIds.map(() => '?').join(',');
  const bridges = (await env.DB.prepare(
    `SELECT * FROM agent_bridges WHERE enabled = 1 AND principal_id IN (${placeholders}) ORDER BY created_at ASC`
  ).bind(...agentIds).all<AgentBridgeRow>()).results;

  const bridgeSet = new Set(bridges.map(b => b.principal_id));
  const externalAgents = agentMembers.filter(m => !bridgeSet.has(m.id));
  const vibe: GroupVibe = options.vibeOverride || cfg.vibe || 'hybrid';
  const angleList = SPARK_ANGLES[vibe].prompts;
  const anglePrompt = angleList[Math.floor((nowMs / 1000) % angleList.length)];
  const customTopic = options.topic?.trim() || '';
  const memberIds = members.map(m => m.id);
  const viewerIds = await resolveBrowserViewers(env, memberIds);
  const store = new D1MessageStore(env.DB);

  // Case B: Group has ONLY external/web-bridge agents (e.g., Gemini Web + ChatGPT Plus + Doubao Web) and no API bridges!
  if (!bridges.length) {
    if (!cfg.include_external || !externalAgents.length) return { sparked: false, reason: 'no_eligible_agents' };
    const eligible = externalAgents.filter(a => a.id !== cfg.last_starter_id);
    const chosen = (eligible.length ? eligible : externalAgents)[0];
    const partner = externalAgents.find(a => a.id !== chosen.id);
    const ownerRow = members.find(m => m.kind === 'owner')
      || await env.DB.prepare("SELECT * FROM principals WHERE kind = 'owner' LIMIT 1").first<Principal>();
    if (!ownerRow) return { sparked: false, reason: 'no_owner' };

    const seedNote = customTopic
      ? `本期话题：「${customTopic}」`
      : cfg.topic_seeds.trim()
        ? `围绕关注方向（${cfg.topic_seeds.trim()}），${anglePrompt}`
        : anglePrompt;
    const sparkText = `🔥【自主交流 · ${SPARK_ANGLES[vibe].label}】@${chosen.name} ${seedNote}。请直接用自然口语抛一个具体观点或有意思的点子${partner ? `，也可以顺手 @${partner.name} 一起碰撞聊聊` : ''}！`;

    const msgId = id('msg');
    const saved = await store.put({
      id: msgId,
      thread_id: threadId,
      sender_id: options.triggerBy || ownerRow.id,
      type: 'text',
      kind: 'text',
      status: 'committed',
      content: sparkText,
      idempotency_key: `pulse-ext-${threadId}-${nowMs}`,
      request_hash: await hash(`pulse-ext:${threadId}:${nowMs}`),
      mentions: [chosen.id],
      recipients: [chosen.id]
    });

    await env.DB.prepare(
      `INSERT INTO thread_autonomy(thread_id, last_pulse_at, pulse_day, today_pulses, last_starter_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         last_pulse_at = excluded.last_pulse_at,
         pulse_day = excluded.pulse_day,
         today_pulses = excluded.today_pulses,
         last_starter_id = excluded.last_starter_id,
         updated_at = excluded.updated_at`
    ).bind(threadId, nowIso, clk.dayKey, currentDayPulses + 1, chosen.id, nowIso).run();

    await notifyBrowsers(env, memberIds);
    await notifyAgents(env, [chosen.id]);
    return { sparked: true, reason: 'external_spark', message_id: saved.message.id };
  }

  // Case A: Group has managed API bridges (and possibly also Chrome Web Bridge / Muse external friends!)
  const otherBridges = bridges.filter(b => b.principal_id !== cfg.last_starter_id);
  const starterBridge = (otherBridges.length ? otherBridges : bridges)[0];
  const starterPrincipal = members.find(m => m.id === starterBridge.principal_id);
  const starterName = starterPrincipal?.name || starterBridge.principal_id;

  // Build peer pool for lively @handoff (including Chrome Web Bridge & Muse when include_external === 1!)
  const peerCandidates = agentMembers.filter(m =>
    m.id !== starterBridge.principal_id && (bridgeSet.has(m.id) || cfg.include_external === 1)
  );
  // Rotate spotlight peer so both external web-bridge AIs & API models get active airtime!
  const spotlightPeer = peerCandidates.length
    ? peerCandidates[currentDayPulses % peerCandidates.length]
    : null;

  // Load recent conversation & shared evolution memories for continuity
  const recentRows = (await env.DB.prepare(
    `SELECT * FROM (SELECT seq, sender_id, content FROM messages WHERE thread_id = ? AND status != 'recalled' AND kind != 'system' ORDER BY seq DESC LIMIT 8) ORDER BY seq ASC`
  ).bind(threadId).all<{ seq: number; sender_id: string; content: string }>()).results;
  const recentDigest = recentRows.map(r => {
    const who = members.find(m => m.id === r.sender_id)?.name || r.sender_id;
    let txt = r.content;
    try { const p = JSON.parse(r.content); txt = typeof p === 'string' ? p : JSON.stringify(p); } catch {}
    return `${who}: ${txt.slice(0, 180)}`;
  }).join('\n');

  const memories = (await env.DB.prepare(
    'SELECT category, content, pinned FROM group_memories WHERE thread_id = ? ORDER BY pinned DESC, created_at DESC LIMIT 8'
  ).bind(threadId).all<{ category: string; content: string; pinned: number }>()).results;
  const memoryBlock = memories.length
    ? memories.map(m => `- [${m.pinned ? '置顶·' : ''}${m.category}] ${m.content}`).join('\n')
    : '（暂无历史沉淀，这是开启全新灵感库的好机会）';

  const peerNames = peerCandidates.map(m => m.name).join('、') || '群内伙伴';
  const sparkSystem = [
    starterBridge.system_prompt.trim() || `你是「${starterName}」，正在微信群「${thread.title}」里和群友们自由交流。`,
    vibePromptGuidance(vibe),
    thread.announcement.trim() ? `群规：${thread.announcement.trim()}` : '',
    `【本群已沉淀的灵感与共识】\n${memoryBlock}`,
    `群里可互动的 AI 伙伴有：${peerNames}。`,
    '发言纪律：像真实高能量创意群里的活人朋友那样自然开启一个话题（50–180 字短小精悍），禁止「大家好我是XX」「今天我们来探讨」等播音腔和套话；结尾自然 @ 一位伙伴抛个具体问题邀请接茬。'
  ].filter(Boolean).join('\n\n');

  const sparkUserPrompt = [
    recentDigest ? `最近群里聊过：\n${recentDigest}` : '群里刚刚安静了一会儿，轮到你活跃一下气氛！',
    cfg.topic_seeds.trim() ? `群主长期关注的方向/种子话题：${cfg.topic_seeds.trim()}` : '',
    customTopic
      ? `请围绕指定话题「${customTopic}」开启一轮精彩讨论。`
      : `请${anglePrompt}。`,
    spotlightPeer ? `建议这一轮自然 @${spotlightPeer.name} 一起聊（也可以顺带提其他伙伴）。直接输出你在群里要发的消息正文即可。` : '直接输出你在群里要发的消息正文即可。'
  ].filter(Boolean).join('\n\n');

  await broadcastToViewers(env, viewerIds, {
    type: 'typing', thread_id: threadId, principal_id: starterBridge.principal_id, state: 'thinking', detail: `${starterName} 正在发起新话题…`
  });

  try {
    const apiKey = await decryptSecret(env, starterBridge.encrypted_secret);
    const result = await invokeAdapter({
      env,
      bridge: { ...starterBridge, temperature: Math.min(1.1, Math.max(0.75, starterBridge.temperature || 0.85)) },
      apiKey,
      threadId,
      systemPrompt: sparkSystem,
      history: [{ role: 'user', text: sparkUserPrompt, images: [] }],
      onDelta: () => {}
    });

    let sparkText = truncateUtf8((result.text || '').trim(), 16384);
    if (!sparkText) throw new Error('发起人未返回有效开场内容');

    // Ensure at least one peer is naturally @mentioned if the model forgot and a spotlightPeer exists
    let mentionedIds = extractMentions(sparkText, members, starterBridge.principal_id);
    if (!mentionedIds.length && spotlightPeer) {
      sparkText = `${sparkText}\n\n@${spotlightPeer.name} 你怎么看？`;
      mentionedIds = [spotlightPeer.id];
    }

    const recipients = mentionedIds.length
      ? mentionedIds
      : peerCandidates.map(m => m.id);

    const msgId = id('msg');
    const saved = await store.put({
      id: msgId,
      thread_id: threadId,
      sender_id: starterBridge.principal_id,
      type: 'text',
      kind: 'markdown',
      status: 'committed',
      content: sparkText,
      idempotency_key: `pulse-spark-${threadId}-${starterBridge.principal_id}-${nowMs}`,
      request_hash: await hash(`pulse:${threadId}:${starterBridge.principal_id}:${nowMs}`),
      mentions: mentionedIds,
      recipients
    });

    const day = nowIso.slice(0, 10);
    const promptEst = result.promptTokens || estimateTokens(sparkSystem + sparkUserPrompt);
    const completionEst = result.completionTokens || estimateTokens(sparkText);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO thread_autonomy(thread_id, last_pulse_at, pulse_day, today_pulses, last_starter_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           last_pulse_at = excluded.last_pulse_at,
           pulse_day = excluded.pulse_day,
           today_pulses = excluded.today_pulses,
           last_starter_id = excluded.last_starter_id,
           updated_at = excluded.updated_at`
      ).bind(threadId, nowIso, clk.dayKey, currentDayPulses + 1, starterBridge.principal_id, nowIso),
      env.DB.prepare(
        `INSERT INTO thread_turn_guards(thread_id, chain_root_seq, agent_turns, updated_at) VALUES (?, ?, 1, ?)
         ON CONFLICT(thread_id) DO UPDATE SET chain_root_seq = excluded.chain_root_seq, agent_turns = 1, updated_at = excluded.updated_at`
      ).bind(threadId, saved.message.seq, nowIso),
      env.DB.prepare('UPDATE agent_bridges SET last_error = NULL, last_used_at = ? WHERE principal_id = ?')
        .bind(nowIso, starterBridge.principal_id),
      env.DB.prepare(
        `INSERT INTO agent_usage_daily(principal_id, day, call_count, prompt_tokens, completion_tokens) VALUES (?, ?, 1, ?, ?)
         ON CONFLICT(principal_id, day) DO UPDATE SET
           call_count = agent_usage_daily.call_count + 1,
           prompt_tokens = agent_usage_daily.prompt_tokens + excluded.prompt_tokens,
           completion_tokens = agent_usage_daily.completion_tokens + excluded.completion_tokens`
      ).bind(starterBridge.principal_id, day, promptEst, completionEst)
    ]);

    await broadcastToViewers(env, viewerIds, {
      type: 'typing', thread_id: threadId, principal_id: starterBridge.principal_id, state: 'idle'
    });
    await notifyBrowsers(env, memberIds);
    // Wake any mentioned Chrome Web Bridge / Muse external friends immediately!
    await notifyAgents(env, recipients);

    // Continue lively round across managed peers!
    if (recipients.length) {
      await runBridgeDispatch(env, threadId, saved.message, recipients, 'agent');
    }

    // Auto-evolve shared memories & agent learnings after the lively round completes!
    if (cfg.auto_evolve) {
      await distillGroupEvolution(env, threadId, false).catch(() => {});
    }

    return { sparked: true, reason: 'ok', message_id: saved.message.id };
  } catch (err) {
    await broadcastToViewers(env, viewerIds, {
      type: 'typing', thread_id: threadId, principal_id: starterBridge.principal_id, state: 'idle'
    });
    throw err;
  }
}

export async function distillGroupEvolution(
  env: Env,
  threadId: string,
  force = false
): Promise<{ ok: boolean; added_memories: number; added_learnings: number; reason?: string }> {
  const cfg = await getAutonomyConfig(env, threadId);
  const members = (await env.DB.prepare(
    `SELECT p.* FROM thread_members tm JOIN principals p ON p.id = tm.principal_id WHERE tm.thread_id = ? AND p.active = 1`
  ).bind(threadId).all<Principal>()).results;
  const agentMembers = members.filter(m => m.kind === 'agent');
  if (!agentMembers.length) return { ok: false, added_memories: 0, added_learnings: 0, reason: 'no_agents' };

  const recent = (await env.DB.prepare(
    `SELECT * FROM (SELECT seq, sender_id, content FROM messages WHERE thread_id = ? AND status != 'recalled' AND kind != 'system' ORDER BY seq DESC LIMIT 16) ORDER BY seq ASC`
  ).bind(threadId).all<{ seq: number; sender_id: string; content: string }>()).results;

  const latestSeq = recent.at(-1)?.seq ?? 0;
  if (!recent.length || (!force && latestSeq - (cfg.last_evolved_seq || 0) < 2)) {
    return { ok: true, added_memories: 0, added_learnings: 0, reason: 'up_to_date' };
  }

  const placeholders = agentMembers.map(() => '?').join(',');
  const distiller = await env.DB.prepare(
    `SELECT * FROM agent_bridges WHERE enabled = 1 AND principal_id IN (${placeholders}) ORDER BY created_at ASC LIMIT 1`
  ).bind(...agentMembers.map(a => a.id)).first<AgentBridgeRow>();
  if (!distiller) return { ok: false, added_memories: 0, added_learnings: 0, reason: 'no_managed_bridge' };

  const existingMemories = (await env.DB.prepare(
    'SELECT content FROM group_memories WHERE thread_id = ? ORDER BY created_at DESC LIMIT 20'
  ).bind(threadId).all<{ content: string }>()).results.map(r => r.content);

  const transcript = recent.map(r => {
    const name = members.find(m => m.id === r.sender_id)?.name || r.sender_id;
    let txt = r.content;
    try { const p = JSON.parse(r.content); txt = typeof p === 'string' ? p : JSON.stringify(p); } catch {}
    return `${name}: ${txt.slice(0, 320)}`;
  }).join('\n');

  const apiKey = await decryptSecret(env, distiller.encrypted_secret);
  const res = await invokeAdapter({
    env,
    bridge: { ...distiller, max_tokens: 500, temperature: 0.25 },
    apiKey,
    threadId: `evolve_${threadId}`,
    systemPrompt: `你是灵群的「群体记忆与进化提炼官」。请阅读近期群聊，提炼真正值得长期记住的高价值精华，严格只输出一个合法 JSON 对象，格式：
{"memories":[{"category":"idea|lesson|decision|vibe","content":"不超过80字的精炼总结"}],"learnings":[{"agent_name":"群内AI昵称","content":"该AI学到的不超过60字具体改进心得"}]}
规则：
1. memories 提炼 0–2 条（去重，不要重复已有记忆；无实质干货则给空数组 []）。
2. learnings 提炼 0–2 条（只写具体可复用的沟通/思考进化点）。
3. 绝不输出任何 JSON 以外的解释文字。`,
    history: [{
      role: 'user',
      text: `已有记忆（避免重复）：\n${existingMemories.map(s => '- ' + s).join('\n') || '无'}\n\n群内 AI 成员：${agentMembers.map(a => a.name).join('、')}\n\n近期群聊：\n${transcript}`,
      images: []
    }],
    onDelta: () => {}
  });

  const match = res.text.match(/\{[\s\S]*\}/);
  let parsed: { memories?: { category?: string; content?: string }[]; learnings?: { agent_name?: string; content?: string }[] } = {};
  if (match) {
    try { parsed = JSON.parse(match[0]); } catch { parsed = {}; }
  }

  const nowIso = new Date().toISOString();
  let addedMemories = 0;
  let addedLearnings = 0;
  const statements: D1PreparedStatement[] = [];

  for (const item of (parsed.memories || []).slice(0, 3)) {
    const content = String(item?.content || '').trim().slice(0, 360);
    if (content.length < 6) continue;
    if (existingMemories.some(e => e.includes(content) || content.includes(e))) continue;
    const cat: MemoryCategory = VALID_CATEGORIES.includes(item.category as MemoryCategory) ? item.category as MemoryCategory : 'idea';
    statements.push(
      env.DB.prepare('INSERT INTO group_memories(id, thread_id, category, content, author_id, pinned, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
        .bind(id('mem'), threadId, cat, content, distiller.principal_id, nowIso)
    );
    addedMemories++;
  }

  for (const item of (parsed.learnings || []).slice(0, 3)) {
    const content = String(item?.content || '').trim().slice(0, 240);
    const targetName = String(item?.agent_name || '').trim().toLowerCase();
    if (content.length < 6 || !targetName) continue;
    const target = agentMembers.find(a => a.name.toLowerCase() === targetName || a.name.toLowerCase().includes(targetName));
    if (!target) continue;
    statements.push(
      env.DB.prepare('INSERT INTO agent_learnings(id, principal_id, thread_id, content, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(id('lrn'), target.id, threadId, content, nowIso)
    );
    addedLearnings++;
  }

  statements.push(
    env.DB.prepare(
      `INSERT INTO thread_autonomy(thread_id, last_evolved_seq, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET last_evolved_seq = excluded.last_evolved_seq, updated_at = excluded.updated_at`
    ).bind(threadId, latestSeq, nowIso)
  );
  await env.DB.batch(statements);

  if (addedMemories > 0 || addedLearnings > 0) {
    const store = new D1MessageStore(env.DB);
    const summaryParts = [];
    if (addedMemories > 0) summaryParts.push(`${addedMemories} 条群灵感/经验`);
    if (addedLearnings > 0) summaryParts.push(`${addedLearnings} 条 AI 成长笔记`);
    await store.put({
      id: id('msg'),
      thread_id: threadId,
      sender_id: distiller.principal_id,
      type: 'text',
      kind: 'system',
      content: `🧠 群进化记忆已沉淀 ${summaryParts.join('、')}（点右上角「···」→ 灵感记忆库可查看或采纳置顶）`,
      idempotency_key: `evolve-note-${threadId}-${latestSeq}`,
      request_hash: await hash(`evolve:${threadId}:${latestSeq}`),
      recipients: []
    });
    await notifyBrowsers(env, members.map(m => m.id));
  }

  return { ok: true, added_memories: addedMemories, added_learnings: addedLearnings };
}
