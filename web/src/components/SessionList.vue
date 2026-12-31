<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted } from 'vue';
import type { PairingItem, Principal, Thread, TypingState } from '../types';
import { api } from '../api';
import { formatWxTime } from '../utils';
import GroupAvatar from './GroupAvatar.vue';
import { BellOff, Bot, Check, Pin, Plus, Search, Terminal, Users, X } from 'lucide-vue-next';

const props = defineProps<{
  threads: Thread[];
  principals: Principal[];
  me: Principal;
  selectedId: string | null;
  onlineMap: Record<string, boolean | null>;
  typingByThread: Record<string, TypingState[]>;
  pairings: PairingItem[];
  realtimeConnected: boolean;
}>();

const emit = defineEmits<{
  (e: 'select', threadId: string, highlightMessageId?: string): void;
  (e: 'create-group'): void;
  (e: 'add-ai'): void;
  (e: 'connect-cli'): void;
  (e: 'toggle-pin', thread: Thread): void;
  (e: 'toggle-mute', thread: Thread): void;
  (e: 'toggle-archive', thread: Thread): void;
  (e: 'approve-pairing', item: PairingItem): void;
  (e: 'reject-pairing', item: PairingItem): void;
}>();

const search = ref('');
const searchInputRef = ref<HTMLInputElement | null>(null);
const globalHits = ref<{ id: string; thread_id: string; thread_title: string; sender_name: string; content: unknown; created_at: string }[]>([]);
const searchingGlobal = ref(false);
let searchTimer: ReturnType<typeof setTimeout> | null = null;

watch(search, (val) => {
  if (searchTimer) clearTimeout(searchTimer);
  const q = val.trim();
  if (!q) { globalHits.value = []; searchingGlobal.value = false; return; }
  searchingGlobal.value = true;
  searchTimer = setTimeout(async () => {
    try {
      const res = await api<{ items: typeof globalHits.value }>(`/search?q=${encodeURIComponent(q)}`);
      if (search.value.trim() === q) globalHits.value = res.items.slice(0, 15);
    } catch { globalHits.value = []; }
    finally { searchingGlobal.value = false; }
  }, 260);
});
const showPlusMenu = ref(false);
const showArchived = ref(false);
const contextMenu = ref<{ x: number; y: number; thread: Thread } | null>(null);

const nameOf = (id: string) => props.principals.find(p => p.id === id)?.name || id;

const sortedThreads = computed(() => {
  const q = search.value.trim().toLowerCase();
  return [...props.threads]
    .filter(t => (showArchived.value ? true : !t.archived))
    .filter(t => {
      if (!q) return true;
      if (t.title.toLowerCase().includes(q)) return true;
      return (t.participants || []).some(p => p.name.toLowerCase().includes(q));
    })
    .sort((a, b) => {
      const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
      if (pinDiff) return pinDiff;
      const seqDiff = (b.last_message_seq ?? 0) - (a.last_message_seq ?? 0);
      if (seqDiff) return seqDiff;
      return b.created_at.localeCompare(a.created_at);
    });
});

const pendingPairings = computed(() => props.pairings.filter(p => p.status === 'pending'));

function activeTypingText(threadId: string): string | null {
  const list = (props.typingByThread[threadId] || []).filter(t => t.state !== 'idle');
  if (!list.length) return null;
  const first = list[0];
  return first.detail || `${nameOf(first.principal_id)} 正在思考…`;
}

