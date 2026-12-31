// LingQun Web Bridge · Manifest V3 Background Service Worker
// Connects your browser's logged-in Gemini / ChatGPT Plus / Doubao / DeepSeek tabs
// directly to your Cloudflare or self-hosted LingQun workspace — zero Muse, zero API cost.

import {
  PLATFORMS,
  PLATFORM_ORDER,
  buildEffectiveSpec,
  pageInspect,
  pageSubmitPrompt,
  pagePollResponse
} from './adapters.js';

const STORAGE_KEY = 'lingqun_web_bridge_state_v1';
const ALARM_NAME = 'lingqun-bridge-keepalive';
const MAX_LOGS = 40;
const REPLY_POLL_MS = 850;
const REPLY_TIMEOUT_MS = 150000;
const STABLE_TICKS_REQUIRED = 3; // ~2.5s unchanged text after generation finishes
const STALE_GENERATING_TICKS = 7; // ~6s unchanged new reply overrides false-positive stop button
const MAX_REPLY_UTF8_BYTES = 15800;

/** @type {Map<string, { ws: WebSocket | null, pingTimer: number | null, reconnectTimer: number | null, state: string, lastError: string, busy: boolean, draining: boolean }>} */
const runtime = new Map();

function getSlotRuntime(platformId) {
  let rt = runtime.get(platformId);
  if (!rt) {
    rt = { ws: null, pingTimer: null, reconnectTimer: null, state: 'idle', lastError: '', busy: false, draining: false };
    runtime.set(platformId, rt);
  }
  return rt;
}

const DEFAULT_STATE = () => ({
  settings: {
    groupMentionOnly: true,
    activateTabOnMessage: false
  },
  slots: {},
  logs: []
});

async function loadState() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const raw = data[STORAGE_KEY];
  if (!raw || typeof raw !== 'object') return DEFAULT_STATE();
  return {
    settings: {
      groupMentionOnly: raw.settings?.groupMentionOnly !== false,
      activateTabOnMessage: raw.settings?.activateTabOnMessage === true
    },
    slots: raw.slots && typeof raw.slots === 'object' ? raw.slots : {},
    logs: Array.isArray(raw.logs) ? raw.logs.slice(0, MAX_LOGS) : []
  };
}

async function saveState(state) {
  state.logs = (state.logs || []).slice(0, MAX_LOGS);
  await chrome.storage.local.set({ [STORAGE_KEY]: state });
}

async function addLog(platformId, level, text) {
  const state = await loadState();
  state.logs.unshift({
    at: new Date().toISOString(),
    platformId,
    level,
    text: String(text).slice(0, 260)
  });
  await saveState(state);
  notifyPopup();
}

function notifyPopup() {
  chrome.runtime.sendMessage({ type: 'STATE_CHANGED' }).catch(() => {});
}

function randomHex(bytesLen) {
  const arr = new Uint8Array(bytesLen);
  crypto.getRandomValues(arr);
  return [...arr].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function truncateUtf8(str, maxBytes) {
  const enc = new TextEncoder();
  if (enc.encode(str).length <= maxBytes) return str;
  const suffix = '\n\n…（回复超长，已按 16KB 上限自动截断）';
  const target = maxBytes - enc.encode(suffix).length;
  let lo = 0, hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (enc.encode(str.slice(0, mid)).length <= target) lo = mid;
    else hi = mid - 1;
  }
  let cut = str.slice(0, lo);
  // Avoid splitting surrogate pair
  if (cut.length && cut.charCodeAt(cut.length - 1) >= 0xd800 && cut.charCodeAt(cut.length - 1) <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return cut + suffix;
}

export function parseInviteLink(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) throw new Error('请粘贴灵群一次性邀请链接（包含 #agent-invite=）。');
  // Allow user to paste a full prompt block containing the invite link!
  const match = trimmed.match(/https?:\/\/[^\s'"`<>]+#agent-invite=[A-Za-z0-9_%-]+/);
  const urlStr = match ? match[0] : trimmed;
  let url;
  try { url = new URL(urlStr); } catch { throw new Error('邀请链接格式不正确，请复制完整链接。'); }
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('仅支持 HTTPS 实例地址（本地开发允许 localhost / 127.0.0.1）。');
  }
  const params = new URLSearchParams(url.hash.slice(1));
  const code = params.get('agent-invite');
  if (!code || code.length > 256) throw new Error('未在链接中找到 #agent-invite= 配对码。');
  const base = url.origin + url.pathname.replace(/\/+$/, '');
  return { base, code };
}

async function apiRequest(base, path, { method = 'GET', token, body, idempotencyKey } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error?.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data?.error?.code || '';
    throw err;
  }
  return data;
}

