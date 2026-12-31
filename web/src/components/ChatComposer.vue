<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { AttachmentRef, Message, Principal, Thread } from '../types';
import { uploadAttachment } from '../api';
import { formatFileSize } from '../utils';
import { resolveAvatar } from '../avatars';
import AvatarBadge from './AvatarBadge.vue';
import { AtSign, FileText, Image as ImageIcon, Mic, MicOff, Paperclip, Search, SendHorizontal, Smile, X } from 'lucide-vue-next';

const props = defineProps<{
  thread: Thread;
  members: Principal[];
  me: Principal;
  replyingTo: Message | null;
  disabled?: boolean;
}>();

const emit = defineEmits<{
  (e: 'send', payload: { content: string; mentions: string[]; reply_to?: string; attachments: AttachmentRef[] }): void;
  (e: 'cancel-reply'): void;
  (e: 'open-search'): void;
  (e: 'toast', text: string): void;
  (e: 'draft-change', text: string): void;
}>();

const EMOJIS = ['😀','😄','😂','🥹','😊','😉','🤔','🫡','👍','👏','🎉','🔥','💡','❤️','🙏','✅','⚡','🚀','🤖','👀','😅','🥳','💪','📌'];

const text = ref(props.thread.draft_text || '');
const selectedMentions = ref<string[]>([]);
const attachments = ref<AttachmentRef[]>([]);
const uploading = ref(false);
const showEmoji = ref(false);
const mentionOpen = ref(false);
const mentionQuery = ref('');
const mentionStart = ref(-1);
const mentionIndex = ref(0);
const recording = ref(false);
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);
const imageInputRef = ref<HTMLInputElement | null>(null);

let speechRecognition: { start(): void; stop(): void } | null = null;

watch(() => props.thread.id, () => {
  text.value = props.thread.draft_text || '';
  selectedMentions.value = [];
  attachments.value = [];
  mentionOpen.value = false;
  showEmoji.value = false;
});

watch(() => props.replyingTo, (val) => {
  if (val) nextTick(() => textareaRef.value?.focus());
});

const otherMembers = computed(() =>
  props.members.filter(m => m.id !== props.me.id && m.active !== 0)
);

const mentionCandidates = computed(() => {
  const q = mentionQuery.value.trim().toLowerCase();
  return otherMembers.value.filter(m => !q || m.name.toLowerCase().includes(q)).slice(0, 10);
});

const resolvedMentions = computed(() => {
  if (props.thread.kind !== 'group') return [];
  const ids = new Set<string>();
  for (const m of otherMembers.value) {
    if (text.value.includes('@' + m.name)) ids.add(m.id);
  }
  if (props.replyingTo && props.replyingTo.sender_id !== props.me.id && otherMembers.value.some(m => m.id === props.replyingTo!.sender_id)) {
    ids.add(props.replyingTo.sender_id);
  }
  return [...ids];
});

const replyAuthor = computed(() => {
  if (!props.replyingTo) return '';
  return props.members.find(m => m.id === props.replyingTo!.sender_id)?.name || props.replyingTo.sender_id;
});

function detectMention() {
  const el = textareaRef.value;
  if (!el || props.thread.kind !== 'group') { mentionOpen.value = false; return; }
  const caret = el.selectionStart ?? text.value.length;
  const before = text.value.slice(0, caret);
  const match = /(?:^|\s)@([^@\n]{0,40})$/u.exec(before);
  if (match) {
    mentionStart.value = before.lastIndexOf('@');
    mentionQuery.value = match[1];
    mentionIndex.value = 0;
    mentionOpen.value = mentionCandidates.value.length > 0;
  } else {
    mentionOpen.value = false;
  }
}

function chooseMention(person: Principal) {
  const el = textareaRef.value;
  if (!el) return;
  const caret = el.selectionStart ?? text.value.length;
  const start = mentionStart.value >= 0 ? mentionStart.value : caret;
  const insert = `@${person.name} `;
  text.value = text.value.slice(0, start) + insert + text.value.slice(caret);
  selectedMentions.value.push(person.id);
  mentionOpen.value = false;
  nextTick(() => {
    el.focus();
    const pos = start + insert.length;
    el.setSelectionRange(pos, pos);
  });
}

const groupAiMembers = computed(() =>
  props.thread.kind === 'group' ? otherMembers.value.filter(m => m.kind === 'agent').slice(0, 8) : []
);

function quickMentionAgent(person: Principal) {
  const el = textareaRef.value;
  const tag = `@${person.name} `;
  if (!text.value.includes(`@${person.name}`)) {
    text.value = (text.value.trimEnd() ? text.value.trimEnd() + ' ' : '') + tag;
    emit('draft-change', text.value);
  }
  nextTick(() => el?.focus());
}

