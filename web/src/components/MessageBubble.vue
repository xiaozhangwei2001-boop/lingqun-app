<script setup lang="ts">
import { computed, ref, onMounted, onUnmounted } from 'vue';
import type { Message, Principal } from '../types';
import { renderMessageMarkdown } from '../markdown';
import { copyToClipboard, formatFileSize } from '../utils';
import AvatarBadge from './AvatarBadge.vue';
import { BrainCircuit, CheckCircle2, ChevronDown, ChevronRight, ClipboardList, Copy, Download, ExternalLink, FileText, Info, RefreshCw, Reply, Undo2 } from 'lucide-vue-next';

const props = defineProps<{
  message: Message;
  sender?: Principal | null;
  isOwn: boolean;
  isGroup: boolean;
  isOwner: boolean;
  streaming?: boolean;
  principals: Principal[];
  replyTarget?: Message | null;
  receiptSummary?: { total: number; processed: number } | null;
}>();

const emit = defineEmits<{
  (e: 'reply', message: Message): void;
  (e: 'recall', message: Message): void;
  (e: 'regenerate', message: Message): void;
  (e: 'approve-task', message: Message, title: string): void;
  (e: 'receipts', message: Message): void;
  (e: 'jump-to', messageId: string): void;
  (e: 'preview-image', url: string): void;
  (e: 'toast', text: string): void;
}>();

interface TaskCardData {
  card_type: 'task';
  title: string;
  status?: 'queued' | 'working' | 'reviewing' | 'blocked' | 'done' | 'cancelled';
  assignee?: string;
  summary?: string;
  task_id?: string;
}

const taskCard = computed<TaskCardData | null>(() => {
  if (props.message.type !== 'json' || !props.message.content || typeof props.message.content !== 'object') return null;
  const c = props.message.content as Record<string, unknown>;
  if (c.card_type !== 'task' || typeof c.title !== 'string') return null;
  return c as unknown as TaskCardData;
});

