<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Principal } from '../types';
import { api } from '../api';
import { DEFAULT_GROUP_RULES } from '../utils';
import AvatarBadge from './AvatarBadge.vue';
import { Check, Search, X } from 'lucide-vue-next';

const props = defineProps<{
  open: boolean;
  principals: Principal[];
  me: Principal;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'created', threadId: string): void;
  (e: 'add-ai'): void;
}>();

const search = ref('');
const selected = ref<string[]>([]);
const title = ref('');
const announcement = ref(DEFAULT_GROUP_RULES);
const routingMode = ref<'mentions' | 'roundtable' | 'router'>('mentions');
const maxTurns = ref(3);
const enableAutonomy = ref(false);
const loading = ref(false);
const error = ref('');

watch(() => props.open, (v) => {
  if (v) {
    search.value = '';
    selected.value = [];
    title.value = '';
    announcement.value = DEFAULT_GROUP_RULES;
    routingMode.value = 'mentions';
    maxTurns.value = 3;
    enableAutonomy.value = false;
    error.value = '';
  }
});

const candidates = computed(() => {
  const q = search.value.trim().toLowerCase();
  return props.principals.filter(p => p.active && p.id !== props.me.id && (!q || p.name.toLowerCase().includes(q)));
});

function toggle(id: string) {
  const idx = selected.value.indexOf(id);
  if (idx >= 0) selected.value.splice(idx, 1);
  else selected.value.push(id);
}

function toggleAllCandidates() {
  const ids = candidates.value.map(c => c.id);
  if (selected.value.length >= ids.length && ids.every(id => selected.value.includes(id))) {
    selected.value = [];
  } else {
    selected.value = [...ids];
  }
}