function insertAtSymbol() {
  const el = textareaRef.value;
  if (!el) return;
  el.focus();
  const start = el.selectionStart ?? text.value.length;
  const end = el.selectionEnd ?? start;
  const prefix = start > 0 && !/\s/.test(text.value[start - 1]) ? ' @' : '@';
  text.value = text.value.slice(0, start) + prefix + text.value.slice(end);
  nextTick(() => {
    const pos = start + prefix.length;
    el.setSelectionRange(pos, pos);
    detectMention();
  });
}

function insertEmoji(emoji: string) {
  text.value += emoji;
  showEmoji.value = false;
  nextTick(() => textareaRef.value?.focus());
}

function onInput() {
  detectMention();
  emit('draft-change', text.value);
}

function onKeydown(e: KeyboardEvent) {
  // Never hijack Enter during Chinese IME composition!
  if (e.isComposing || e.keyCode === 229) return;
  if (mentionOpen.value && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
    e.preventDefault();
    if (e.key === 'Escape') { mentionOpen.value = false; return; }
    if (e.key === 'Enter' || e.key === 'Tab') {
      const target = mentionCandidates.value[mentionIndex.value];
      if (target) chooseMention(target);
      return;
    }
    const len = mentionCandidates.value.length;
    if (len) mentionIndex.value = (mentionIndex.value + (e.key === 'ArrowDown' ? 1 : -1) + len) % len;
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submit();
  }
}

async function handleFiles(fileList: FileList | File[] | null) {
  if (!fileList) return;
  const files = Array.from(fileList);
  if (!files.length) return;
  uploading.value = true;
  try {
    for (const file of files.slice(0, 9 - attachments.value.length)) {
      const refItem = await uploadAttachment(file, props.thread.id);
      attachments.value.push(refItem);
    }
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '附件上传失败');
  } finally {
    uploading.value = false;
  }
}