const taskStatusMeta = computed(() => {
  const s = taskCard.value?.status || 'queued';
  const map: Record<string, { label: string; cls: string; bar: string }> = {
    queued: { label: '准备中', cls: 'bg-gray-500/12 text-gray-600 dark:text-gray-300', bar: 'bg-gray-400' },
    working: { label: '进行中', cls: 'bg-blue-500/14 text-blue-600 dark:text-blue-400', bar: 'bg-blue-500' },
    reviewing: { label: '待验收', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300', bar: 'bg-amber-500' },
    blocked: { label: '已阻塞', cls: 'bg-red-500/14 text-red-600 dark:text-red-400', bar: 'bg-red-500' },
    done: { label: '已完成', cls: 'bg-[#07C160]/15 text-[#068A44] dark:text-[#6EE7A0]', bar: 'bg-[#07C160]' },
    cancelled: { label: '已取消', cls: 'bg-gray-500/12 text-gray-500', bar: 'bg-gray-400' }
  };
  return map[s] || map.queued;
});

const showReasoning = ref(Boolean(props.streaming));
const showRawJson = ref(false);
const mobileActionsOpen = ref(false);
const ctxMenu = ref<{ x: number; y: number } | null>(null);

const canRegenerate = computed(() => Boolean(!props.isOwn && props.sender?.bridge_adapter && props.sender?.active));

function openCtx(e: MouseEvent) {
  if (props.streaming) return;
  e.preventDefault();
  ctxMenu.value = { x: Math.min(e.clientX, window.innerWidth - 150), y: Math.min(e.clientY, window.innerHeight - 190) };
}
function closeCtx() { ctxMenu.value = null; }
onMounted(() => window.addEventListener('click', closeCtx));
onUnmounted(() => window.removeEventListener('click', closeCtx));

const senderName = computed(() => props.sender?.name || props.message.sender_id);
const modelBadge = computed(() => {
  if (props.sender?.kind !== 'agent') return '';
  if (props.sender.bridge_model) return props.sender.bridge_model.split('/').pop() || '';
  return 'AI';
});

const mentionNames = computed(() => {
  if (!props.message.mentions?.length) return [];
  return props.principals.filter(p => props.message.mentions!.includes(p.id)).map(p => p.name);
});

const renderedHtml = computed(() => {
  if (props.message.type !== 'text') return '';
  return renderMessageMarkdown(String(props.message.content || ''), mentionNames.value);
});

const imageAttachments = computed(() => (props.message.attachments || []).filter(a => a.mime_type.startsWith('image/')));
const fileAttachments = computed(() => (props.message.attachments || []).filter(a => !a.mime_type.startsWith('image/')));

const replySenderName = computed(() => {
  if (!props.replyTarget) return '';
  return props.principals.find(p => p.id === props.replyTarget!.sender_id)?.name || props.replyTarget.sender_id;
});

const replyExcerpt = computed(() => {
  if (!props.replyTarget) return '原消息已不可见';
  if (props.replyTarget.status === 'recalled') return '该消息已撤回';
  if (props.replyTarget.type === 'json' && props.replyTarget.content && typeof props.replyTarget.content === 'object') {
    const c = props.replyTarget.content as Record<string, unknown>;
    if (c.card_type === 'task' && typeof c.title === 'string') return `[任务进度卡] ${c.title}`;
  }
  return typeof props.replyTarget.content === 'string'
    ? props.replyTarget.content.slice(0, 80)
    : JSON.stringify(props.replyTarget.content).slice(0, 80);
});

const isImageOnlyPlaceholder = computed(() => {
  if (!imageAttachments.value.length || props.message.type !== 'text') return false;
  const text = String(props.message.content || '').trim();
  return /^\[图片\]\s/.test(text) && text.split('\n').length === 1;
});

async function handleBubbleClick(e: MouseEvent) {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  const copyBtn = target.closest<HTMLButtonElement>('[data-copy-code]');
  if (copyBtn?.dataset.copyCode) {
    const code = decodeURIComponent(copyBtn.dataset.copyCode);
    await copyToClipboard(code);
    copyBtn.textContent = '已复制';
    setTimeout(() => { copyBtn.textContent = '复制'; }, 1600);
    return;
  }
  if (target.tagName === 'IMG' && (target as HTMLImageElement).src) {
    emit('preview-image', (target as HTMLImageElement).src);
    return;
  }
  if (target.closest('a, button')) return;
  if (window.getSelection()?.toString()) return;
  mobileActionsOpen.value = !mobileActionsOpen.value;
}

async function copyMessage() {
  const text = typeof props.message.content === 'string'
    ? props.message.content
    : JSON.stringify(props.message.content, null, 2);
  if (await copyToClipboard(text)) emit('toast', '已复制到剪贴板');
}
</script>

<template>
  <!-- System / Recalled Grey Pill Notice -->
  <div v-if="message.kind === 'system' || message.status === 'recalled'" class="flex justify-center my-3 px-4 wx-msg-in">
    <span class="px-3 py-1 rounded-full bg-black/[0.045] dark:bg-white/[0.07] border border-[var(--wx-border)] text-[11px] text-[var(--wx-muted)] text-center max-w-[85%]">
      {{ message.status === 'recalled' ? `${isOwn ? '你' : senderName} 撤回了一条消息` : String(message.content) }}
    </span>
  </div>

  <!-- Standard Left/Right WeChat Message Row -->
  <div
    v-else
    :data-message-id="message.id"
    class="group wx-msg-in flex items-start gap-2.5 px-4 sm:px-6 my-3.5"
    :class="isOwn ? 'flex-row-reverse' : 'flex-row'"
  >
    <AvatarBadge :person="sender || { id: message.sender_id, name: senderName }" size="md" class="mt-0.5" />

    <div class="flex flex-col max-w-[78%] sm:max-w-[70%] min-w-0" :class="isOwn ? 'items-end' : 'items-start'">
      <!-- Sender Name + Model Badge (always shown in groups or for agents) -->
      <div v-if="!isOwn && (isGroup || sender?.kind === 'agent')" class="flex items-center gap-1.5 mb-1.5 px-0.5">
        <span class="text-[11.5px] text-[var(--wx-ink-secondary)] font-medium">{{ senderName }}</span>
        <span
          v-if="modelBadge"
          class="text-[10px] font-mono px-1.5 py-0.2 rounded-md bg-black/[0.045] dark:bg-white/[0.08] border border-[var(--wx-border)] text-[var(--wx-muted)] leading-4"
        >
          {{ modelBadge }}
        </span>
      </div>

      <!-- Bubble + Hover Action Strip -->
      <div class="relative flex items-end gap-1.5 max-w-full" :class="isOwn ? 'flex-row-reverse' : 'flex-row'">
        <div
          class="px-4 py-2.5 rounded-[14px] text-[14px] leading-[1.68] break-words max-w-full"
          :class="isOwn ? 'wx-bubble-right rounded-tr-[5px]' : 'wx-bubble-left rounded-tl-[5px]'"
          @click="handleBubbleClick($event)"
          @contextmenu="openCtx"
        >
          <!-- DeepSeek / Reasoning Collapsible Block -->
          <div v-if="message.reasoning" class="mb-2.5 rounded-xl bg-indigo-500/[0.05] dark:bg-indigo-400/[0.08] border border-indigo-500/15 overflow-hidden">
            <button
              type="button"
              @click.stop="showReasoning = !showReasoning"
              class="w-full px-3 py-1.5 flex items-center gap-1.5 text-[11.5px] text-[var(--wx-ink-secondary)] hover:bg-indigo-500/[0.05] transition cursor-pointer"
            >
              <BrainCircuit class="w-3.5 h-3.5 text-[#4D6BFE] shrink-0" :class="streaming ? 'animate-pulse' : ''" />
              <span class="font-medium">{{ streaming ? '深度思考中…' : '已深度思考' }}</span>
              <ChevronDown v-if="showReasoning" class="w-3.5 h-3.5 ml-auto opacity-70" />
              <ChevronRight v-else class="w-3.5 h-3.5 ml-auto opacity-70" />
            </button>
            <div
              v-if="showReasoning"
              class="px-3 pb-2.5 pt-1 text-[12px] leading-relaxed text-[var(--wx-muted)] whitespace-pre-wrap border-t border-indigo-500/10 max-h-60 overflow-y-auto"
            >
              {{ message.reasoning }}
            </div>
          </div>

          <!-- Quoted Reply Reference -->
          <button
            v-if="message.reply_to"
            type="button"
            @click.stop="emit('jump-to', message.reply_to!)"
            class="mb-2.5 px-2.5 py-1.5 rounded-lg bg-black/[0.05] dark:bg-white/[0.08] border-l-2 border-[#07C160]/70 text-left block w-full max-w-full cursor-pointer hover:bg-black/[0.08] transition"
          >
            <div class="text-[11px] font-semibold opacity-85 truncate">{{ replySenderName || '引用消息' }}</div>
            <div class="text-[11.5px] opacity-75 truncate">{{ replyExcerpt }}</div>
          </button>

          <!-- Image Attachments -->
          <div v-if="imageAttachments.length" class="flex flex-wrap gap-1.5 mb-1.5">
            <img
              v-for="img in imageAttachments"
              :key="img.id"
              :src="img.url"
              :alt="img.filename"
              @click.stop="emit('preview-image', img.url)"
              class="max-h-64 max-w-[260px] rounded-md object-cover cursor-zoom-in border border-black/10"
              loading="lazy"
            />
          </div>

          <!-- File Attachments -->
          <div v-if="fileAttachments.length" class="space-y-1.5 mb-1.5">
            <a
              v-for="file in fileAttachments"
              :key="file.id"
              :href="file.url"
              :download="file.filename"
              class="flex items-center gap-2.5 p-2.5 rounded-md bg-black/[0.04] dark:bg-white/[0.07] hover:bg-black/[0.08] border border-[var(--wx-border)] no-underline text-inherit min-w-[200px]"
            >
              <div class="w-9 h-9 rounded bg-[#07C160]/15 text-[#07C160] flex items-center justify-center shrink-0">
                <FileText class="w-5 h-5" />
              </div>
              <div class="min-w-0 flex-1">
                <div class="text-xs font-medium truncate">{{ file.filename }}</div>
                <div class="text-[11px] opacity-65">{{ formatFileSize(file.size_bytes) }}</div>
              </div>
              <Download class="w-4 h-4 opacity-60 shrink-0" />
            </a>
          </div>

          <!-- Message Body by Type -->
          <template v-if="message.type === 'text'">
            <div v-if="!isImageOnlyPlaceholder" class="wx-md">
              <span v-html="renderedHtml" />
              <span v-if="streaming" class="wx-cursor" />
            </div>
          </template>

          <template v-else-if="message.type === 'json'">
            <div v-if="taskCard" class="min-w-[248px] max-w-[348px] -mx-0.5 space-y-2.5">
              <div class="h-1 w-full rounded-full overflow-hidden bg-black/[0.06] dark:bg-white/[0.08]">
                <div class="h-full rounded-full transition-all" :class="taskStatusMeta.bar" :style="{ width: taskCard.status === 'done' ? '100%' : taskCard.status === 'reviewing' ? '82%' : taskCard.status === 'working' ? '52%' : taskCard.status === 'blocked' ? '45%' : '18%' }" />
              </div>
              <div class="flex items-center justify-between gap-2">
                <span class="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[var(--wx-muted)]">
                  <ClipboardList class="w-3.5 h-3.5 text-[#07C160]" /> 任务进度卡
                </span>
                <span class="px-2 py-0.5 rounded-full text-[10.5px] font-semibold" :class="taskStatusMeta.cls">
                  {{ taskStatusMeta.label }}
                </span>
              </div>
              <div class="text-[14px] font-semibold leading-snug tracking-tight">{{ taskCard.title }}</div>
              <div v-if="taskCard.assignee" class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-black/[0.04] dark:bg-white/[0.07] text-[11px] text-[var(--wx-ink-secondary)]">
                负责人：{{ taskCard.assignee }}
              </div>
              <p v-if="taskCard.summary" class="text-[12.5px] opacity-85 whitespace-pre-wrap leading-relaxed">{{ taskCard.summary }}</p>
              <div v-if="taskCard.status === 'reviewing' && isOwner" class="pt-1">
                <button
                  type="button"
                  @click.stop="emit('approve-task', message, taskCard.title)"
                  class="w-full py-2 px-3 rounded-xl wx-btn-primary text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <CheckCircle2 class="w-3.5 h-3.5" />
                  <span>通过验收</span>
                </button>
              </div>
            </div>
            <div v-else class="space-y-1.5">
              <div class="text-[11px] font-semibold opacity-70 uppercase tracking-wide">结构化消息</div>
              <pre class="p-2.5 rounded-lg bg-[#161A22] text-[#E6EAF2] text-[12px] overflow-x-auto max-h-72">{{ JSON.stringify(message.content, null, 2) }}</pre>
            </div>
          </template>

          <template v-else-if="message.type === 'artifact'">
            <a
              :href="(message.content as { url: string }).url"
              target="_blank"
              rel="noopener noreferrer"
              class="flex items-center gap-2.5 p-2 rounded bg-black/[0.04] dark:bg-white/[0.07] hover:bg-black/[0.08] no-underline text-inherit"
            >
              <ExternalLink class="w-4 h-4 text-[#07C160] shrink-0" />
              <div class="min-w-0">
                <div class="text-xs font-semibold truncate">{{ (message.content as { name?: string; url: string }).name || '外部交付物' }}</div>
                <div class="text-[11px] opacity-70 truncate max-w-[260px]">{{ (message.content as { url: string }).url }}</div>
              </div>
            </a>
            <button
              v-if="Object.keys(message.content as object).length > 2"
              type="button"
              @click="showRawJson = !showRawJson"
              class="text-[11px] opacity-70 underline mt-1 cursor-pointer"
            >
              {{ showRawJson ? '收起元数据' : '查看元数据' }}
            </button>
            <pre v-if="showRawJson" class="mt-1 p-2 rounded bg-[#1E2028] text-[#E6EAF2] text-[11px] overflow-x-auto">{{ JSON.stringify(message.content, null, 2) }}</pre>
          </template>

          <template v-else>
            <a :href="String(message.content)" target="_blank" rel="noopener noreferrer" class="underline break-all">
              {{ String(message.content) }}
            </a>
          </template>
        </div>

        <!-- Subtle Hover & Mobile Tap Quick Actions -->
        <div
          v-if="!streaming"
          class="transition-opacity flex items-center gap-0.5 bg-[var(--wx-surface)]/95 backdrop-blur-md border border-[var(--wx-border)] rounded-xl p-0.5 shadow-[var(--wx-shadow-xs)] shrink-0"
          :class="mobileActionsOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'"
        >
          <button type="button" @click="copyMessage" title="复制" class="p-1.5 rounded-lg hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink-secondary)] cursor-pointer">
            <Copy class="w-3.5 h-3.5" />
          </button>
          <button type="button" @click="emit('reply', message)" title="引用回复" class="p-1.5 rounded-lg hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink-secondary)] cursor-pointer">
            <Reply class="w-3.5 h-3.5" />
          </button>
          <button
            v-if="canRegenerate"
            type="button"
            @click="emit('regenerate', message)"
            title="重新生成回复"
            class="p-1.5 rounded-lg hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink-secondary)] hover:text-[#07C160] cursor-pointer"
          >
            <RefreshCw class="w-3.5 h-3.5" />
          </button>
          <button
            v-if="isOwn || isOwner"
            type="button"
            @click="emit('recall', message)"
            title="撤回"
            class="p-1.5 rounded-lg hover:bg-red-500/10 hover:text-red-500 text-[var(--wx-ink-secondary)] cursor-pointer"
          >
            <Undo2 class="w-3.5 h-3.5" />
          </button>
          <button type="button" @click="emit('receipts', message)" title="投递回执详情" class="p-1.5 rounded-lg hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink-secondary)] cursor-pointer">
            <Info class="w-3.5 h-3.5" />
          </button>
        </div>

        <!-- PC Right-Click Context Menu (Teleported to body so never clipped or intercepted) -->
        <Teleport to="body">
          <div
            v-if="ctxMenu"
            :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
            class="fixed z-[70] w-36 py-1.5 rounded-xl bg-[var(--wx-surface)] shadow-[var(--wx-shadow-float)] border border-[var(--wx-border)] wx-modal-in text-xs"
            @click.stop
          >
            <button type="button" @click="copyMessage(); ctxMenu = null" class="w-full px-3.5 py-2 text-left hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink)] cursor-pointer">复制</button>
            <button type="button" @click="emit('reply', message); ctxMenu = null" class="w-full px-3.5 py-2 text-left hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink)] cursor-pointer">引用回复</button>
            <button v-if="canRegenerate" type="button" @click="emit('regenerate', message); ctxMenu = null" class="w-full px-3.5 py-2 text-left hover:bg-[var(--wx-list-hover)] text-[#07C160] cursor-pointer">重新生成</button>
            <button v-if="isOwn || isOwner" type="button" @click="emit('recall', message); ctxMenu = null" class="w-full px-3.5 py-2 text-left hover:bg-red-500/10 text-red-500 cursor-pointer">撤回</button>
            <button type="button" @click="emit('receipts', message); ctxMenu = null" class="w-full px-3.5 py-2 text-left hover:bg-[var(--wx-list-hover)] text-[var(--wx-muted)] cursor-pointer">投递回执</button>
          </div>
        </Teleport>
      </div>

      <!-- Subtle Delivery Receipt Status (only for own messages or when processed) -->
      <button
        v-if="!streaming && isOwn && receiptSummary && receiptSummary.total > 0"
        type="button"
        @click="emit('receipts', message)"
        class="mt-0.5 px-1 text-[10.5px] text-[var(--wx-muted)] hover:underline cursor-pointer"
      >
        {{ receiptSummary.processed >= receiptSummary.total ? 'AI 已处理' : `已送达 (${receiptSummary.processed}/${receiptSummary.total})` }}
      </button>
    </div>
  </div>
</template>
