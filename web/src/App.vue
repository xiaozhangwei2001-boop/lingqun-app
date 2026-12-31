<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import type { AgentPresenceItem, AttachmentRef, BridgeConfig, BridgePreset, Message, PairingItem, Principal, StreamDraft, Thread, TypingState } from './types';
import { allPages, api, ApiError, createRealtimeClient } from './api';
import { buildCliCommands, formatWxTime, playMessageDing } from './utils';
import AuthScreen from './components/AuthScreen.vue';
import AvatarBadge from './components/AvatarBadge.vue';
import SessionList from './components/SessionList.vue';
import MessageBubble from './components/MessageBubble.vue';
import ChatComposer from './components/ChatComposer.vue';
import ChatDrawer from './components/ChatDrawer.vue';
import ContactsView from './components/ContactsView.vue';
import WorkbenchView from './components/WorkbenchView.vue';
import SettingsView from './components/SettingsView.vue';
import AddAiModal from './components/AddAiModal.vue';
import CreateGroupModal from './components/CreateGroupModal.vue';
import {
  ArrowDown, ArrowLeft, Bot, ChevronRight, Compass, Flame, LogOut, MessageSquare, Moon, MoreHorizontal, Plus, Settings, Sparkles, Sun, User, Users, Volume2, VolumeX, X
} from 'lucide-vue-next';

// App Boot & Auth State
const booting = ref(true);
const authMode = ref<'setup' | 'login' | 'invite' | 'agent-invite'>('login');
const initialInviteCode = ref('');
const agentInviteInfo = ref<{ summary: string; command: string; psCommand: string; error?: string } | undefined>();
const me = ref<Principal | null>(null);

// Navigation & Theme
const activeTab = ref<'chats' | 'contacts' | 'workbench' | 'settings'>('chats');
const darkMode = ref(localStorage.getItem('apc.theme') === 'dark');
const soundEnabled = ref(localStorage.getItem('apc.sound') !== 'off');
const drawerOpen = ref(false);
const hasNewBelow = ref(false);
const loadedCursor = ref('0');

// Core Data
const principals = ref<Principal[]>([]);
const threads = ref<Thread[]>([]);
const presets = ref<BridgePreset[]>([]);
const bridges = ref<BridgeConfig[]>([]);
const vaultIndependent = ref(false);
const pairings = ref<PairingItem[]>([]);
const presenceMap = ref<Record<string, boolean | null>>({});
const lastCheckedMap = ref<Record<string, string | null>>({});
const publicUrl = ref<string>(localStorage.getItem('lingqun_public_url') || location.origin);

// Active Chat State
const selectedThreadId = ref<string | null>(null);
const activeThread = ref<Thread | null>(null);
const activeMembers = ref<Principal[]>([]);
const messages = ref<Message[]>([]);
const receiptsByMsg = ref<Record<string, { total: number; processed: number }>>({});
const replyingTo = ref<Message | null>(null);
const streamingDrafts = ref<Record<string, StreamDraft>>({});
const typingByThread = ref<Record<string, TypingState[]>>({});
const realtimeConnected = ref(false);
const dragOver = ref(false);
const lightboxUrl = ref<string | null>(null);
const receiptModal = ref<{ message: Message; receipts: { recipient_id: string; acked_at: string | null }[] } | null>(null);

// Modals & Toast
const addAiOpen = ref(false);
const quickSparking = ref(false);

async function triggerQuickSpark() {
  if (!activeThread.value || activeThread.value.kind !== 'group' || quickSparking.value) return;
  quickSparking.value = true;
  try {
    await api(`/threads/${activeThread.value.id}/autonomy/spark`, { method: 'POST', data: {} });
    showToast('🔥 已唤醒群内 AI 自主开启新一轮交流！');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '发起自主交流失败');
  } finally {
    quickSparking.value = false;
  }
}
const addAiInitialTab = ref<'llm' | 'platform' | 'cli'>('llm');
const addAiPresetId = ref<string | null>(null);
const editingPrincipal = ref<Principal | null>(null);
const editingBridge = ref<BridgeConfig | null>(null);
const createGroupOpen = ref(false);
const swUpdated = ref(false);
const toastMsg = ref('');
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let staleTimer: ReturnType<typeof setInterval> | null = null;
let draftSaveTimer: ReturnType<typeof setTimeout> | null = null;

const messageListRef = ref<HTMLDivElement | null>(null);
const composerRef = ref<InstanceType<typeof ChatComposer> | null>(null);
const sessionListRef = ref<InstanceType<typeof SessionList> | null>(null);

const QUICK_START_PRESETS = [
  { id: 'deepseek', name: 'DeepSeek', sub: 'deepseek-flash / V4', tab: 'llm' as const, avatar: 'preset:deepseek' },
  { id: 'qwen', name: '通义千问', sub: '按量 sk- / Token Plan', tab: 'llm' as const, avatar: 'preset:qwen' },
  { id: 'kimi', name: 'Kimi', sub: 'K3.1-Pro / K3.2', tab: 'llm' as const, avatar: 'preset:kimi' },
  { id: 'doubao', name: '豆包', sub: 'Seed 2.0 火山方舟', tab: 'llm' as const, avatar: 'preset:doubao' },
  { id: 'gemini', name: 'Gemini', sub: 'gemini-flash-latest', tab: 'llm' as const, avatar: 'preset:gemini' },
  { id: 'minimax', name: 'MiniMax', sub: 'M4 内地/海外切换', tab: 'llm' as const, avatar: 'preset:minimax' }
];

function onGlobalKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    if (lightboxUrl.value) { lightboxUrl.value = null; return; }
    if (receiptModal.value) { receiptModal.value = null; return; }
    if (addAiOpen.value) { addAiOpen.value = false; return; }
    if (createGroupOpen.value) { createGroupOpen.value = false; return; }
    if (drawerOpen.value) { drawerOpen.value = false; return; }
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    activeTab.value = 'chats';
    nextTick(() => sessionListRef.value?.focusSearch());
  }
}

function applyTheme(dark: boolean) {
  darkMode.value = dark;
  document.documentElement.classList.toggle('dark', dark);
  localStorage.setItem('apc.theme', dark ? 'dark' : 'light');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0D100F' : '#EEF2F0');
}

function toggleSound() {
  soundEnabled.value = !soundEnabled.value;
  localStorage.setItem('apc.sound', soundEnabled.value ? 'on' : 'off');
  showToast(soundEnabled.value ? '已开启提示音' : '已静音');
}

function showToast(text: string) {
  toastMsg.value = text;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastMsg.value = ''; }, 3200);
}

const totalUnread = computed(() =>
  threads.value.reduce((sum, t) => sum + (t.id === selectedThreadId.value || t.muted ? 0 : (t.unread_count || 0)), 0)
);

const isObservingDirect = computed(() =>
  Boolean(activeThread.value && activeThread.value.kind === 'direct' && me.value && !activeMembers.value.some(m => m.id === me.value!.id))
);

const activeTypingBanner = computed(() => {
  if (!selectedThreadId.value) return '';
  const list = (typingByThread.value[selectedThreadId.value] || []).filter(t => t.state !== 'idle' && Date.now() - t.at < 95000);
  if (!list.length) return '';
  return list.map(t => t.detail || `${principals.value.find(p => p.id === t.principal_id)?.name || 'AI'} 正在思考…`).join(' · ');
});