function onPaste(e: ClipboardEvent) {
  const items = e.clipboardData?.items;
  if (!items) return;
  const files: File[] = [];
  for (const item of Array.from(items)) {
    if (item.kind === 'file') {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length) {
    e.preventDefault();
    void handleFiles(files);
  }
}

function toggleVoiceInput() {
  const SpeechRec = (window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown }).SpeechRecognition
    || (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition;
  if (!SpeechRec) {
    emit('toast', '当前浏览器暂不支持语音转文字（建议使用 Chrome / Edge）');
    return;
  }
  if (recording.value && speechRecognition) {
    speechRecognition.stop();
    recording.value = false;
    return;
  }
  const rec = new SpeechRec() as {
    lang: string; interimResults: boolean; continuous: boolean;
    onresult: (ev: { results: ArrayLike<{ 0: { transcript: string }; isFinal: boolean }> }) => void;
    onerror: () => void; onend: () => void; start(): void; stop(): void;
  };
  rec.lang = 'zh-CN';
  rec.interimResults = false;
  rec.continuous = false;
  rec.onresult = ev => {
    const last = ev.results[ev.results.length - 1];
    if (last?.[0]?.transcript) {
      text.value += (text.value ? ' ' : '') + last[0].transcript;
      emit('draft-change', text.value);
    }
  };
  rec.onerror = () => { recording.value = false; };
  rec.onend = () => { recording.value = false; };
  speechRecognition = rec;
  recording.value = true;
  rec.start();
}

function submit() {
  if (props.disabled || uploading.value) return;
  if (!text.value.trim() && !attachments.value.length) return;
  emit('send', {
    content: text.value,
    mentions: resolvedMentions.value,
    reply_to: props.replyingTo?.id,
    attachments: [...attachments.value]
  });
  text.value = '';
  selectedMentions.value = [];
  attachments.value = [];
  mentionOpen.value = false;
  emit('draft-change', '');
}

defineExpose({ handleFiles, focus: () => textareaRef.value?.focus() });
</script>

<template>
  <div class="relative border-t border-[var(--wx-border)] bg-[var(--wx-input-bg)] flex flex-col shrink-0 shadow-[0_-4px_18px_-8px_rgba(12,24,18,0.06)]">
    <!-- @Mention Popup -->
    <div
      v-if="mentionOpen && mentionCandidates.length"
      class="absolute bottom-full left-3 mb-2 w-64 max-h-60 overflow-y-auto rounded-2xl bg-[var(--wx-surface)] shadow-[var(--wx-shadow-float)] border border-[var(--wx-border)] wx-modal-in p-1.5 z-30"
    >
      <div class="px-2.5 py-1 text-[11px] font-medium text-[var(--wx-muted)]">选择要 @ 的群成员</div>
      <button
        v-for="(person, idx) in mentionCandidates"
        :key="person.id"
        type="button"
        @mousedown.prevent="chooseMention(person)"
        class="w-full px-2.5 py-2 rounded-xl flex items-center gap-2.5 text-left text-xs transition cursor-pointer"
        :class="idx === mentionIndex ? 'bg-[#07C160]/14 text-[#068A44] dark:text-[#6EE7A0]' : 'hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink)]'"
      >
        <AvatarBadge :person="person" size="xs" />
        <span class="font-medium truncate flex-1">{{ person.name }}</span>
        <span class="text-[10px] px-1.5 py-0.2 rounded bg-black/[0.04] dark:bg-white/[0.08] text-[var(--wx-muted)]">{{ person.kind === 'agent' ? 'AI' : '成员' }}</span>
      </button>
    </div>

    <!-- Emoji Picker -->
    <div
      v-if="showEmoji"
      class="absolute bottom-full left-3 mb-2 p-2.5 rounded-2xl bg-[var(--wx-surface)] shadow-[var(--wx-shadow-float)] border border-[var(--wx-border)] wx-modal-in grid grid-cols-8 gap-1 z-30"
    >
      <button
        v-for="e in EMOJIS"
        :key="e"
        type="button"
        @click="insertEmoji(e)"
        class="w-8 h-8 rounded-lg hover:bg-[var(--wx-list-hover)] hover:scale-110 transition text-lg flex items-center justify-center cursor-pointer"
      >
        {{ e }}
      </button>
    </div>

    <!-- Toolbar Row (WeChat Classic Top Icons, Refined Wells) -->
    <div class="h-10.5 px-3 sm:px-4 flex items-center gap-1 text-[var(--wx-ink-secondary)]">
      <button type="button" @click="showEmoji = !showEmoji" title="表情" class="p-1.5 rounded-lg hover:bg-black/[0.055] dark:hover:bg-white/[0.08] hover:text-[var(--wx-ink)] transition cursor-pointer">
        <Smile class="w-[18px] h-[18px]" />
      </button>
      <button type="button" @click="imageInputRef?.click()" title="发送图片（也可直接 Ctrl+V 粘贴截图）" class="p-1.5 rounded-lg hover:bg-black/[0.055] dark:hover:bg-white/[0.08] hover:text-[var(--wx-ink)] transition cursor-pointer">
        <ImageIcon class="w-[18px] h-[18px]" />
      </button>
      <button type="button" @click="fileInputRef?.click()" title="发送文件（最大 1.5 MB）" class="p-1.5 rounded-lg hover:bg-black/[0.055] dark:hover:bg-white/[0.08] hover:text-[var(--wx-ink)] transition cursor-pointer">
        <Paperclip class="w-[18px] h-[18px]" />
      </button>
      <button
        v-if="thread.kind === 'group'"
        type="button"
        @click="insertAtSymbol"
        title="@ 指定 AI 或成员回复"
        class="p-1.5 rounded-lg hover:bg-black/[0.055] dark:hover:bg-white/[0.08] hover:text-[var(--wx-ink)] transition cursor-pointer"
      >
        <AtSign class="w-[18px] h-[18px]" />
      </button>
      <button
        type="button"
        @click="toggleVoiceInput"
        :title="recording ? '停止语音输入' : '中文语音转文字'"
        class="p-1.5 rounded-lg hover:bg-black/[0.055] dark:hover:bg-white/[0.08] transition cursor-pointer"
        :class="recording ? 'text-[#FA5151] bg-red-500/12 ring-1 ring-red-500/25' : 'hover:text-[var(--wx-ink)]'"
      >
        <MicOff v-if="recording" class="w-[18px] h-[18px]" />
        <Mic v-else class="w-[18px] h-[18px]" />
      </button>
      <button type="button" @click="emit('open-search')" title="搜索聊天记录" class="p-1.5 rounded-lg hover:bg-black/[0.055] dark:hover:bg-white/[0.08] hover:text-[var(--wx-ink)] transition cursor-pointer ml-auto">
        <Search class="w-[17px] h-[17px]" />
      </button>

      <input ref="imageInputRef" type="file" accept="image/*" multiple class="hidden" @change="handleFiles(($event.target as HTMLInputElement).files); ($event.target as HTMLInputElement).value = ''" />
      <input ref="fileInputRef" type="file" multiple class="hidden" @change="handleFiles(($event.target as HTMLInputElement).files); ($event.target as HTMLInputElement).value = ''" />
    </div>

    <!-- Pending Attachments Strip -->
    <div v-if="attachments.length || uploading" class="px-4 pb-2 flex flex-wrap gap-2 items-center">
      <div
        v-for="(att, idx) in attachments"
        :key="att.id"
        class="relative group/att flex items-center gap-2 p-1.5 pr-2.5 rounded-lg bg-[var(--wx-surface)] border border-[var(--wx-border)] text-xs max-w-[200px]"
      >
        <img v-if="att.mime_type.startsWith('image/')" :src="att.url" class="w-10 h-10 rounded object-cover" />
        <div v-else class="w-9 h-9 rounded bg-[#07C160]/15 text-[#07C160] flex items-center justify-center shrink-0">
          <FileText class="w-4 h-4" />
        </div>
        <div class="min-w-0">
          <div class="truncate font-medium text-[11.5px]">{{ att.filename }}</div>
          <div class="text-[10px] text-[var(--wx-muted)]">{{ formatFileSize(att.size_bytes) }}</div>
        </div>
        <button
          type="button"
          @click="attachments.splice(idx, 1)"
          class="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-black/70 text-white flex items-center justify-center cursor-pointer"
        >
          <X class="w-2.5 h-2.5" />
        </button>
      </div>
      <span v-if="uploading" class="text-xs text-[var(--wx-muted)]">正在压缩上传…</span>
    </div>

    <!-- Quick @AI Pill Strip in Group Chats (1-click mention, color-coded dot!) -->
    <div v-if="groupAiMembers.length" class="px-3.5 sm:px-4 pb-1.5 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
      <span class="text-[10.5px] font-medium text-[var(--wx-muted)] shrink-0">点名:</span>
      <button
        v-for="ag in groupAiMembers"
        :key="ag.id"
        type="button"
        @click="quickMentionAgent(ag)"
        class="px-2.5 py-0.5 rounded-full text-[11px] border transition-all duration-150 shrink-0 cursor-pointer flex items-center gap-1.5"
        :class="resolvedMentions.includes(ag.id)
          ? 'border-[#07C160] bg-[#07C160]/14 text-[#058842] dark:text-[#6EE7A0] font-semibold shadow-xs'
          : 'border-[var(--wx-border)] bg-[var(--wx-surface)] text-[var(--wx-ink-secondary)] hover:border-[#07C160]/55 hover:text-[var(--wx-ink)]'"
      >
        <span class="w-1.5 h-1.5 rounded-full shrink-0 ring-1 ring-black/10 dark:ring-white/20" :style="{ backgroundColor: resolveAvatar(ag).bg === '#1A1D26' ? '#F7DC88' : resolveAvatar(ag).bg }" />
        <span>@{{ ag.name }}</span>
      </button>
    </div>

    <!-- Textarea -->
    <div class="px-4 pb-1">
      <textarea
        ref="textareaRef"
        v-model="text"
        rows="2"
        :disabled="disabled"
        @input="onInput"
        @keydown="onKeydown"
        @paste="onPaste"
        :placeholder="thread.kind === 'group' ? `发消息到「${thread.title}」… 点上方 @AI 或输入 @ 可精准点名` : `发消息给 ${thread.title}…（支持粘贴截图）`"
        class="w-full resize-none bg-transparent text-[14px] leading-relaxed text-[var(--wx-ink)] placeholder:text-[var(--wx-muted)] focus:outline-none min-h-[48px] sm:min-h-[72px] max-h-40"
      />
    </div>

    <!-- Quote Reply Chip + Bottom Hint & WeChat Green Send Button -->
    <div class="px-4 pb-3 pt-1 flex items-center justify-between gap-2">
      <div class="min-w-0 flex-1 flex items-center gap-2">
        <div
          v-if="replyingTo"
          class="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg bg-[var(--wx-quote-bg)] border-l-2 border-[#07C160] text-[11.5px] text-[var(--wx-ink-secondary)] max-w-full"
        >
          <span class="truncate">回复 {{ replyAuthor }}：{{ typeof replyingTo.content === 'string' ? replyingTo.content : '[消息]' }}</span>
          <button type="button" @click="emit('cancel-reply')" class="hover:text-red-500 cursor-pointer shrink-0">
            <X class="w-3.5 h-3.5" />
          </button>
        </div>
        <span v-else-if="resolvedMentions.length" class="text-[11px] font-medium text-[#07C160] truncate">
          将精准唤醒：{{ resolvedMentions.map(id => members.find(m => m.id === id)?.name).filter(Boolean).join('、') }}
        </span>
        <span v-else class="text-[11px] text-[var(--wx-muted)] hidden sm:inline">
          Enter 发送 · Shift+Enter 换行 · 支持拖拽文件或粘贴截图
        </span>
      </div>

      <button
        type="button"
        @click="submit"
        :disabled="disabled || uploading || (!text.trim() && !attachments.length)"
        class="px-4 py-1.5 rounded-lg text-[13px] font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0"
        :class="(!text.trim() && !attachments.length) || disabled
          ? 'bg-black/[0.06] dark:bg-white/[0.08] text-[var(--wx-muted)] cursor-not-allowed'
          : 'wx-btn-primary'"
      >
        <span>发送</span>
        <SendHorizontal class="w-3.5 h-3.5" />
      </button>
    </div>
  </div>
</template>