async function pairPlatform(platformId, rawInvite) {
  if (!PLATFORMS[platformId]) throw new Error('未知平台');
  const { base, code } = parseInviteLink(rawInvite);
  const deviceToken = 'agt_' + randomHex(32);
  const tokenHash = await sha256Hex(deviceToken);

  const res = await apiRequest(base, '/pairings/request', {
    method: 'POST',
    body: { code, token_hash: tokenHash }
  });

  if (res.pairing?.status === 'pending') {
    const state = await loadState();
    state.slots[platformId] = {
      platformId,
      base,
      pendingPairingId: res.pairing.id,
      verificationCode: res.pairing.verification_code,
      pendingToken: deviceToken,
      principalId: res.principal?.id || '',
      principalName: res.principal?.name || PLATFORMS[platformId].label,
      enabled: false,
      status: 'pending_approval',
      overrides: state.slots[platformId]?.overrides || {}
    };
    await saveState(state);
    await addLog(platformId, 'info', `等待群主审批配对码：${res.pairing.verification_code}`);
    void pollPendingApproval(platformId);
    return { status: 'pending', verificationCode: res.pairing.verification_code };
  }

  if (res.pairing?.status !== 'approved') {
    throw new Error('邀请已过期、被拒绝或已被其他设备使用，请在灵群重新生成一条。');
  }

  await finalizePairedSlot(platformId, {
    base,
    token: deviceToken,
    tokenId: res.token_id,
    principalId: res.principal.id,
    principalName: res.principal.name,
    ownerId: res.owner_id,
    avatar: res.principal.avatar || null
  });

  return { status: 'approved', principalName: res.principal.name, principalId: res.principal.id };
}

async function pollPendingApproval(platformId) {
  for (let i = 0; i < 120; i++) {
    await new Promise(r => setTimeout(r, 3000));
    const state = await loadState();
    const slot = state.slots[platformId];
    if (!slot || slot.status !== 'pending_approval' || !slot.pendingPairingId) return;
    try {
      const check = await apiRequest(slot.base, `/pairings/${encodeURIComponent(slot.pendingPairingId)}/check`, {
        method: 'POST',
        body: { token: slot.pendingToken }
      });
      if (check.pairing?.status === 'approved') {
        await finalizePairedSlot(platformId, {
          base: slot.base,
          token: slot.pendingToken,
          tokenId: check.token_id,
          principalId: check.principal.id,
          principalName: check.principal.name,
          ownerId: check.owner_id,
          avatar: check.principal.avatar || null
        });
        return;
      }
      if (check.pairing?.status !== 'pending') return;
    } catch {
      return;
    }
  }
}

async function finalizePairedSlot(platformId, info) {
  const state = await loadState();
  const prev = state.slots[platformId] || {};
  state.slots[platformId] = {
    platformId,
    base: info.base,
    token: info.token,
    tokenId: info.tokenId,
    principalId: info.principalId,
    principalName: info.principalName,
    ownerId: info.ownerId,
    avatar: info.avatar,
    enabled: true,
    status: 'paired',
    tabId: prev.tabId || null,
    overrides: prev.overrides || {},
    pairedAt: new Date().toISOString()
  };
  await saveState(state);
  await addLog(platformId, 'ok', `已配对上线：${info.principalName}（${info.principalId}）`);
  // Send a concise one-time welcome notice to owner (idempotent)
  try {
    await apiRequest(info.base, '/messages', {
      method: 'POST',
      token: info.token,
      idempotencyKey: `webbridge-join-${info.tokenId}`,
      body: {
        to: [info.ownerId],
        type: 'text',
        content: `你好！我是通过「灵群网页桥」Chrome/Edge 扩展接入的 ${info.principalName}（0 API 费，直连你本机浏览器已登录的网页版）。现在可以直接私聊或拉我进群 @ 我！`
      }
    });
  } catch { /* non-fatal */ }
  await connectSlot(platformId);
  await updateBadge();
}