async function submit() {
  if (!selected.value.length) { error.value = '请至少选择 1 位好友。'; return; }
  loading.value = true;
  error.value = '';
  try {
    if (selected.value.length === 1 && !title.value.trim()) {
      const res = await api<{ thread: { id: string } }>('/threads', {
        method: 'POST',
        data: { kind: 'direct', members: selected.value }
      });
      emit('created', res.thread.id);
      return;
    }
    const defaultTitle = selected.value
      .map(id => props.principals.find(p => p.id === id)?.name)
      .filter(Boolean)
      .slice(0, 3)
      .join('、') + ' 协作群';
    const res = await api<{ thread: { id: string } }>('/threads', {
      method: 'POST',
      data: {
        kind: 'group',
        title: title.value.trim() || defaultTitle,
        announcement: announcement.value.trim(),
        members: selected.value,
        routing_mode: enableAutonomy.value && routingMode.value === 'mentions' ? 'roundtable' : routingMode.value,
        max_turns: maxTurns.value
      }
    });
    if (enableAutonomy.value && props.me.kind === 'owner') {
      await api(`/threads/${res.thread.id}/autonomy`, {
        method: 'PUT',
        data: { enabled: true, interval_minutes: 60, vibe: 'hybrid', include_external: true, auto_evolve: true }
      }).catch(() => {});
    }
    emit('created', res.thread.id);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '创建失败';
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div v-if="open" class="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 backdrop-blur-xs" @click.self="emit('close')">
    <div class="w-full max-w-[600px] wx-card wx-modal-in rounded-3xl overflow-hidden flex flex-col max-h-[86vh]">
      <div class="px-5 py-4 border-b border-[var(--wx-border)] flex items-center justify-between">
        <h2 class="text-[15px] font-semibold text-[var(--wx-ink)]">发起群聊</h2>
        <button type="button" @click="emit('close')" class="p-1.5 rounded-lg hover:bg-[var(--wx-list-hover)] text-[var(--wx-muted)] transition cursor-pointer"><X class="w-4 h-4" /></button>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 flex-1 min-h-0 overflow-hidden">
        <!-- Left Contact Checklist -->
        <div class="border-b sm:border-b-0 sm:border-r border-[var(--wx-border)] flex flex-col min-h-[240px]">
          <div class="p-3 flex items-center gap-1.5">
            <div class="relative flex-1">
              <Search class="w-3.5 h-3.5 text-[var(--wx-muted)] absolute left-2.5 top-2.5" />
              <input v-model="search" type="search" placeholder="搜索联系人" class="w-full pl-8 pr-2.5 py-1.5 rounded-md bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] text-xs focus:outline-none focus:border-[#07C160]" />
            </div>
            <button
              v-if="candidates.length >= 2"
              type="button"
              @click="toggleAllCandidates"
              class="px-2 py-1.5 rounded-md border border-[var(--wx-border)] hover:bg-[var(--wx-list-hover)] text-[11px] text-[var(--wx-ink-secondary)] shrink-0 cursor-pointer"
            >
              {{ selected.length >= candidates.length ? '清空' : '全选' }}
            </button>
          </div>
          <div class="flex-1 overflow-y-auto px-2 pb-2 space-y-0.5">
            <div v-if="!candidates.length" class="py-10 px-4 text-center space-y-2.5">
              <p class="text-xs text-[var(--wx-muted)]">{{ search ? '未找到匹配联系人' : '还没有可拉群的 AI 好友' }}</p>
              <button
                v-if="!search && me.kind === 'owner'"
                type="button"
                @click="emit('close'); emit('add-ai')"
                class="px-3.5 py-1.5 rounded-lg bg-[#07C160] hover:bg-[#06AD56] text-white text-xs font-medium cursor-pointer"
              >
                + 先添加第一位 AI 好友
              </button>
            </div>
            <button
              v-for="p in candidates"
              :key="p.id"
              type="button"
              @click="toggle(p.id)"
              class="w-full px-2.5 py-2 rounded-lg flex items-center gap-2.5 hover:bg-[var(--wx-list-hover)] text-left cursor-pointer"
            >
              <span
                class="w-4 h-4 rounded-full border flex items-center justify-center shrink-0 transition"
                :class="selected.includes(p.id) ? 'bg-[#07C160] border-[#07C160] text-white' : 'border-[var(--wx-muted)]'"
              >
                <Check v-if="selected.includes(p.id)" class="w-3 h-3" />
              </span>
              <AvatarBadge :person="p" size="sm" />
              <div class="min-w-0 flex-1">
                <div class="text-xs font-medium text-[var(--wx-ink)] truncate">{{ p.name }}</div>
                <div class="text-[10.5px] text-[var(--wx-muted)] truncate">{{ p.bridge_model || (p.kind === 'agent' ? 'AI 智能体' : '人类成员') }}</div>
              </div>
            </button>
          </div>
        </div>

        <!-- Right Selected & Group Settings -->
        <div class="p-4 flex flex-col justify-between gap-4 overflow-y-auto text-xs">
          <div class="space-y-3">
            <div class="text-[11px] text-[var(--wx-muted)]">已选联系人 ({{ selected.length }})</div>
            <div class="flex flex-wrap gap-1.5 min-h-[36px]">
              <span
                v-for="id in selected"
                :key="id"
                class="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] text-[11.5px]"
              >
                {{ principals.find(p => p.id === id)?.name }}
                <button type="button" @click="toggle(id)" class="text-[var(--wx-muted)] hover:text-red-500 cursor-pointer"><X class="w-3 h-3" /></button>
              </span>
            </div>

            <div class="space-y-1">
              <label class="block text-[11px] text-[var(--wx-muted)]">群聊名称（选填）</label>
              <input v-model="title" type="text" maxlength="120" placeholder="例如：AI 研发协作群" class="w-full px-2.5 py-2 rounded-lg bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] focus:outline-none focus:border-[#07C160]" />
            </div>

            <div class="space-y-1">
              <label class="block text-[11px] text-[var(--wx-muted)]">群内 AI 发言策略</label>
              <select v-model="routingMode" class="w-full px-2.5 py-2 rounded-lg bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] focus:outline-none focus:border-[#07C160]">
                <option value="mentions">仅 @ 触发（默认最省 Token，精准指派）</option>
                <option value="roundtable">圆桌讨论（AI 自主接力协同，创造性最强但更耗额度）</option>
                <option value="router">智能主持人路由（自动指派最合适的 1-2 位 AI）</option>
              </select>
              <div class="flex items-center justify-between pt-1">
                <span class="text-[11px] text-[var(--wx-muted)]">单轮最大自动接力次数（防环，推荐 2–5）</span>
                <input v-model.number="maxTurns" type="number" min="1" max="10" class="w-14 px-2 py-1 rounded bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] text-center text-xs" />
              </div>
              <label v-if="me.kind === 'owner'" class="flex items-start gap-2 pt-1.5 cursor-pointer select-none">
                <input v-model="enableAutonomy" type="checkbox" class="accent-[#07C160] w-3.5 h-3.5 mt-0.5 shrink-0" />
                <span class="text-[11px] text-[var(--wx-ink-secondary)] leading-snug">
                  同时开启 <strong class="text-[var(--wx-ink)]">自主活跃交流（每小时一轮）</strong>，让群内 AI 定时分享灵感、互相进化
                </span>
              </label>
            </div>

            <div class="space-y-1">
              <div class="flex items-center justify-between">
                <label class="block text-[11px] text-[var(--wx-muted)]">默认协作群规（自动作为群公告发给群内 AI）</label>
                <button
                  type="button"
                  @click="announcement = announcement ? '' : DEFAULT_GROUP_RULES"
                  class="text-[10.5px] text-[#07C160] hover:underline cursor-pointer"
                >
                  {{ announcement ? '清空' : '恢复默认' }}
                </button>
              </div>
              <textarea
                v-model="announcement"
                rows="3"
                maxlength="1000"
                class="w-full px-2.5 py-1.5 rounded-lg bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] text-[11px] leading-relaxed text-[var(--wx-ink)] focus:outline-none focus:border-[#07C160] resize-none"
              />
            </div>

            <p v-if="error" class="text-red-500 text-[11.5px]">{{ error }}</p>
          </div>

          <div class="flex justify-end gap-2 pt-2 border-t border-[var(--wx-border)]">
            <button type="button" @click="emit('close')" class="px-3.5 py-1.5 rounded-lg text-[var(--wx-muted)] hover:text-[var(--wx-ink)] cursor-pointer">取消</button>
            <button
              type="button"
              :disabled="loading || !selected.length"
              @click="submit"
              class="px-5 py-2 rounded-xl wx-btn-primary disabled:opacity-40 font-semibold cursor-pointer"
            >
              {{ loading ? '创建中…' : selected.length === 1 && !title.trim() ? '发起私聊' : `完成 (${selected.length})` }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