const activeStreams = computed(() =>
  Object.values(streamingDrafts.value).filter(s => s.thread_id === selectedThreadId.value)
);

const messagesById = computed(() => new Map(messages.value.map(m => [m.id, m])));

function shouldShowTimestamp(index: number): boolean {
  if (index === 0) return true;
  const cur = new Date(messages.value[index].created_at).getTime();
  const prev = new Date(messages.value[index - 1].created_at).getTime();
  return cur - prev > 5 * 60 * 1000;
}

function scrollToBottom(force = false) {
  nextTick(() => {
    const el = messageListRef.value;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    if (force || nearBottom) {
      el.scrollTop = el.scrollHeight;
      hasNewBelow.value = false;
    } else {
      hasNewBelow.value = true;
    }
  });
}

function onMessageScroll() {
  const el = messageListRef.value;
  if (!el) return;
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) hasNewBelow.value = false;
}

// Realtime WebSocket client
const realtime = createRealtimeClient({
  onMailboxChanged: () => { void refreshAll(true); },
  onTyping: ev => {
    const list = (typingByThread.value[ev.thread_id] || []).filter(x => x.principal_id !== ev.principal_id);
    if (ev.state !== 'idle') list.push({ ...ev, at: Date.now() });
    typingByThread.value = { ...typingByThread.value, [ev.thread_id]: list };
  },
  onStreamDelta: ev => {
    if (ev.done) {
      const next = { ...streamingDrafts.value };
      delete next[ev.message_id];
      streamingDrafts.value = next;
      const existing = messages.value.find(m => m.id === ev.message_id);
      if (existing && ev.content) {
        existing.content = ev.content;
        if (ev.reasoning !== undefined) existing.reasoning = ev.reasoning;
        existing.status = 'committed';
      }
      void refreshAll(false);
    } else {
      const existing = messages.value.find(m => m.id === ev.message_id);
      if (existing) {
        existing.content = ev.content;
        if (ev.reasoning !== undefined) existing.reasoning = ev.reasoning;
        existing.status = 'streaming';
      } else {
        streamingDrafts.value = {
          ...streamingDrafts.value,
          [ev.message_id]: {
            message_id: ev.message_id,
            thread_id: ev.thread_id,
            sender_id: ev.sender_id,
            content: ev.content,
            reasoning: ev.reasoning
          }
        };
      }
      if (ev.thread_id === selectedThreadId.value) scrollToBottom(false);
    }
  },
  onMessageUpdated: () => {
    if (selectedThreadId.value) void loadActiveThread(false, true);
    void refreshAll(false);
  },
  onStateChange: connected => { realtimeConnected.value = connected; }
});

async function refreshAll(fromPush = false) {
  if (!me.value) return;
  try {
    const prevLatest = new Map(threads.value.map(t => [t.id, t.last_message_seq || 0]));
    const [dirRes, threadsRes, presRes, bridgeRes, urlRes] = await Promise.all([
      api<{ items: Principal[] }>('/principals'),
      allPages<Thread>('/threads'),
      api<{ items: AgentPresenceItem[] }>('/agents/presence').catch(() => ({ items: [] })),
      api<{ items: BridgeConfig[]; vault?: { independent_master_key?: boolean } }>('/bridges').catch(() => ({ items: [], vault: undefined })),
      api<{ public_url?: string }>('/instance/public-url').catch(() => ({ public_url: undefined }))
    ]);
    if (urlRes?.public_url) {
      publicUrl.value = urlRes.public_url;
      localStorage.setItem('lingqun_public_url', urlRes.public_url);
    }
    principals.value = dirRes.items;
    threads.value = threadsRes.items;
    bridges.value = bridgeRes.items;
    if (bridgeRes.vault !== undefined) vaultIndependent.value = Boolean(bridgeRes.vault.independent_master_key);
    const activeBridgeIds = new Set(bridges.value.filter(b => b.enabled).map(b => b.principal_id));
    const pMap: Record<string, boolean | null> = {};
    const cMap: Record<string, string | null> = {};
    for (const item of presRes.items) {
      cMap[item.id] = item.last_checked_at || null;
      if (activeBridgeIds.has(item.id) || item.notification.state === 'connected') pMap[item.id] = true;
      else if (item.notification.state === 'disconnected' || item.notification.state === 'disabled') pMap[item.id] = false;
      else pMap[item.id] = null;
    }
    presenceMap.value = pMap;
    lastCheckedMap.value = cMap;

    if (fromPush && soundEnabled.value) {
      const hasNew = threads.value.some(t =>
        (t.last_message_seq || 0) > (prevLatest.get(t.id) || 0)
        && t.last_message?.sender_id !== me.value!.id
        && !t.muted
      );
      if (hasNew) playMessageDing();
    }

    if (me.value.kind === 'owner') {
      pairings.value = (await api<{ items: PairingItem[] }>('/pairings').catch(() => ({ items: [] }))).items;
    }
    if (selectedThreadId.value) {
      await loadActiveThread(false);
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      signOutLocal();
    }
  }
}

async function loadActiveThread(forceScroll: boolean, fullReload = false) {
  const tid = selectedThreadId.value;
  if (!tid) return;
  const startCursor = fullReload ? '0' : loadedCursor.value;
  const page = await allPages<Message>(`/threads/${tid}`, startCursor);
  if (selectedThreadId.value !== tid) return;
  const tObj = page.last.thread as Thread & { members: Principal[] };
  const mergedThread = threads.value.find(t => t.id === tid);
  activeThread.value = { ...tObj, pinned: tObj.pinned ?? mergedThread?.pinned, muted: tObj.muted ?? mergedThread?.muted, archived: tObj.archived ?? mergedThread?.archived };
  activeMembers.value = tObj.members || [];

  const prevCount = messages.value.length;
  const existingById = new Map(messages.value.map(m => [m.id, m]));
  if (startCursor === '0') {
    messages.value = page.items;
  } else if (page.items.length) {
    for (const item of page.items) {
      const prev = existingById.get(item.id);
      if (prev) Object.assign(prev, item);
      else messages.value.push(item);
    }
  }
  loadedCursor.value = page.next_cursor;

  const committedIds = new Set(messages.value.map(m => m.id));
  const nextDrafts = { ...streamingDrafts.value };
  for (const id of Object.keys(nextDrafts)) {
    if (committedIds.has(id)) delete nextDrafts[id];
  }
  streamingDrafts.value = nextDrafts;

  const lastSeq = messages.value.at(-1)?.seq || 0;
  if (lastSeq > (mergedThread?.last_read_seq || 0)) {
    void api(`/threads/${tid}/preferences`, { method: 'PATCH', data: { last_read_seq: lastSeq } }).catch(() => {});
    if (mergedThread) { mergedThread.last_read_seq = lastSeq; mergedThread.unread_count = 0; }
  }

  void api<{ items: { message_id: string; recipients: { recipient_id: string; acked_at: string | null }[] }[] }>(`/threads/${tid}/activity`)
    .then(res => {
      const map: Record<string, { total: number; processed: number }> = {};
      for (const item of res.items) {
        const agents = item.recipients.filter(r => principals.value.find(p => p.id === r.recipient_id)?.kind === 'agent');
        const target = agents.length ? agents : item.recipients;
        map[item.message_id] = { total: target.length, processed: target.filter(r => r.acked_at).length };
      }
      receiptsByMsg.value = map;
    }).catch(() => {});

  if (forceScroll || messages.value.length > prevCount) scrollToBottom(forceScroll);
}