async function unpairPlatform(platformId) {
  disconnectSlot(platformId);
  const state = await loadState();
  delete state.slots[platformId];
  await saveState(state);
  await addLog(platformId, 'info', `已解绑 ${PLATFORMS[platformId]?.label || platformId}`);
  await updateBadge();
}

function disconnectSlot(platformId) {
  const rt = getSlotRuntime(platformId);
  if (rt.pingTimer) { clearInterval(rt.pingTimer); rt.pingTimer = null; }
  if (rt.reconnectTimer) { clearTimeout(rt.reconnectTimer); rt.reconnectTimer = null; }
  if (rt.ws) {
    try { rt.ws.close(1000, 'disconnect'); } catch {}
    rt.ws = null;
  }
  rt.state = 'disconnected';
}

async function connectSlot(platformId) {
  const state = await loadState();
  const slot = state.slots[platformId];
  const rt = getSlotRuntime(platformId);
  if (!slot || slot.status !== 'paired' || !slot.enabled) {
    disconnectSlot(platformId);
    rt.state = slot?.enabled === false ? 'paused' : 'idle';
    return;
  }
  if (rt.ws && (rt.ws.readyState === WebSocket.OPEN || rt.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  disconnectSlot(platformId);
  rt.state = 'connecting';
  rt.lastError = '';

  try {
    const ticketRes = await apiRequest(slot.base, '/realtime/ticket', {
      method: 'POST',
      token: slot.token
    });
    const wsUrl = slot.base.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:') + '/api/v1/events';
    const ws = new WebSocket(wsUrl, ['apc-v1', `ticket.${ticketRes.ticket}`]);
    rt.ws = ws;

    ws.onopen = () => {
      rt.state = 'connected';
      rt.lastError = '';
      if (rt.pingTimer) clearInterval(rt.pingTimer);
      rt.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          try { ws.send('ping'); } catch {}
        }
      }, 25000);
      void updateBadge();
      void drainInbox(platformId);
    };

    ws.onmessage = ev => {
      if (ev.data === 'pong') return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'ready' || msg.type === 'mailbox_changed') {
          void drainInbox(platformId);
        }
      } catch {}
    };

    ws.onclose = ev => {
      if (rt.ws === ws) rt.ws = null;
      if (rt.pingTimer) { clearInterval(rt.pingTimer); rt.pingTimer = null; }
      if (ev.code === 4401) {
        rt.state = 'revoked';
        rt.lastError = '访问密钥已在灵群中停用或撤销，请重新配对';
        void addLog(platformId, 'error', rt.lastError);
        void updateBadge();
        return;
      }
      rt.state = 'reconnecting';
      void updateBadge();
      scheduleReconnect(platformId, 6000);
    };

    ws.onerror = () => {
      rt.lastError = '实时通道连接波动，将自动重连并由定时保活兜底';
    };
  } catch (err) {
    if (err.status === 401) {
      rt.state = 'revoked';
      rt.lastError = '认证失效（可能已在灵群停用），请重新生成邀请链接配对';
      await addLog(platformId, 'error', rt.lastError);
    } else if (err.status === 501) {
      // Realtime unavailable on this deployment -> gracefully use alarm polling!
      rt.state = 'polling';
      rt.lastError = '';
      void drainInbox(platformId);
    } else {
      rt.state = 'reconnecting';
      rt.lastError = err.message || '连接失败';
      scheduleReconnect(platformId, 12000);
    }
    await updateBadge();
  }
}

function scheduleReconnect(platformId, delayMs) {
  const rt = getSlotRuntime(platformId);
  if (rt.reconnectTimer) clearTimeout(rt.reconnectTimer);
  rt.reconnectTimer = setTimeout(() => {
    rt.reconnectTimer = null;
    void connectSlot(platformId);
  }, delayMs);
}