function previewText(thread: Thread): string {
  const last = thread.last_message;
  if (!last) return '点击开始对话';
  if (last.status === 'recalled') return `${nameOf(last.sender_id)} 撤回了一条消息`;
  let body: string;
  if (last.kind === 'image') body = '[图片]';
  else if (last.kind === 'file') body = '[文件]';
  else if (last.type === 'artifact') body = `[交付物] ${(last.content as { name?: string })?.name || '链接'}`;
  else if (last.type === 'json') {
    const obj = last.content && typeof last.content === 'object' ? (last.content as Record<string, unknown>) : null;
    body = obj?.card_type === 'task' && typeof obj.title === 'string' ? `[任务进度卡] ${obj.title}` : '[结构化数据]';
  }
  else body = typeof last.content === 'string'
    ? last.content
        .replace(/```[\s\S]*?```/g, '[代码]')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[*_~`#>]+/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    : JSON.stringify(last.content);

  if (thread.kind === 'group' && last.kind !== 'system') {
    return `${nameOf(last.sender_id)}: ${body}`;
  }
  return body;
}

function hasMentionToMe(thread: Thread): boolean {
  if (!thread.unread_count || !thread.last_message?.mentions) return false;
  return thread.last_message.mentions.includes(props.me.id);
}

function openContextMenu(e: MouseEvent, thread: Thread) {
  e.preventDefault();
  contextMenu.value = { x: Math.min(e.clientX, window.innerWidth - 165), y: Math.min(e.clientY, window.innerHeight - 140), thread };
}

function closePopups() {
  showPlusMenu.value = false;
  contextMenu.value = null;
}

onMounted(() => window.addEventListener('click', closePopups));
onUnmounted(() => window.removeEventListener('click', closePopups));

defineExpose({ focusSearch: () => searchInputRef.value?.focus() });
</script>

<template>
  <aside class="h-full flex flex-col bg-[var(--wx-list-bg)] border-r border-[var(--wx-border)] select-none">
    <!-- Top Search + WeChat '+' Action Bar -->
    <div class="h-14 px-3 flex items-center gap-2 border-b border-[var(--wx-border)] shrink-0">
      <div class="relative flex-1">
        <Search class="w-3.5 h-3.5 text-[var(--wx-muted)] absolute left-2.5 top-2.5 pointer-events-none" />
        <input
          ref="searchInputRef"
          v-model="search"
          type="search"
          placeholder="搜索聊天或智能体 (Ctrl+K)"
          class="w-full h-8.5 pl-8 pr-2.5 rounded-lg bg-black/[0.045] dark:bg-white/[0.06] border border-transparent text-xs text-[var(--wx-ink)] placeholder:text-[var(--wx-muted)] focus:outline-none focus:bg-[var(--wx-surface)] focus:border-[#07C160]/45 focus:ring-2 focus:ring-[#07C160]/15 transition"
        />
      </div>
      <div class="relative" @click.stop>
        <button
          type="button"
          @click="showPlusMenu = !showPlusMenu"
          title="新建聊天或添加 AI"
          class="w-8.5 h-8.5 rounded-lg bg-black/[0.045] dark:bg-white/[0.06] hover:bg-[#07C160]/14 hover:text-[#07C160] flex items-center justify-center text-[var(--wx-ink-secondary)] transition cursor-pointer"
        >
          <Plus class="w-4 h-4" />
        </button>
        <div
          v-if="showPlusMenu"
          class="absolute right-0 top-10.5 w-52 py-1.5 rounded-xl bg-[var(--wx-surface)] shadow-[var(--wx-shadow-float)] border border-[var(--wx-border)] wx-modal-in z-40 text-xs"
        >
          <button
            type="button"
            @click="showPlusMenu = false; emit('create-group')"
            class="w-full px-3.5 py-2.5 flex items-center gap-2.5 hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink)] cursor-pointer"
          >
            <Users class="w-4 h-4 text-[#07C160]" /> 发起群聊
          </button>
          <button
            v-if="me.kind === 'owner'"
            type="button"
            @click="showPlusMenu = false; emit('add-ai')"
            class="w-full px-3.5 py-2.5 flex items-center gap-2.5 hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink)] cursor-pointer"
          >
            <Bot class="w-4 h-4 text-[#4D6BFE]" /> 添加大模型 API 好友
          </button>
          <button
            v-if="me.kind === 'owner'"
            type="button"
            @click="showPlusMenu = false; emit('connect-cli')"
            class="w-full px-3.5 py-2.5 flex items-center gap-2.5 hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink)] text-left cursor-pointer"
          >
            <Terminal class="w-4 h-4 text-amber-500 shrink-0" />
            <span class="leading-tight">
              <span class="block">MCP / 网页桥 / Muse</span>
              <span class="block text-[10px] text-[var(--wx-muted)]">千问 · 豆包 · Gemini · GPT</span>
            </span>
          </button>
        </div>
      </div>
    </div>

    <!-- Pending Pairing Approvals -->
    <div v-if="me.kind === 'owner' && pendingPairings.length" class="p-2.5 bg-[#07C160]/10 border-b border-[var(--wx-border)] space-y-2">
      <div class="text-[11px] font-semibold text-[#068A44] dark:text-[#4AE08C]">新智能体配对请求 ({{ pendingPairings.length }})</div>
      <div
        v-for="item in pendingPairings"
        :key="item.id"
        class="p-2 rounded-lg bg-[var(--wx-surface)] border border-[var(--wx-border)] flex items-center justify-between gap-2 text-xs"
      >
        <div class="min-w-0">
          <div class="font-medium truncate text-[var(--wx-ink)]">{{ item.name }}</div>
          <div class="text-[11px] text-[var(--wx-muted)] font-mono">核对码 {{ item.verification_code }}</div>
        </div>
        <div class="flex items-center gap-1 shrink-0">
          <button
            type="button"
            @click="emit('approve-pairing', item)"
            class="p-1.5 rounded bg-[#07C160] hover:bg-[#06AD56] text-white cursor-pointer"
            title="允许连接"
          >
            <Check class="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            @click="emit('reject-pairing', item)"
            class="p-1.5 rounded bg-gray-200 dark:bg-gray-700 hover:bg-red-500 hover:text-white text-[var(--wx-ink-secondary)] cursor-pointer"
            title="拒绝"
          >
            <X class="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>

    <!-- Session Items & Global Message Search Results -->
    <div class="flex-1 overflow-y-auto py-1.5">
      <div v-if="search.trim() && (globalHits.length || searchingGlobal)" class="border-b border-[var(--wx-border)] pb-1.5 mb-1">
        <div class="px-3.5 pt-2 pb-1 text-[11px] font-medium text-[var(--wx-muted)]">
          {{ searchingGlobal ? '正在搜索全部聊天记录…' : `聊天记录匹配 (${globalHits.length})` }}
        </div>
        <button
          v-for="hit in globalHits"
          :key="hit.id"
          type="button"
          @click="emit('select', hit.thread_id, hit.id); search = ''"
          class="w-[calc(100%-16px)] mx-2 px-2.5 py-2 rounded-xl text-left hover:bg-[var(--wx-list-hover)] space-y-0.5 transition cursor-pointer"
        >
          <div class="flex items-center justify-between text-[11px]">
            <span class="font-medium text-[var(--wx-ink)] truncate">{{ hit.thread_title }}</span>
            <span class="text-[var(--wx-muted)] shrink-0 ml-2">{{ formatWxTime(hit.created_at) }}</span>
          </div>
          <div class="text-[11.5px] text-[var(--wx-muted)] truncate">
            {{ hit.sender_name }}: {{ typeof hit.content === 'string' ? hit.content : JSON.stringify(hit.content) }}
          </div>
        </button>
      </div>

      <div v-if="!sortedThreads.length && !globalHits.length" class="px-5 py-12 text-center space-y-3">
        <p class="text-xs text-[var(--wx-muted)]">{{ search ? '没有找到匹配的会话' : '还没有聊天会话' }}</p>
        <button
          v-if="!search && me.kind === 'owner'"
          type="button"
          @click="emit('add-ai')"
          class="px-4 py-2 rounded-xl wx-btn-primary text-xs font-medium cursor-pointer"
        >
          + 添加第一个 AI 好友
        </button>
      </div>

      <button
        v-for="thread in sortedThreads"
        :key="thread.id"
        type="button"
        @click="emit('select', thread.id)"
        @contextmenu="openContextMenu($event, thread)"
        class="w-[calc(100%-16px)] mx-2 my-0.5 px-2.5 py-2.5 rounded-xl flex items-center gap-3 text-left transition-all duration-150 relative cursor-pointer"
        :class="[
          thread.id === selectedId
            ? 'bg-[var(--wx-list-selected)] shadow-[var(--wx-shadow-xs)] ring-1 ring-[var(--wx-list-selected-ring)]'
            : thread.pinned
              ? 'bg-[var(--wx-list-pinned)]/75 hover:bg-[var(--wx-list-hover)]'
              : 'hover:bg-[var(--wx-list-hover)]'
        ]"
      >
        <!-- Avatar + Unread Badge -->
        <div class="relative shrink-0">
          <GroupAvatar :thread="thread" :me-id="me.id" :online-map="onlineMap" size="md" />
          <span
            v-if="(thread.unread_count ?? 0) > 0 && thread.id !== selectedId && !thread.muted"
            class="absolute -top-1.5 -right-1.5 min-w-[17px] h-[17px] px-1 rounded-full bg-[#FA5151] text-white text-[10px] font-semibold flex items-center justify-center leading-none shadow-sm"
          >
            {{ (thread.unread_count ?? 0) > 99 ? '99+' : thread.unread_count }}
          </span>
          <span
            v-else-if="(thread.unread_count ?? 0) > 0 && thread.id !== selectedId && thread.muted"
            class="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-[#FA5151] border border-[var(--wx-list-bg)]"
          />
        </div>

        <!-- Title + Preview -->
        <div class="flex-1 min-w-0">
          <div class="flex items-center justify-between gap-1.5">
            <div class="flex items-center gap-1 min-w-0">
              <span class="text-[13.5px] font-medium text-[var(--wx-ink)] truncate">{{ thread.title }}</span>
              <span v-if="thread.kind === 'group'" class="text-[11px] text-[var(--wx-muted)] shrink-0">
                ({{ thread.participants?.length || 0 }})
              </span>
            </div>
            <span class="text-[11px] text-[var(--wx-muted)] shrink-0 tabular-nums">
              {{ formatWxTime(thread.last_message?.created_at || thread.created_at) }}
            </span>
          </div>

          <div class="flex items-center justify-between gap-1.5 mt-1">
            <p class="text-[12px] truncate text-[var(--wx-muted)]">
              <span v-if="activeTypingText(thread.id)" class="text-[#07C160] font-medium">
                [{{ activeTypingText(thread.id) }}]
              </span>
              <template v-else>
                <span v-if="thread.draft_text && thread.id !== selectedId" class="text-[#FA5151] mr-1">[草稿]</span>
                <span v-else-if="hasMentionToMe(thread) && thread.id !== selectedId" class="text-[#FA5151] mr-1">[有人@我]</span>
                <span>{{ thread.draft_text && thread.id !== selectedId ? thread.draft_text : previewText(thread) }}</span>
              </template>
            </p>
            <div class="flex items-center gap-1 shrink-0 text-[var(--wx-muted)]">
              <Pin v-if="thread.pinned" class="w-3 h-3 opacity-60" />
              <BellOff v-if="thread.muted" class="w-3 h-3 opacity-60" />
            </div>
          </div>
        </div>
      </button>
    </div>

    <!-- Compact Connection Status Footer -->
    <div class="h-9 px-3.5 border-t border-[var(--wx-border)] flex items-center justify-between text-[11px] text-[var(--wx-muted)] shrink-0 bg-[var(--wx-surface-subtle)]/60">
      <div class="flex items-center gap-2">
        <span class="relative flex h-2 w-2">
          <span v-if="realtimeConnected" class="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#07C160] opacity-50" />
          <span class="relative inline-flex rounded-full h-2 w-2" :class="realtimeConnected ? 'bg-[#07C160]' : 'bg-amber-400'" />
        </span>
        <span>{{ realtimeConnected ? '实时通道已连接' : '轮询同步中' }}</span>
      </div>
      <label class="flex items-center gap-1.5 cursor-pointer hover:text-[var(--wx-ink)] transition">
        <input v-model="showArchived" type="checkbox" class="accent-[#07C160] w-3 h-3 rounded" />
        <span>已归档</span>
      </label>
    </div>

    <!-- Right-Click Context Menu -->
    <Teleport to="body">
      <div
        v-if="contextMenu"
        :style="{ left: contextMenu.x + 'px', top: contextMenu.y + 'px' }"
        class="fixed z-[70] w-40 py-1.5 rounded-xl bg-[var(--wx-surface)] shadow-[var(--wx-shadow-float)] border border-[var(--wx-border)] wx-modal-in text-xs"
        @click.stop
      >
        <button
          type="button"
          @click="emit('toggle-pin', contextMenu.thread); contextMenu = null"
          class="w-full px-3.5 py-2 text-left hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink)] cursor-pointer"
        >
          {{ contextMenu.thread.pinned ? '取消置顶' : '置顶聊天' }}
        </button>
        <button
          type="button"
          @click="emit('toggle-mute', contextMenu.thread); contextMenu = null"
          class="w-full px-3.5 py-2 text-left hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink)] cursor-pointer"
        >
          {{ contextMenu.thread.muted ? '开启消息提醒' : '消息免打扰' }}
        </button>
        <button
          type="button"
          @click="emit('toggle-archive', contextMenu.thread); contextMenu = null"
          class="w-full px-3.5 py-2 text-left hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink)] cursor-pointer"
        >
          {{ contextMenu.thread.archived ? '移出归档' : '归档会话' }}
        </button>
      </div>
    </Teleport>
  </aside>
</template>