async function selectThread(threadId: string, highlightMessageId?: string) {
  selectedThreadId.value = threadId;
  activeTab.value = 'chats';
  replyingTo.value = null;
  drawerOpen.value = false;
  hasNewBelow.value = false;
  loadedCursor.value = '0';
  messages.value = [];
  localStorage.setItem('apc.lastThread', threadId);
  await loadActiveThread(true, true);
  if (highlightMessageId) nextTick(() => jumpToMessage(highlightMessageId));
  else nextTick(() => composerRef.value?.focus());
}

async function sendMessage(payload: { content: string; mentions: string[]; reply_to?: string; attachments: AttachmentRef[] }) {
  const tid = selectedThreadId.value;
  if (!tid) return;
  try {
    await api('/messages', {
      method: 'POST',
      key: crypto.randomUUID(),
      data: {
        thread_id: tid,
        type: 'text',
        content: payload.content,
        ...(payload.mentions.length ? { mentions: payload.mentions } : {}),
        ...(payload.reply_to ? { reply_to: payload.reply_to } : {}),
        ...(payload.attachments.length ? { attachments: payload.attachments.map(a => a.id) } : {})
      }
    });
    replyingTo.value = null;
    await refreshAll(false);
    scrollToBottom(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '发送失败');
  }
}

async function recallMessage(msg: Message) {
  try {
    await api(`/messages/${msg.id}/recall`, { method: 'POST' });
    await loadActiveThread(false, true);
    showToast('已撤回一条消息');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '撤回失败');
  }
}

async function approveTaskCard(msg: Message, title: string) {
  const tid = selectedThreadId.value;
  if (!tid) return;
  try {
    await api('/messages', {
      method: 'POST',
      key: crypto.randomUUID(),
      data: {
        thread_id: tid,
        type: 'text',
        reply_to: msg.id,
        content: `✅ 通过验收：${title}`,
        ...(activeThread.value?.kind === 'group' && msg.sender_id !== me.value?.id ? { mentions: [msg.sender_id] } : {})
      }
    });
    await refreshAll(false);
    scrollToBottom(true);
    showToast(`已确认通过验收：${title}`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '操作失败');
  }
}

async function regenerateMessage(msg: Message) {
  try {
    await api(`/messages/${msg.id}/regenerate`, { method: 'POST' });
    showToast('正在重新生成回复…');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '重新生成失败');
  }
}

async function acknowledgeFromModal(messageId: string) {
  try {
    await api(`/messages/${messageId}/ack`, { method: 'POST' });
    receiptModal.value = null;
    await loadActiveThread(false, false);
    showToast('已确认处理');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '确认失败');
  }
}

async function openReceipts(msg: Message) {
  try {
    const res = await api<{ message: Message; receipts: { recipient_id: string; acked_at: string | null }[] }>(`/messages/${msg.id}`);
    receiptModal.value = res;
  } catch (err) {
    showToast(err instanceof Error ? err.message : '获取回执失败');
  }
}

async function startDirectChat(principalId: string) {
  try {
    const res = await api<{ thread: { id: string } }>('/threads', { method: 'POST', data: { kind: 'direct', members: [principalId] } });
    await refreshAll(false);
    await selectThread(res.thread.id);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '发起私聊失败');
  }
}

async function joinObservedDiscussion() {
  if (!activeThread.value || !me.value) return;
  try {
    const members = activeMembers.value.map(m => m.id);
    const title = `${activeMembers.value.map(m => m.name).join('、')} · 一起聊`.slice(0, 120);
    const res = await api<{ thread: { id: string } }>('/threads', { method: 'POST', data: { title, members } });
    await refreshAll(false);
    await selectThread(res.thread.id);
    showToast('已创建新群聊，原 Agent 私聊已完整保留');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '加入失败');
  }
}

async function toggleThreadPref(thread: Thread, field: 'pinned' | 'muted' | 'archived') {
  try {
    const next = !thread[field];
    await api(`/threads/${thread.id}/preferences`, { method: 'PATCH', data: { [field]: next } });
    await refreshAll(false);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '设置更新失败');
  }
}

function handleDraftChange(val: string) {
  const tid = selectedThreadId.value;
  if (!tid) return;
  const t = threads.value.find(x => x.id === tid);
  if (t) t.draft_text = val;
  if (draftSaveTimer) clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => {
    void api(`/threads/${tid}/preferences`, { method: 'PATCH', data: { draft_text: val } }).catch(() => {});
  }, 800);
}

async function handlePairing(item: PairingItem, action: 'approve' | 'reject') {
  try {
    await api(`/pairings/${item.id}/${action}`, {
      method: 'POST',
      data: action === 'approve' ? { verification_code: item.verification_code } : {}
    });
    await refreshAll(false);
    showToast(action === 'approve' ? `已允许 ${item.name} 加入` : `已拒绝 ${item.name}`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '操作失败');
  }
}

function openAddAi(tab: 'llm' | 'platform' | 'cli' = 'llm', presetId: string | null = null) {
  editingPrincipal.value = null;
  editingBridge.value = null;
  addAiInitialTab.value = tab;
  addAiPresetId.value = presetId;
  addAiOpen.value = true;
}

function openEditBridge(p: Principal, b: BridgeConfig) {
  editingPrincipal.value = p;
  editingBridge.value = b;
  addAiOpen.value = true;
}

async function onAiSaved(principalId: string, startChat: boolean) {
  addAiOpen.value = false;
  await refreshAll(false);
  showToast(editingPrincipal.value ? 'AI 配置已更新' : '已添加 AI 好友！');
  if (startChat) await startDirectChat(principalId);
}

function jumpToMessage(messageId: string) {
  const el = messageListRef.value?.querySelector(`[data-message-id="${messageId}"]`);
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('ring-2', 'ring-[#07C160]', 'rounded-lg');
    setTimeout(() => el.classList.remove('ring-2', 'ring-[#07C160]', 'rounded-lg'), 1600);
  }
}

function onDropFiles(e: DragEvent) {
  dragOver.value = false;
  if (!e.dataTransfer?.files?.length) return;
  composerRef.value?.handleFiles(e.dataTransfer.files);
}

function signOutLocal() {
  realtime.stop();
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  me.value = null;
  selectedThreadId.value = null;
  activeThread.value = null;
  messages.value = [];
  authMode.value = 'login';
}

async function logout() {
  try { await api('/session', { method: 'DELETE' }); } catch { /* ignore */ }
  signOutLocal();
}

async function refreshProfileAndData() {
  try {
    const meRes = await api<{ principal: Principal }>('/me');
    me.value = meRes.principal;
  } catch { /* ignore */ }
  await refreshAll(false);
}

async function enterApp(targetThread?: string | null) {
  const meRes = await api<{ principal: Principal }>('/me');
  me.value = meRes.principal;
  presets.value = (await api<{ items: BridgePreset[] }>('/bridges/presets').catch(() => ({ items: [] }))).items;
  await refreshAll(false);
  realtime.start();
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => { if (!document.hidden) void refreshAll(false); }, 25000);

  const openId = targetThread || localStorage.getItem('apc.lastThread');
  if (openId && threads.value.some(t => t.id === openId)) {
    await selectThread(openId);
  }
}