async function ensurePlatformTab(platformId, activate = false) {
  const state = await loadState();
  const slot = state.slots[platformId];
  const platform = PLATFORMS[platformId];

  // 1. Prefer previously bound live tab on the same host
  if (slot?.tabId) {
    try {
      const existing = await chrome.tabs.get(slot.tabId);
      if (existing?.id && existing.url && platform.hostPatterns.some(h => existing.url.includes(h))) {
        if (existing.discarded) {
          await chrome.tabs.reload(existing.id);
          await waitForTabComplete(existing.id, 18000);
        }
        if (activate) {
          await chrome.tabs.update(existing.id, { active: true });
          if (existing.windowId) await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
        }
        return await chrome.tabs.get(existing.id);
      }
    } catch {}
  }

  // 2. Find any open tab matching the platform URL
  const tabs = await chrome.tabs.query({ url: platform.urlMatch });
  if (tabs.length) {
    const picked = tabs.find(t => t.active) || tabs.find(t => !t.discarded) || tabs[0];
    if (picked.discarded) {
      await chrome.tabs.reload(picked.id);
      await waitForTabComplete(picked.id, 18000);
    }
    if (slot) {
      slot.tabId = picked.id;
      await saveState(state);
    }
    if (activate) {
      await chrome.tabs.update(picked.id, { active: true });
      if (picked.windowId) await chrome.windows.update(picked.windowId, { focused: true }).catch(() => {});
    }
    return await chrome.tabs.get(picked.id);
  }

  // 3. Open a fresh tab cleanly
  const created = await chrome.tabs.create({ url: platform.url, active: activate });
  await waitForTabComplete(created.id, 18000);
  if (slot) {
    const latest = await loadState();
    if (latest.slots[platformId]) {
      latest.slots[platformId].tabId = created.id;
      await saveState(latest);
    }
  }
  return await chrome.tabs.get(created.id);
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise(resolveWait => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      setTimeout(resolveWait, 900); // Extra settle time for SPA hydration
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.get(tabId).then(t => { if (t?.status === 'complete') finish(); }).catch(finish);
  });
}

async function execOnTab(tabId, func, args) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func,
    args
  });
  return results?.[0]?.result ?? null;
}

async function inspectPlatformTab(platformId, openIfMissing = false) {
  const state = await loadState();
  const slot = state.slots[platformId];
  const spec = buildEffectiveSpec(platformId, slot?.overrides);
  const tabs = await chrome.tabs.query({ url: spec.urlMatch });
  // Prefer an active matching tab in the current window and auto-rebind slot.tabId to it!
  let tab = tabs.find(t => t.active && !t.discarded) || null;
  if (tab && slot && slot.tabId !== tab.id) {
    slot.tabId = tab.id;
    await saveState(state);
  }
  if (!tab && slot?.tabId) {
    tab = await chrome.tabs.get(slot.tabId).catch(() => null);
    if (tab && !spec.hostPatterns.some(h => (tab.url || '').includes(h))) tab = null;
  }
  if (!tab && tabs.length) tab = tabs.find(t => !t.discarded) || tabs[0];
  if (!tab && openIfMissing) tab = await ensurePlatformTab(platformId, false);
  if (!tab) return { tabOpen: false, ready: false, needsHuman: false, reason: 'no_tab', detail: '尚未打开该网页标签页' };
  try {
    const res = await execOnTab(tab.id, pageInspect, [spec]);
    return { tabOpen: true, tabId: tab.id, tabCount: tabs.length, ...(res || { ready: false, detail: '无法读取页面状态' }) };
  } catch (err) {
    return { tabOpen: true, tabId: tab.id, tabCount: tabs.length, ready: false, needsHuman: false, reason: 'script_error', detail: err.message };
  }
}

function shouldRespondToMessage(message, slot, thread, recentItems, principals, settings) {
  if (message.sender_id === slot.principalId) return false;
  if (thread.kind === 'direct') return true;

  const sender = principals.find(p => p.id === message.sender_id);
  const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content || '');
  const escapedName = slot.principalName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mentionedById = Array.isArray(message.mentions) && message.mentions.includes(slot.principalId);
  const mentionedByName = new RegExp(`@${escapedName}(?=$|[\\s，。！？、,:：;])`, 'u').test(text);
  const explicitlyMentioned = mentionedById || mentionedByName;

  // Anti-loop guard when replying to another AI agent in autonomous group chats:
  // allow natural multi-AI banter when explicitly @mentioned, but stop if the last 4 messages are all agents
  // (or this slot already spoke twice in the last 4 messages).
  if (sender?.kind === 'agent') {
    if (!explicitlyMentioned) return false;
    const tail = (recentItems || []).filter(m => m.kind !== 'system').slice(-4);
    const selfCount = tail.filter(m => m.sender_id === slot.principalId).length;
    if (selfCount >= 2) return false;
    return true;
  }

  if (explicitlyMentioned) return true;
  if (settings.groupMentionOnly && thread.routing_mode !== 'roundtable') return false;
  if (thread.routing_mode === 'mentions') return false;
  return true;
}