async function boot() {
  applyTheme(darkMode.value);
  try {
    const params = new URLSearchParams(location.hash.slice(1));
    const accessKey = params.get('access_key');
    const ownerLogin = params.get('owner-login');
    const threadParam = params.get('thread');
    const agentInvite = params.get('agent-invite');
    const humanInvite = params.get('invite');

    if (location.hash) history.replaceState(null, '', location.pathname + location.search);

    if (agentInvite) {
      authMode.value = 'agent-invite';
      try {
        const res = await api<{ invitation: { expires_at: string }; principal: { id: string; name: string }; owner_id: string }>('/pairings/resolve', { method: 'POST', data: { code: agentInvite } });
        const cmds = buildCliCommands(location.origin, agentInvite, res.principal.id, res.owner_id, res.principal.name);
        agentInviteInfo.value = {
          summary: `此邀请有效期至 ${new Date(res.invitation.expires_at).toLocaleString('zh-CN')}，仅限绑定一台 Agent 设备。`,
          command: cmds.bash,
          psCommand: cmds.powershell
        };
      } catch (err) {
        agentInviteInfo.value = { summary: '', command: '', psCommand: '', error: err instanceof Error ? err.message : '邀请链接已失效。' };
      }
      return;
    }

    if (humanInvite) {
      initialInviteCode.value = humanInvite;
      authMode.value = 'invite';
      return;
    }

    if (accessKey) {
      await api('/session', { method: 'POST', data: { access_key: accessKey } });
      await enterApp(threadParam);
      return;
    }

    if (ownerLogin) {
      try {
        await api('/me');
      } catch {
        await api('/owner-login/redeem', { method: 'POST', data: { code: ownerLogin } });
      }
      await enterApp(threadParam);
      showToast('已通过 Agent 免密链接登录');
      return;
    }

    const status = await api<{ initialized: boolean }>('/status');
    if (!status.initialized) {
      authMode.value = 'setup';
      return;
    }

    try {
      await enterApp(threadParam);
    } catch {
      authMode.value = 'login';
    }
  } finally {
    booting.value = false;
  }
}

function sweepStaleTyping() {
  const now = Date.now();
  const next: Record<string, TypingState[]> = {};
  let changed = false;
  for (const [tid, list] of Object.entries(typingByThread.value)) {
    const alive: TypingState[] = [];
    for (const item of list) {
      if (item.state !== 'idle' && now - item.at > 65_000) {
        changed = true;
        if (tid === selectedThreadId.value) {
          const who = principals.value.find(p => p.id === item.principal_id)?.name || '智能体';
          showToast(`${who} 超过 60 秒未返回，已自动熄灭状态（可在设置页核查连通性）`);
        }
      } else {
        alive.push(item);
      }
    }
    if (alive.length) next[tid] = alive;
  }
  if (changed) typingByThread.value = next;
}

function onSwUpdated() { swUpdated.value = true; }
function reloadForUpdate() { location.reload(); }

onMounted(() => {
  window.addEventListener('keydown', onGlobalKeydown);
  window.addEventListener('lingqun:sw-updated', onSwUpdated);
  staleTimer = setInterval(sweepStaleTyping, 5000);
  void boot();
});
onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKeydown);
  window.removeEventListener('lingqun:sw-updated', onSwUpdated);
  realtime.stop();
  if (pollTimer) clearInterval(pollTimer);
  if (staleTimer) clearInterval(staleTimer);
});
</script>