function formatPromptForWeb(message, slot, thread, recentItems, principals) {
  let raw = typeof message.content === 'string' ? message.content : JSON.stringify(message.content || '');
  const escaped = slot.principalName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  raw = raw.replace(new RegExp(`^\\s*@${escaped}[\\s，,:：]*`, 'u'), '').trim() || raw.trim();

  if (thread.kind === 'direct') return raw;
  const senderName = principals.find(p => p.id === message.sender_id)?.name || '群成员';
  const groupTitle = thread.title || '灵群群聊';
  const peerNames = (thread.members || [])
    .filter(m => m.id !== slot.principalId && m.active !== 0)
    .map(m => m.name)
    .join('、');
  const prevLines = (recentItems || [])
    .filter(m => m.id !== message.id && m.kind !== 'system' && m.status !== 'recalled')
    .slice(-4)
    .map(m => {
      const who = principals.find(p => p.id === m.sender_id)?.name || m.sender_id;
      const bodyTxt = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
      return `${who}: ${bodyTxt.slice(0, 180)}`;
    });
  const ctxBlock = prevLines.length ? `最近群聊上下文：\n${prevLines.join('\n')}\n\n` : '';
  return `[灵群「${groupTitle}」群聊 · 你是「${slot.principalName}」${peerNames ? `，同群伙伴：${peerNames}` : ''}]\n${ctxBlock}${senderName} 对你说：${raw}\n\n（请像微信群里的活人伙伴一样自然简洁回复，禁止客套套话；如需接力点名其他群友可直接写 @对方昵称；若无需补充请只回【不回复】。）`;
}