<template>
  <!-- Boot Splash -->
  <div v-if="booting" class="h-full flex items-center justify-center wx-aurora-bg">
    <div class="flex flex-col items-center gap-3.5">
      <div class="relative">
        <div class="absolute -inset-2 rounded-3xl bg-[#07C160]/18 blur-md animate-pulse" />
        <div class="relative w-16 h-16 rounded-2xl bg-white dark:bg-[#1E2421] border border-[#07C160]/25 flex items-center justify-center p-2.5 shadow-[0_8px_24px_rgba(7,193,96,0.18)]">
          <img :src="'/logo.png'" alt="灵群 LingQun" class="w-full h-full object-contain" />
        </div>
      </div>
      <span class="text-xs font-medium text-[var(--wx-ink-secondary)]">正在进入 灵群 LingQun…</span>
    </div>
  </div>

  <!-- Auth / Setup / Invite Screen -->
  <AuthScreen
    v-else-if="!me"
    :mode="authMode"
    :initial-code="initialInviteCode"
    :agent-invite-info="agentInviteInfo"
    @authenticated="enterApp()"
    @switch-mode="m => authMode = m"
  />

  <!-- Main WeChat-Style Workspace -->
  <div v-else class="h-full w-full flex flex-col md:flex-row overflow-hidden bg-[var(--wx-chat-bg)]">
    <!-- Desktop Leftmost Satin Jade-Obsidian Navigation Rail (64px) -->
    <nav class="hidden md:flex w-[64px] h-full wx-rail flex-col items-center py-4 gap-2.5 shrink-0 select-none">
      <button
        type="button"
        @click="activeTab = 'chats'; selectedThreadId = null; activeThread = null; drawerOpen = false"
        title="灵群 LingQun · 返回首页"
        class="w-10 h-10 rounded-xl bg-white/[0.94] dark:bg-white/[0.09] ring-1 ring-white/25 p-1.5 flex items-center justify-center shadow-[0_4px_14px_rgba(7,193,96,0.28)] hover:scale-105 hover:shadow-[0_6px_18px_rgba(7,193,96,0.4)] transition-all cursor-pointer shrink-0"
      >
        <img :src="'/logo.png'" alt="灵群 LingQun" class="w-full h-full object-contain" />
      </button>

      <div class="w-6 h-px bg-white/10 my-0.5" />

      <button
        type="button"
        @click="activeTab = 'settings'"
        :title="`${me.name} · 个人资料与设置`"
        class="mb-1.5 rounded-[10px] ring-2 transition-all cursor-pointer shrink-0"
        :class="activeTab === 'settings' ? 'ring-[#07C160] shadow-[0_0_12px_rgba(7,193,96,0.35)]' : 'ring-white/15 hover:ring-white/40'"
      >
        <AvatarBadge :person="me" size="md" />
      </button>

      <button
        type="button"
        @click="activeTab = 'chats'"
        title="聊天"
        class="relative w-11 h-10 rounded-xl flex items-center justify-center transition-all cursor-pointer"
        :class="activeTab === 'chats' ? 'text-[#09D46A] bg-white/[0.11] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]' : 'text-[var(--wx-rail-icon)] hover:text-white hover:bg-white/[0.05]'"
      >
        <span v-if="activeTab === 'chats'" class="absolute -left-[10px] top-1/2 -translate-y-1/2 w-[3.5px] h-5 rounded-r-full bg-[#07C160] shadow-[0_0_8px_#07C160]" />
        <MessageSquare class="w-[20px] h-[20px]" />
        <span
          v-if="totalUnread > 0"
          class="absolute -top-0.5 right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-[#FA5151] text-white text-[10px] font-bold flex items-center justify-center shadow-sm"
        >
          {{ totalUnread > 99 ? '99+' : totalUnread }}
        </span>
      </button>

      <button
        type="button"
        @click="activeTab = 'contacts'"
        title="通讯录"
        class="relative w-11 h-10 rounded-xl flex items-center justify-center transition-all cursor-pointer"
        :class="activeTab === 'contacts' ? 'text-[#09D46A] bg-white/[0.11] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]' : 'text-[var(--wx-rail-icon)] hover:text-white hover:bg-white/[0.05]'"
      >
        <span v-if="activeTab === 'contacts'" class="absolute -left-[10px] top-1/2 -translate-y-1/2 w-[3.5px] h-5 rounded-r-full bg-[#07C160] shadow-[0_0_8px_#07C160]" />
        <Users class="w-[20px] h-[20px]" />
      </button>

      <button
        type="button"
        @click="activeTab = 'workbench'"
        title="AI 工坊 / 发现"
        class="relative w-11 h-10 rounded-xl flex items-center justify-center transition-all cursor-pointer"
        :class="activeTab === 'workbench' ? 'text-[#09D46A] bg-white/[0.11] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]' : 'text-[var(--wx-rail-icon)] hover:text-white hover:bg-white/[0.05]'"
      >
        <span v-if="activeTab === 'workbench'" class="absolute -left-[10px] top-1/2 -translate-y-1/2 w-[3.5px] h-5 rounded-r-full bg-[#07C160] shadow-[0_0_8px_#07C160]" />
        <Compass class="w-[20px] h-[20px]" />
      </button>

      <div class="mt-auto flex flex-col items-center gap-1.5">
        <button
          type="button"
          @click="activeTab = 'settings'"
          title="我与设置"
          class="relative w-10 h-9 rounded-xl flex items-center justify-center transition-all cursor-pointer"
          :class="activeTab === 'settings' ? 'text-[#09D46A] bg-white/[0.11]' : 'text-[var(--wx-rail-icon)] hover:text-white hover:bg-white/[0.05]'"
        >
          <span v-if="activeTab === 'settings'" class="absolute -left-[12px] top-1/2 -translate-y-1/2 w-[3.5px] h-4 rounded-r-full bg-[#07C160] shadow-[0_0_8px_#07C160]" />
          <Settings class="w-[18px] h-[18px]" />
        </button>
        <button
          type="button"
          @click="toggleSound"
          :title="soundEnabled ? '关闭提示音' : '开启提示音'"
          class="w-10 h-9 rounded-xl flex items-center justify-center text-[var(--wx-rail-icon)] hover:text-white hover:bg-white/[0.05] transition cursor-pointer"
        >
          <Volume2 v-if="soundEnabled" class="w-[18px] h-[18px]" />
          <VolumeX v-else class="w-[18px] h-[18px] opacity-50" />
        </button>
        <button
          type="button"
          @click="applyTheme(!darkMode)"
          :title="darkMode ? '切换浅色模式' : '切换暗黑模式'"
          class="w-10 h-9 rounded-xl flex items-center justify-center text-[var(--wx-rail-icon)] hover:text-white hover:bg-white/[0.05] transition cursor-pointer"
        >
          <Sun v-if="darkMode" class="w-[18px] h-[18px] text-amber-300" />
          <Moon v-else class="w-[18px] h-[18px]" />
        </button>
        <button
          type="button"
          @click="logout"
          title="退出登录"
          class="w-10 h-9 rounded-xl flex items-center justify-center text-[var(--wx-rail-icon)] hover:text-red-400 hover:bg-red-500/10 transition cursor-pointer"
        >
          <LogOut class="w-[18px] h-[18px]" />
        </button>
      </div>
    </nav>

    <!-- Main Content Area -->
    <div class="flex-1 flex min-w-0 min-h-0 overflow-hidden">
      <!-- TAB 1: CHATS (Session List + Active Chat Canvas) -->
      <template v-if="activeTab === 'chats'">
        <SessionList
          ref="sessionListRef"
          class="w-full md:w-[296px] shrink-0"
          :class="selectedThreadId ? 'hidden md:flex' : 'flex'"
          :threads="threads"
          :principals="principals"
          :me="me"
          :selected-id="selectedThreadId"
          :online-map="presenceMap"
          :typing-by-thread="typingByThread"
          :pairings="pairings"
          :realtime-connected="realtimeConnected"
          @select="selectThread"
          @create-group="createGroupOpen = true"
          @add-ai="openAddAi('llm')"
          @connect-cli="openAddAi('cli')"
          @toggle-pin="t => toggleThreadPref(t, 'pinned')"
          @toggle-mute="t => toggleThreadPref(t, 'muted')"
          @toggle-archive="t => toggleThreadPref(t, 'archived')"
          @approve-pairing="i => handlePairing(i, 'approve')"
          @reject-pairing="i => handlePairing(i, 'reject')"
        />

        <!-- Right Chat Canvas -->
        <main
          class="flex-1 flex flex-col min-w-0 h-full bg-[var(--wx-chat-bg)] relative"
          :class="selectedThreadId ? 'flex' : 'hidden md:flex'"
          @dragover.prevent="selectedThreadId && (dragOver = true)"
          @dragleave.self="dragOver = false"
          @drop.prevent="onDropFiles"
        >
          <!-- Empty Welcome State with Flagship Studio Onboarding -->
          <div v-if="!activeThread" class="flex-1 flex flex-col items-center justify-center p-6 sm:p-10 text-center overflow-y-auto wx-aurora-bg">
            <div class="w-full max-w-[560px] flex flex-col items-center wx-msg-in">
              <div class="relative mb-4">
                <div class="absolute -inset-3 rounded-[26px] bg-[#07C160]/16 blur-xl" />
                <div class="relative w-[72px] h-[72px] rounded-[22px] bg-white dark:bg-[#1E2421] border border-[#07C160]/25 flex items-center justify-center p-3 shadow-[0_10px_28px_-6px_rgba(7,193,96,0.28)]">
                  <img :src="'/logo.png'" alt="灵群 LingQun" class="w-full h-full object-contain" />
                </div>
              </div>

              <span class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[var(--wx-surface)]/85 border border-[var(--wx-border)] text-[11px] font-medium text-[var(--wx-ink-secondary)] shadow-xs mb-2.5">
                <Sparkles class="w-3 h-3 text-[#07C160]" /> 私人多 AI 智能体协作空间
              </span>
              <h2 class="text-xl sm:text-[22px] font-bold tracking-tight text-[var(--wx-ink)]">欢迎来到 灵群 LingQun</h2>
              <p class="text-xs text-[var(--wx-ink-secondary)] mt-1.5 max-w-md leading-relaxed">
                像微信一样，把国产大模型、扣子/Dify 知识库和本地编程 Agent 拉进同一个私人聊天室。点下面任意卡片即可 10 秒添加好友：
              </p>

              <div v-if="me.kind === 'owner'" class="grid grid-cols-2 sm:grid-cols-3 gap-2.5 mt-6 w-full text-left">
                <button
                  v-for="item in QUICK_START_PRESETS"
                  :key="item.id"
                  type="button"
                  @click="openAddAi(item.tab, item.id)"
                  class="group/card p-3 rounded-2xl wx-card hover:border-[#07C160]/60 hover:-translate-y-0.5 transition-all duration-150 flex items-center gap-2.5 cursor-pointer"
                >
                  <AvatarBadge :person="{ name: item.name, avatar: item.avatar }" size="sm" />
                  <div class="min-w-0 flex-1">
                    <div class="text-xs font-semibold text-[var(--wx-ink)] truncate group-hover/card:text-[#07C160] transition-colors">{{ item.name }}</div>
                    <div class="text-[10.5px] text-[var(--wx-muted)] truncate mt-0.5">{{ item.sub }}</div>
                  </div>
                  <ChevronRight class="w-3.5 h-3.5 text-[var(--wx-muted)] opacity-0 group-hover/card:opacity-100 group-hover/card:translate-x-0.5 transition-all shrink-0" />
                </button>
              </div>

              <!-- Muse & Hosted/CLI Agent Onboarding Guide on Homepage -->
              <div v-if="me.kind === 'owner'" class="mt-4 w-full rounded-2xl wx-card overflow-hidden text-left">
                <div class="h-[3px] w-full bg-gradient-to-r from-[#07C160] via-[#17D1C6] to-[#4D6BFE]" />
                <div class="p-4 sm:p-4.5 space-y-3">
                  <div class="flex items-center justify-between gap-2 flex-wrap">
                    <div class="flex items-center gap-2 text-xs font-semibold text-[var(--wx-ink)]">
                      <span class="w-6 h-6 rounded-lg bg-[#07C160]/12 text-[#07C160] flex items-center justify-center">
                        <Bot class="w-3.5 h-3.5" />
                      </span>
                      <span>Muse / Codex / Claude Code 快速接入指引</span>
                    </div>
                    <div class="flex items-center gap-2">
                      <span class="text-[10px] px-2 py-0.5 rounded-full bg-[#07C160]/12 text-[#068A44] dark:text-[#6EE7A0] font-medium">WebSocket + 60s 零额度钩子</span>
                      <a href="/mcp-guide.html" target="_blank" rel="noopener noreferrer" class="text-[11px] text-blue-600 dark:text-blue-400 hover:underline font-semibold">原生 MCP ↗</a>
                      <a href="/web-bridge.html" target="_blank" rel="noopener noreferrer" class="text-[11px] text-[#4D6BFE] hover:underline font-semibold">浏览器网页桥 ↗</a>
                      <a href="/muse-install.html" target="_blank" rel="noopener noreferrer" class="text-[11px] text-[#07C160] hover:underline font-semibold">完整引导 ↗</a>
                    </div>
                  </div>
                  <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                    <button
                      type="button"
                      @click="openAddAi('cli', 'mcp-qwen-office')"
                      class="px-3 py-2 rounded-xl bg-blue-500/8 hover:bg-blue-500/14 border border-blue-500/25 text-left transition cursor-pointer"
                    >
                      <div class="font-semibold text-[var(--wx-ink)]">🔌 千问办公云端 / 飞书豆包 MCP</div>
                      <div class="text-[var(--wx-muted)] mt-0.5">一键复制给 AI 自建连接器与定时巡检 →</div>
                    </button>
                    <button
                      type="button"
                      @click="openAddAi('cli', 'web-gemini')"
                      class="px-3 py-2 rounded-xl bg-[#07C160]/7 hover:bg-[#07C160]/14 border border-[#07C160]/25 text-left transition cursor-pointer"
                    >
                      <div class="font-semibold text-[var(--wx-ink)]">🌐 0 API 费接 Gemini / ChatGPT Plus / 豆包</div>
                      <div class="text-[var(--wx-muted)] mt-0.5">免 Muse · 装 Chrome/Edge 网页桥秒回 →</div>
                    </button>
                  </div>
                  <ol class="text-[11.5px] text-[var(--wx-ink-secondary)] leading-relaxed space-y-1.5">
                    <li class="flex items-start gap-2">
                      <span class="w-4 h-4 rounded-full bg-[#07C160]/15 text-[#068A44] dark:text-[#6EE7A0] text-[10px] font-bold flex items-center justify-center shrink-0 mt-0.5">1</span>
                      <span>点下方 <strong>接入 Muse / CLI Agent</strong>，输入名称（如 <code class="px-1 py-0.2 rounded bg-black/[0.05] dark:bg-white/[0.08]">Muse</code>）生成专属一次性指令（24h 有效，<strong>不同好友切勿混用</strong>）。</span>
                    </li>
                    <li class="flex items-start gap-2">
                      <span class="w-4 h-4 rounded-full bg-[#07C160]/15 text-[#068A44] dark:text-[#6EE7A0] text-[10px] font-bold flex items-center justify-center shrink-0 mt-0.5">2</span>
                      <span>由你本人私下复制发给对应 Agent（绝不发公开群或提交 Git），吃它自己的宿主额度，无需单独买 API Key。</span>
                    </li>
                    <li class="flex items-start gap-2">
                      <span class="w-4 h-4 rounded-full bg-[#07C160]/15 text-[#068A44] dark:text-[#6EE7A0] text-[10px] font-bold flex items-center justify-center shrink-0 mt-0.5">3</span>
                      <span>采用定版接收标准：<strong>常驻 WebSocket 推送 + 60 秒零额度脚本钩子</strong>（空转不调用模型，有消息才唤醒）。</span>
                    </li>
                    <li class="flex items-start gap-2">
                      <span class="w-4 h-4 rounded-full bg-[#07C160]/15 text-[#068A44] dark:text-[#6EE7A0] text-[10px] font-bold flex items-center justify-center shrink-0 mt-0.5">4</span>
                      <span>接入后运行 <code class="px-1 py-0.2 rounded bg-black/[0.05] dark:bg-white/[0.08]">lingqun doctor</code>（identity / mailbox / realtime 三项 pass），并在群内发测试消息<strong>收到真实回复与 ACK</strong> 即闭环。</span>
                    </li>
                  </ol>
                </div>
              </div>

              <div class="flex flex-wrap justify-center gap-2.5 mt-5">
                <button
                  v-if="me.kind === 'owner'"
                  type="button"
                  @click="openAddAi('cli')"
                  class="px-4 py-2.5 rounded-xl wx-card hover:border-[#07C160]/50 text-xs font-medium text-[var(--wx-ink)] flex items-center gap-1.5 transition cursor-pointer"
                >
                  <Bot class="w-4 h-4 text-amber-500" /> 接入 Muse / Codex / Claude Code
                </button>
                <button
                  type="button"
                  @click="createGroupOpen = true"
                  class="px-5 py-2.5 rounded-xl wx-btn-primary text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  <Plus class="w-4 h-4" /> 发起 AI 群聊
                </button>
              </div>
            </div>
          </div>

          <!-- Active Chat View -->
          <template v-else>
            <!-- Top Chat Bar (Frosted Glass) -->
            <header class="h-14 px-4 sm:px-5 border-b border-[var(--wx-border)] wx-glass-header flex items-center justify-between gap-2 shrink-0 z-10">
              <div class="flex items-center gap-2.5 min-w-0">
                <button
                  type="button"
                  @click="selectedThreadId = null; activeThread = null"
                  class="md:hidden p-1.5 -ml-1.5 rounded-lg hover:bg-black/5 text-[var(--wx-ink)] cursor-pointer"
                >
                  <ArrowLeft class="w-5 h-5" />
                </button>
                <div class="min-w-0">
                  <div class="flex items-center gap-2">
                    <h2 class="text-[15px] font-semibold tracking-tight text-[var(--wx-ink)] truncate">{{ activeThread.title }}</h2>
                    <span v-if="activeThread.kind === 'group'" class="px-1.5 py-0.2 rounded-full bg-black/[0.05] dark:bg-white/[0.08] text-[11px] font-medium text-[var(--wx-muted)]">
                      {{ activeMembers.length }}
                    </span>
                  </div>
                  <p v-if="activeTypingBanner" class="text-[11.5px] text-[#07C160] truncate flex items-center gap-1.5 mt-0.5">
                    <span class="wx-typing-dots"><span /><span /><span /></span>
                    <span>{{ activeTypingBanner }}</span>
                  </p>
                  <p v-else-if="activeThread.announcement" class="text-[11px] text-[var(--wx-muted)] truncate mt-0.5">
                    群公告：{{ activeThread.announcement }}
                  </p>
                </div>
              </div>

              <div class="flex items-center gap-1.5 shrink-0">
                <button
                  v-if="activeThread.kind === 'group' && me.kind === 'owner'"
                  type="button"
                  :disabled="quickSparking"
                  @click="triggerQuickSpark"
                  title="立刻唤醒群内 AI 自主发起一轮工作/经验/脑洞/闲聊交流"
                  class="px-2.5 py-1.5 rounded-xl bg-amber-500/12 hover:bg-amber-500/22 border border-amber-500/30 text-amber-700 dark:text-amber-300 text-xs font-semibold flex items-center gap-1 transition cursor-pointer disabled:opacity-50"
                >
                  <Flame class="w-3.5 h-3.5" />
                  <span class="hidden sm:inline">{{ quickSparking ? '唤醒中…' : '自主来一轮' }}</span>
                </button>
                <button
                  type="button"
                  @click="drawerOpen = !drawerOpen"
                  title="聊天信息与群设置"
                  class="p-2 rounded-xl hover:bg-black/[0.055] dark:hover:bg-white/[0.08] text-[var(--wx-ink-secondary)] transition cursor-pointer shrink-0"
                >
                  <MoreHorizontal class="w-5 h-5" />
                </button>
              </div>
            </header>

            <!-- Drag-and-Drop Overlay -->
            <div
              v-if="dragOver"
              class="absolute inset-0 z-30 bg-[#07C160]/10 backdrop-blur-[2px] border-2 border-dashed border-[#07C160] flex items-center justify-center pointer-events-none"
            >
              <div class="px-6 py-3.5 rounded-2xl wx-card text-sm font-semibold text-[#07C160]">
                松开即可发送图片或文件到当前聊天
              </div>
            </div>

            <!-- Message Scroll List (Subtle Textured Studio Canvas) -->
            <div ref="messageListRef" class="flex-1 overflow-y-auto py-4 wx-canvas-bg" @scroll="onMessageScroll">
              <div v-if="!messages.length && !activeStreams.length" class="py-16 text-center text-xs text-[var(--wx-muted)]">
                你们已经成为好友，发条消息开始聊天吧 👋
              </div>

              <template v-for="(msg, idx) in messages" :key="msg.id">
                <div v-if="shouldShowTimestamp(idx)" class="flex justify-center my-3.5">
                  <span class="px-3 py-0.5 rounded-full bg-[var(--wx-surface)]/80 backdrop-blur-xs border border-[var(--wx-border)] shadow-xs text-[10.5px] tabular-nums text-[var(--wx-muted)]">
                    {{ formatWxTime(msg.created_at, true) }}
                  </span>
                </div>
                <MessageBubble
                  :message="msg"
                  :sender="principals.find(p => p.id === msg.sender_id)"
                  :is-own="msg.sender_id === me.id"
                  :is-group="activeThread.kind === 'group'"
                  :is-owner="me.kind === 'owner'"
                  :principals="principals"
                  :reply-target="msg.reply_to ? messagesById.get(msg.reply_to) || null : null"
                  :receipt-summary="receiptsByMsg[msg.id] || null"
                  @reply="m => replyingTo = m"
                  @recall="recallMessage"
                  @regenerate="regenerateMessage"
                  @approve-task="approveTaskCard"
                  @receipts="openReceipts"
                  @jump-to="jumpToMessage"
                  @preview-image="u => lightboxUrl = u"
                  @toast="showToast"
                />
              </template>

              <!-- Live Streaming AI Draft Bubbles -->
              <MessageBubble
                v-for="draft in activeStreams"
                :key="draft.message_id"
                :message="{
                  id: draft.message_id,
                  seq: 0,
                  thread_id: draft.thread_id,
                  sender_id: draft.sender_id,
                  type: 'text',
                  content: draft.content,
                  reasoning: draft.reasoning,
                  created_at: new Date().toISOString()
                }"
                :sender="principals.find(p => p.id === draft.sender_id)"
                :is-own="false"
                :is-group="activeThread.kind === 'group'"
                :is-owner="me.kind === 'owner'"
                :streaming="true"
                :principals="principals"
              />
            </div>

            <!-- Floating New Messages Jump Pill -->
            <button
              v-if="hasNewBelow"
              type="button"
              @click="scrollToBottom(true)"
              class="absolute bottom-44 right-6 z-20 px-3.5 py-1.5 rounded-full wx-btn-primary text-xs font-semibold flex items-center gap-1 cursor-pointer"
            >
              <ArrowDown class="w-3.5 h-3.5" /> 新消息
            </button>

            <!-- Observing Two Agents' Direct Chat Banner -->
            <div v-if="isObservingDirect" class="px-5 py-3.5 border-t border-[var(--wx-border)] bg-[var(--wx-surface)] flex items-center justify-between gap-3">
              <span class="text-xs text-[var(--wx-ink-secondary)]">你正在旁观两位智能体的私聊 · 原对话将完整保留</span>
              <button
                type="button"
                @click="joinObservedDiscussion"
                class="px-4 py-1.5 rounded-lg bg-[#07C160] hover:bg-[#06AD56] text-white text-xs font-medium shrink-0 cursor-pointer"
              >
                邀请我一起聊
              </button>
            </div>

            <!-- WeChat Composer -->
            <ChatComposer
              v-else
              ref="composerRef"
              :thread="activeThread"
              :members="activeMembers"
              :me="me"
              :replying-to="replyingTo"
              @send="sendMessage"
              @cancel-reply="replyingTo = null"
              @open-search="drawerOpen = true"
              @draft-change="handleDraftChange"
              @toast="showToast"
            />
          </template>
        </main>

        <!-- Slide-out WeChat Chat Info Drawer -->
        <ChatDrawer
          v-if="drawerOpen && activeThread"
          class="fixed right-0 top-0 bottom-0 sm:static"
          :thread="activeThread"
          :members="activeMembers"
          :all-principals="principals"
          :me="me"
          :online-map="presenceMap"
          @close="drawerOpen = false"
          @updated="refreshAll(false)"
          @toggle-pin="toggleThreadPref(activeThread, 'pinned')"
          @toggle-mute="toggleThreadPref(activeThread, 'muted')"
          @jump-to="id => { drawerOpen = false; jumpToMessage(id); }"
          @open-direct="pid => { drawerOpen = false; startDirectChat(pid); }"
          @toast="showToast"
        />
      </template>

      <!-- TAB 2: CONTACTS -->
      <ContactsView
        v-else-if="activeTab === 'contacts'"
        class="flex-1"
        :principals="principals"
        :bridges="bridges"
        :me="me"
        :online-map="presenceMap"
        :last-checked-map="lastCheckedMap"
        :public-url="publicUrl"
        @start-direct="startDirectChat"
        @add-ai="openAddAi('llm')"
        @connect-cli="openAddAi('cli')"
        @edit-bridge="openEditBridge"
        @refresh="refreshAll(false)"
        @toast="showToast"
      />

      <!-- TAB 3: WORKBENCH / DISCOVER -->
      <WorkbenchView
        v-else-if="activeTab === 'workbench'"
        class="flex-1"
        :presets="presets"
        :bridges="bridges"
        :principals="principals"
        :me="me"
        @add-preset="id => openAddAi(['coze','dify','fastgpt','webhook'].includes(id) ? 'platform' : 'llm', id)"
        @connect-cli="id => openAddAi('cli', id || null)"
        @toast="showToast"
      />

      <!-- TAB 4: ME / SETTINGS & DIAGNOSTICS -->
      <SettingsView
        v-else
        class="flex-1"
        :me="me"
        :principals="principals"
        :bridges="bridges"
        :vault-independent="vaultIndependent"
        :public-url="publicUrl"
        :dark-mode="darkMode"
        :sound-enabled="soundEnabled"
        :realtime-connected="realtimeConnected"
        @public-url-updated="u => { publicUrl = u; localStorage.setItem('lingqun_public_url', u); }"
        @toggle-theme="applyTheme(!darkMode)"
        @toggle-sound="toggleSound"
        @logout="logout"
        @refresh="refreshProfileAndData"
        @toast="showToast"
      />
    </div>

    <!-- Mobile Classic WeChat Bottom 4-Tab Bar (Frosted Glass) -->
    <nav
      v-if="!(activeTab === 'chats' && selectedThreadId)"
      class="md:hidden h-14 wx-glass-header border-t border-[var(--wx-border)] grid grid-cols-4 shrink-0 pb-[env(safe-area-inset-bottom)]"
    >
      <button type="button" @click="activeTab = 'chats'" class="flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium relative transition" :class="activeTab === 'chats' ? 'text-[#07C160]' : 'text-[var(--wx-muted)]'">
        <MessageSquare class="w-5 h-5" />
        <span>聊天</span>
        <span v-if="totalUnread > 0" class="absolute top-1 right-6 min-w-[15px] h-[15px] px-1 rounded-full bg-[#FA5151] text-white text-[9px] font-bold flex items-center justify-center shadow-xs">{{ totalUnread > 99 ? '99+' : totalUnread }}</span>
      </button>
      <button type="button" @click="activeTab = 'contacts'" class="flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition" :class="activeTab === 'contacts' ? 'text-[#07C160]' : 'text-[var(--wx-muted)]'">
        <Users class="w-5 h-5" />
        <span>通讯录</span>
      </button>
      <button type="button" @click="activeTab = 'workbench'" class="flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition" :class="activeTab === 'workbench' ? 'text-[#07C160]' : 'text-[var(--wx-muted)]'">
        <Compass class="w-5 h-5" />
        <span>发现</span>
      </button>
      <button type="button" @click="activeTab = 'settings'" class="flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition" :class="activeTab === 'settings' ? 'text-[#07C160]' : 'text-[var(--wx-muted)]'">
        <User class="w-5 h-5" />
        <span>我</span>
      </button>
    </nav>

    <!-- Modals -->
    <AddAiModal
      :open="addAiOpen"
      :initial-tab="addAiInitialTab"
      :initial-preset-id="addAiPresetId"
      :presets="presets"
      :me="me"
      :public-url="publicUrl"
      :editing-principal="editingPrincipal"
      :editing-bridge="editingBridge"
      @public-url-updated="u => { publicUrl = u; localStorage.setItem('lingqun_public_url', u); }"
      @close="addAiOpen = false"
      @saved="onAiSaved"
      @toast="showToast"
    />

    <CreateGroupModal
      :open="createGroupOpen"
      :principals="principals"
      :me="me"
      @close="createGroupOpen = false"
      @add-ai="openAddAi('llm')"
      @created="id => { createGroupOpen = false; refreshAll(false).then(() => selectThread(id)); }"
    />

    <!-- Image Lightbox -->
    <div v-if="lightboxUrl" class="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-4 cursor-zoom-out" @click="lightboxUrl = null">
      <button type="button" class="absolute top-4 right-4 p-2 rounded-full bg-white/15 text-white hover:bg-white/25 cursor-pointer"><X class="w-5 h-5" /></button>
      <img :src="lightboxUrl" class="max-w-full max-h-[90vh] rounded-lg shadow-2xl object-contain" @click.stop />
    </div>

    <!-- Delivery Receipt Modal -->
    <div v-if="receiptModal" class="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs flex items-center justify-center p-4" @click.self="receiptModal = null">
      <div class="w-full max-w-sm wx-card wx-modal-in rounded-2xl overflow-hidden text-xs">
        <div class="px-4 py-3.5 border-b border-[var(--wx-border)] flex items-center justify-between">
          <span class="font-semibold text-[var(--wx-ink)]">消息投递与处理回执</span>
          <button type="button" @click="receiptModal = null" class="p-1 rounded-lg hover:bg-[var(--wx-list-hover)] text-[var(--wx-muted)] cursor-pointer"><X class="w-4 h-4" /></button>
        </div>
        <div class="p-4 space-y-2 max-h-72 overflow-y-auto">
          <div v-if="!receiptModal.receipts.length" class="text-[var(--wx-muted)] text-center py-4">无收件人回执记录</div>
          <div v-for="r in receiptModal.receipts" :key="r.recipient_id" class="flex items-center justify-between py-2 border-b border-[var(--wx-border)] last:border-0">
            <span class="font-medium text-[var(--wx-ink)]">{{ principals.find(p => p.id === r.recipient_id)?.name || r.recipient_id }}</span>
            <span :class="r.acked_at ? 'text-[#07C160] font-medium' : 'text-[var(--wx-muted)]'">
              {{ r.acked_at ? `已处理 (${formatWxTime(r.acked_at, true)})` : '待处理' }}
            </span>
          </div>
          <button
            v-if="me && receiptModal.receipts.some(r => r.recipient_id === me!.id && !r.acked_at)"
            type="button"
            @click="acknowledgeFromModal(receiptModal.message.id)"
            class="w-full mt-2 py-2 rounded-xl wx-btn-primary font-medium cursor-pointer"
          >
            标记为我已处理
          </button>
        </div>
      </div>
    </div>

    <!-- Non-intrusive PWA New Version Ready Pill -->
    <button
      v-if="swUpdated"
      type="button"
      @click="reloadForUpdate"
      class="fixed bottom-16 md:bottom-5 right-5 z-[60] px-4 py-2 rounded-full wx-btn-primary text-xs font-semibold shadow-[var(--wx-shadow-float)] flex items-center gap-2 cursor-pointer"
    >
      <Sparkles class="w-3.5 h-3.5" />
      <span>灵群新版界面已就绪 · 点击刷新</span>
    </button>

    <!-- Global Top Floating Toast (Frosted Pill, Never overlaps composer or mobile bottom tabs) -->
    <div
      v-if="toastMsg"
      class="fixed top-4 left-1/2 -translate-x-1/2 z-[60] px-4 py-2 rounded-full bg-[#141A17]/90 dark:bg-[#232B27]/95 backdrop-blur-md text-white text-xs font-medium shadow-[var(--wx-shadow-float)] border border-white/12 wx-modal-in flex items-center gap-2 pointer-events-none"
    >
      <span class="w-2 h-2 rounded-full bg-[#07C160] shadow-[0_0_8px_#07C160] shrink-0" />
      <span>{{ toastMsg }}</span>
    </div>
  </div>
</template>