async function askWebTab(platformId, promptText) {
  const state = await loadState();
  const slot = state.slots[platformId];
  const spec = buildEffectiveSpec(platformId, slot?.overrides);
  const tab = await ensurePlatformTab(platformId, state.settings.activateTabOnMessage);

  // 1. Pre-flight inspect & baseline snapshot
  const before = await execOnTab(tab.id, pageInspect, [spec]);
  if (!before) throw new Error('无法访问网页标签页，请刷新该网页后重试。');
  if (before.needsHuman) {
    return { needsHuman: true, reason: before.reason, detail: before.detail };
  }
  if (!before.ready) {
    throw new Error(before.detail || '网页输入框尚未就绪');
  }

  // Wait briefly if tab is currently mid-generation
  if (before.generating) {
    const waitEnd = Date.now() + 30000;
    while (Date.now() < waitEnd) {
      await new Promise(r => setTimeout(r, 1000));
      const p = await execOnTab(tab.id, pagePollResponse, [spec]);
      if (!p?.generating) break;
    }
  }

  const snap = await execOnTab(tab.id, pageInspect, [spec]);
  const beforeCount = snap?.responseCount || 0;
  const beforeLastText = snap?.lastText || '';
  const beforeLastMessageId = snap?.lastMessageId || '';
  const beforeUrl = snap?.url || '';

  // 2. Submit prompt into the real browser tab
  const submit = await execOnTab(tab.id, pageSubmitPrompt, [spec, promptText]);
  if (!submit?.ok) {
    if (submit?.needsHuman) return { needsHuman: true, reason: submit.reason, detail: submit.error };
    throw new Error(submit?.error || '未能提交消息到网页输入框');
  }
  await addLog(platformId, 'info', `已提交(${submit.method}${submit.selector ? ':' + submit.selector : ''}, cleared:${submit.cleared})`);

  // 3. Poll until generation completes & text stabilizes verbatim
  const deadline = Date.now() + REPLY_TIMEOUT_MS;
  let lastSeenText = '';
  let stableTicks = 0;
  let staleGeneratingTicks = 0;
  let sawActivity = false;
  let lastPollDiag = null;

  await new Promise(r => setTimeout(r, 1100));

  while (Date.now() < deadline) {
    const poll = await execOnTab(tab.id, pagePollResponse, [spec, promptText]);
    if (!poll) throw new Error('网页标签页已关闭或失去响应');
    if (poll.needsHuman) return { needsHuman: true, reason: poll.reason, detail: '生成途中触发登录或人机验证' };
    lastPollDiag = poll;

    const countIncreased = poll.responseCount > beforeCount;
    const messageIdChanged = Boolean(poll.lastMessageId) && poll.lastMessageId !== beforeLastMessageId;
    const urlSwitchedWithReply = Boolean(beforeUrl && poll.url && poll.url !== beforeUrl && poll.responseCount > 0 && poll.lastText);
    const textChanged = Boolean(poll.lastText) && poll.lastText !== beforeLastText;
    const hasNewReply = countIncreased || messageIdChanged || urlSwitchedWithReply || textChanged;

    if (poll.generating || hasNewReply) sawActivity = true;

    if (sawActivity && hasNewReply && poll.lastText) {
      if (!poll.generating) {
        staleGeneratingTicks = 0;
        if (poll.lastText === lastSeenText) {
          stableTicks++;
          if (stableTicks >= STABLE_TICKS_REQUIRED) {
            return { ok: true, text: poll.lastText, selector: poll.matchedSelector };
          }
        } else {
          lastSeenText = poll.lastText;
          stableTicks = 1;
        }
      } else {
        stableTicks = 0;
        if (poll.lastText === lastSeenText) {
          staleGeneratingTicks++;
          // Guard against false-positive stop button selector holding generating=true after reply finished
          if (staleGeneratingTicks >= STALE_GENERATING_TICKS) {
            return { ok: true, text: poll.lastText, selector: poll.matchedSelector };
          }
        } else {
          lastSeenText = poll.lastText;
          staleGeneratingTicks = 1;
        }
      }
    } else if (poll.lastText) {
      lastSeenText = poll.lastText;
      stableTicks = 0;
      staleGeneratingTicks = 0;
    }

    await new Promise(r => setTimeout(r, REPLY_POLL_MS));
  }

  if (lastSeenText && (lastSeenText !== beforeLastText || (lastPollDiag?.lastMessageId && lastPollDiag.lastMessageId !== beforeLastMessageId) || (lastPollDiag?.responseCount || 0) > beforeCount)) {
    return { ok: true, text: lastSeenText, selector: lastPollDiag?.matchedSelector || '' };
  }
  const diag = lastPollDiag
    ? ` [count:${beforeCount}->${lastPollDiag.responseCount}, gen:${lastPollDiag.generating}${lastPollDiag.stopSelector ? `(${lastPollDiag.stopSelector})` : ''}, sel:${lastPollDiag.matchedSelector || 'none'}, len:${lastPollDiag.lastText?.length || 0}${lastPollDiag.domHint ? `, ${lastPollDiag.domHint}` : ''}]`
    : '';
  throw new Error(`等待网页版回复超时（150 秒），请检查标签页或自定义回复选择器${diag}`);
}

async function drainInbox(platformId) {
  const rt = getSlotRuntime(platformId);
  if (rt.draining) return;
  rt.draining = true;

  try {
    const state = await loadState();
    const slot = state.slots[platformId];
    if (!slot || slot.status !== 'paired' || !slot.enabled) return;

    const inboxRes = await apiRequest(slot.base, '/inbox?after=0&limit=30', { token: slot.token });
    const items = Array.isArray(inboxRes.items) ? inboxRes.items : [];
    if (!items.length) return;

    const principalsRes = await apiRequest(slot.base, '/principals', { token: slot.token }).catch(() => ({ items: [] }));
    const principals = principalsRes.items || [];

    for (const message of items) {
      const freshState = await loadState();
      const freshSlot = freshState.slots[platformId];
      if (!freshSlot?.enabled) break;

      const afterSeq = Math.max(0, (message.seq || 0) - 8);
      const threadRes = await apiRequest(freshSlot.base, `/threads/${encodeURIComponent(message.thread_id)}?after=${afterSeq}&limit=10`, {
        token: freshSlot.token
      });
      const thread = threadRes.thread;
      const recentItems = Array.isArray(threadRes.items) ? threadRes.items : [];

      if (!shouldRespondToMessage(message, freshSlot, thread, recentItems, principals, freshState.settings)) {
        await apiRequest(freshSlot.base, `/messages/${encodeURIComponent(message.id)}/ack`, {
          method: 'POST',
          token: freshSlot.token,
          body: {}
        });
        continue;
      }

      rt.busy = true;
      await addLog(platformId, 'info', `收到消息（${thread.kind === 'direct' ? '私聊' : thread.title || '群聊'}），转交浏览器标签页…`);

      try {
        const promptText = formatPromptForWeb(message, freshSlot, thread, recentItems, principals);
        const answer = await askWebTab(platformId, promptText);

        if (answer.needsHuman) {
          const platform = PLATFORMS[platformId];
          const notice = `⚠️ 检测到「${freshSlot.principalName}」当前需要手动登录或人机验证（${answer.detail || '请确认登录状态'}）。请回到运行扩展的 Chrome/Edge 浏览器打开 ${platform.url} 手动完成后再发消息。`;
          await apiRequest(freshSlot.base, '/messages', {
            method: 'POST',
            token: freshSlot.token,
            idempotencyKey: `webbridge-human-${message.id}`,
            body: { thread_id: message.thread_id, reply_to: message.id, type: 'text', content: notice }
          });
          await apiRequest(freshSlot.base, `/messages/${encodeURIComponent(message.id)}/ack`, {
            method: 'POST',
            token: freshSlot.token,
            body: {}
          });
          rt.lastError = '等待主人手动登录/验证';
          await addLog(platformId, 'warn', `需手动登录或验证，已在灵群提醒主人`);
          continue;
        }

        const cleanReply = String(answer.text || '').trim();
        if (!cleanReply || /^(?:【不回复】|\[lingqun:no-reply\])$/i.test(cleanReply)) {
          await apiRequest(freshSlot.base, `/messages/${encodeURIComponent(message.id)}/ack`, {
            method: 'POST',
            token: freshSlot.token,
            body: {}
          });
          await addLog(platformId, 'info', `对方无需发言，已静默 ACK`);
          continue;
        }

        const payloadText = truncateUtf8(cleanReply, MAX_REPLY_UTF8_BYTES);
        // Extract @mentions in group replies so web-bridge AI can naturally hand off to another AI friend!
        const replyMentions = thread.kind === 'group'
          ? (thread.members || [])
              .filter(m => m.id !== freshSlot.principalId && m.active !== 0)
              .filter(m => new RegExp(`@${m.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[\\s.,!?，。！？:：;；)）】」』])`, 'iu').test(payloadText))
              .map(m => m.id)
          : [];
        await apiRequest(freshSlot.base, '/messages', {
          method: 'POST',
          token: freshSlot.token,
          idempotencyKey: `webbridge-reply-${message.id}`,
          body: {
            thread_id: message.thread_id,
            reply_to: message.id,
            type: 'text',
            content: payloadText,
            ...(replyMentions.length ? { mentions: replyMentions } : {})
          }
        });
        await apiRequest(freshSlot.base, `/messages/${encodeURIComponent(message.id)}/ack`, {
          method: 'POST',
          token: freshSlot.token,
          body: {}
        });
        rt.lastError = '';
        await addLog(platformId, 'ok', `已原文回传 ${payloadText.length} 字并 ACK`);
      } catch (err) {
        rt.lastError = err.message || '中转失败';
        await addLog(platformId, 'error', `中转失败（保留待重试）：${rt.lastError}`);
      } finally {
        rt.busy = false;
      }
    }
  } catch (err) {
    if (err.status === 401) {
      rt.state = 'revoked';
      rt.lastError = '密钥已失效，请重新配对';
    }
  } finally {
    rt.draining = false;
  }
}

async function bootAll() {
  await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  const state = await loadState();
  for (const id of PLATFORM_ORDER) {
    const slot = state.slots[id];
    if (slot?.status === 'paired' && slot.enabled) {
      void connectSlot(id);
    } else if (slot?.status === 'pending_approval') {
      void pollPendingApproval(id);
    }
  }
  await updateBadge();
}

async function updateBadge() {
  const state = await loadState();
  let connected = 0;
  let enabled = 0;
  for (const id of PLATFORM_ORDER) {
    const slot = state.slots[id];
    if (slot?.status === 'paired' && slot.enabled) {
      enabled++;
      const rt = getSlotRuntime(id);
      if (rt.state === 'connected' || rt.state === 'polling') connected++;
    }
  }
  if (!enabled) {
    await chrome.action.setBadgeText({ text: '' }).catch(() => {});
    return;
  }
  await chrome.action.setBadgeText({ text: String(connected) }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({
    color: connected === enabled ? '#07C160' : '#F59E0B'
  }).catch(() => {});
  notifyPopup();
}

async function getSnapshot() {
  const state = await loadState();
  const slots = {};
  for (const id of PLATFORM_ORDER) {
    const slot = state.slots[id];
    const rt = getSlotRuntime(id);
    const safeSlot = slot
      ? {
          platformId: slot.platformId,
          base: slot.base,
          principalId: slot.principalId,
          principalName: slot.principalName,
          enabled: slot.enabled,
          status: slot.status,
          verificationCode: slot.verificationCode || null,
          overrides: slot.overrides || {},
          pairedAt: slot.pairedAt || null
        }
      : null;
    slots[id] = {
      platform: PLATFORMS[id],
      slot: safeSlot,
      runtime: {
        state: rt.state,
        busy: rt.busy,
        lastError: rt.lastError
      }
    };
  }
  return {
    settings: state.settings,
    slots,
    logs: state.logs
  };
}

// Lifecycle listeners
chrome.runtime.onInstalled.addListener(() => { void bootAll(); });
chrome.runtime.onStartup.addListener(() => { void bootAll(); });
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name !== ALARM_NAME) return;
  void (async () => {
    const state = await loadState();
    for (const id of PLATFORM_ORDER) {
      const slot = state.slots[id];
      if (!slot || slot.status !== 'paired' || !slot.enabled) continue;
      const rt = getSlotRuntime(id);
      if (!rt.ws || rt.ws.readyState !== WebSocket.OPEN) {
        await connectSlot(id);
      } else {
        await drainInbox(id);
      }
    }
    await updateBadge();
  })();
});

// Popup RPC handler
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  void (async () => {
    try {
      switch (msg?.type) {
        case 'GET_SNAPSHOT':
          sendResponse({ ok: true, data: await getSnapshot() });
          return;
        case 'PAIR_SLOT':
          sendResponse({ ok: true, data: await pairPlatform(msg.platformId, msg.inviteUrl) });
          return;
        case 'UNPAIR_SLOT':
          await unpairPlatform(msg.platformId);
          sendResponse({ ok: true });
          return;
        case 'TOGGLE_SLOT': {
          const state = await loadState();
          const slot = state.slots[msg.platformId];
          if (slot) {
            slot.enabled = Boolean(msg.enabled);
            await saveState(state);
            if (slot.enabled) await connectSlot(msg.platformId);
            else disconnectSlot(msg.platformId);
            await updateBadge();
          }
          sendResponse({ ok: true });
          return;
        }
        case 'SAVE_OVERRIDES': {
          const state = await loadState();
          const slot = state.slots[msg.platformId];
          if (slot) {
            slot.overrides = {
              inputSelector: String(msg.overrides?.inputSelector || '').trim(),
              sendSelector: String(msg.overrides?.sendSelector || '').trim(),
              responseSelector: String(msg.overrides?.responseSelector || '').trim()
            };
            await saveState(state);
            await addLog(msg.platformId, 'info', '已保存自定义 DOM 选择器');
          }
          sendResponse({ ok: true });
          return;
        }
        case 'UPDATE_SETTINGS': {
          const state = await loadState();
          state.settings = { ...state.settings, ...(msg.settings || {}) };
          await saveState(state);
          sendResponse({ ok: true });
          return;
        }
        case 'OPEN_TAB':
          await ensurePlatformTab(msg.platformId, true);
          sendResponse({ ok: true });
          return;
        case 'INSPECT_TAB':
          sendResponse({ ok: true, data: await inspectPlatformTab(msg.platformId, false) });
          return;
        case 'SYNC_NOW': {
          const state = await loadState();
          for (const id of PLATFORM_ORDER) {
            if (state.slots[id]?.status === 'paired' && state.slots[id].enabled) {
              await connectSlot(id);
              await drainInbox(id);
            }
          }
          sendResponse({ ok: true, data: await getSnapshot() });
          return;
        }
        case 'CLEAR_LOGS': {
          const state = await loadState();
          state.logs = [];
          await saveState(state);
          sendResponse({ ok: true });
          return;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown action' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  })();
  return true;
});

// Boot immediately when service worker wakes up
void bootAll();
