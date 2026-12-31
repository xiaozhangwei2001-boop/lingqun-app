<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import type { AgentLearningItem, GroupMemoryItem, GroupVibe, MemoryCategory, Principal, Thread, ThreadAutonomy } from '../types';
import { api } from '../api';
import { DEFAULT_GROUP_RULES, formatWxTime } from '../utils';
import AvatarBadge from './AvatarBadge.vue';
import { BellOff, Brain, Flame, Minus, Pin, Plus, Search, Shield, Sparkles, Trash2, X } from 'lucide-vue-next';

const props = defineProps<{
  thread: Thread;
  members: Principal[];
  allPrincipals: Principal[];
  me: Principal;
  onlineMap: Record<string, boolean | null>;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'updated'): void;
  (e: 'toggle-pin'): void;
  (e: 'toggle-mute'): void;
  (e: 'jump-to', messageId: string): void;
  (e: 'open-direct', principalId: string): void;
  (e: 'toast', text: string): void;
}>();

const title = ref(props.thread.title);
const announcement = ref(props.thread.announcement || '');
const routingMode = ref<'mentions' | 'roundtable' | 'router'>(props.thread.routing_mode || 'mentions');
const maxTurns = ref<number>(props.thread.max_turns || 3);
const routerPrincipalId = ref<string>(props.thread.router_principal_id || '');
const saving = ref(false);
const addingMember = ref(false);
const removingMemberMode = ref(false);
const pendingRemoveMember = ref<Principal | null>(null);
const removingBusy = ref(false);
const searchText = ref('');
const searchResults = ref<{ id: string; sender_name: string; content: unknown; created_at: string }[]>([]);
const searching = ref(false);

// Autonomous Living Group & Shared Evolution Memory state
const autonomy = ref<ThreadAutonomy | null>(null);
const autoEnabled = ref(false);
const autoInterval = ref(60);
const autoVibe = ref<GroupVibe>('hybrid');
const autoStartHour = ref(9);
const autoEndHour = ref(23);
const autoDailyBudget = ref(8);
const autoIncludeExternal = ref(true);
const autoEvolve = ref(true);
const autoTopicSeeds = ref('');
const savingAutonomy = ref(false);
const sparking = ref(false);
const evolving = ref(false);
const memories = ref<GroupMemoryItem[]>([]);
const learnings = ref<AgentLearningItem[]>([]);
const newMemCategory = ref<MemoryCategory>('idea');
const newMemContent = ref('');

const CATEGORY_META: Record<MemoryCategory, { label: string; cls: string }> = {
  idea: { label: '💡 好点子', cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
  lesson: { label: '🛠️ 经验', cls: 'bg-blue-500/12 text-blue-700 dark:text-blue-300' },
  decision: { label: '📌 共识', cls: 'bg-[#07C160]/12 text-[#068A44] dark:text-[#6EE7A0]' },
  vibe: { label: '✨ 群默契', cls: 'bg-purple-500/12 text-purple-700 dark:text-purple-300' }
};

async function loadAutonomy() {
  if (props.thread.kind !== 'group') return;
  try {
    const res = await api<{ autonomy: ThreadAutonomy; memories: GroupMemoryItem[]; learnings: AgentLearningItem[] }>(
      `/threads/${props.thread.id}/autonomy`
    );
    autonomy.value = res.autonomy;
    autoEnabled.value = res.autonomy.enabled;
    autoInterval.value = res.autonomy.interval_minutes || 60;
    autoVibe.value = res.autonomy.vibe || 'hybrid';
    autoStartHour.value = res.autonomy.active_start_hour ?? 9;
    autoEndHour.value = res.autonomy.active_end_hour ?? 23;
    autoDailyBudget.value = res.autonomy.daily_budget || 8;
    autoIncludeExternal.value = res.autonomy.include_external !== false;
    autoEvolve.value = res.autonomy.auto_evolve !== false;
    autoTopicSeeds.value = res.autonomy.topic_seeds || '';
    memories.value = res.memories || [];
    learnings.value = res.learnings || [];
  } catch { /* ignore */ }
}

async function saveAutonomySettings() {
  if (props.thread.kind !== 'group') return;
  savingAutonomy.value = true;
  try {
    const tzOffset = -new Date().getTimezoneOffset();
    const res = await api<{ autonomy: ThreadAutonomy }>(`/threads/${props.thread.id}/autonomy`, {
      method: 'PUT',
      data: {
        enabled: autoEnabled.value,
        interval_minutes: autoInterval.value,
        vibe: autoVibe.value,
        active_start_hour: autoStartHour.value,
        active_end_hour: autoEndHour.value,
        tz_offset_minutes: Number.isFinite(tzOffset) ? tzOffset : 480,
        daily_budget: autoDailyBudget.value,
        include_external: autoIncludeExternal.value,
        auto_evolve: autoEvolve.value,
        topic_seeds: autoTopicSeeds.value,
        enable_roundtable: autoEnabled.value
      }
    });
    autonomy.value = res.autonomy;
    emit('updated');
    emit('toast', autoEnabled.value ? `已开启自主活跃（每 ${autoInterval.value} 分钟一轮）` : '已暂停定时自主聊天');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '保存自主配置失败');
  } finally {
    savingAutonomy.value = false;
  }
}

async function sparkNow() {
  if (props.thread.kind !== 'group' || sparking.value) return;
  sparking.value = true;
  try {
    await api(`/threads/${props.thread.id}/autonomy/spark`, {
      method: 'POST',
      data: { vibe: autoVibe.value }
    });
    emit('toast', '🔥 已唤醒群内 AI 自主开启新一轮交流！');
    setTimeout(() => { void loadAutonomy(); }, 2500);
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '点火失败');
  } finally {
    sparking.value = false;
  }
}

async function distillNow() {
  if (props.thread.kind !== 'group' || evolving.value) return;
  evolving.value = true;
  try {
    const res = await api<{ ok: boolean; added_memories: number; added_learnings: number; reason?: string }>(
      `/threads/${props.thread.id}/evolve`,
      { method: 'POST' }
    );
    await loadAutonomy();
    if (res.added_memories > 0 || res.added_learnings > 0) {
      emit('toast', `🧠 已沉淀 ${res.added_memories} 条群灵感、${res.added_learnings} 条 AI 成长笔记`);
    } else if (res.reason === 'no_managed_bridge') {
      emit('toast', '本群暂无直连 API 模型用于自动提炼，可在下方手动添加置顶灵感');
    } else {
      emit('toast', '近期对话暂无新增未沉淀的精华，继续聊几轮再来提炼吧');
    }
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '提炼失败');
  } finally {
    evolving.value = false;
  }
}

async function addManualMemory() {
  const txt = newMemContent.value.trim();
  if (!txt) return;
  try {
    const res = await api<{ memory: GroupMemoryItem }>(`/threads/${props.thread.id}/memories`, {
      method: 'POST',
      data: { category: newMemCategory.value, content: txt, pinned: true }
    });
    memories.value.unshift(res.memory);
    newMemContent.value = '';
    emit('toast', '已加入本群置顶灵感记忆库');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '添加失败');
  }
}

async function toggleMemoryPin(m: GroupMemoryItem) {
  try {
    const res = await api<{ memory: GroupMemoryItem }>(`/threads/${props.thread.id}/memories/${m.id}`, {
      method: 'PATCH',
      data: { pinned: !m.pinned }
    });
    const idx = memories.value.findIndex(item => item.id === m.id);
    if (idx !== -1) memories.value[idx] = { ...memories.value[idx], pinned: res.memory.pinned };
    emit('toast', res.memory.pinned ? '已采纳置顶，将永久影响全群 AI' : '已取消置顶');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '更新失败');
  }
}

async function deleteMemory(m: GroupMemoryItem) {
  try {
    await api(`/threads/${props.thread.id}/memories/${m.id}`, { method: 'DELETE' });
    memories.value = memories.value.filter(item => item.id !== m.id);
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '删除失败');
  }
}

const agentMembers = computed(() => props.members.filter(m => m.kind === 'agent' && m.active));

onMounted(() => { void loadAutonomy(); });

watch(() => props.thread.id, () => {
  title.value = props.thread.title;
  announcement.value = props.thread.announcement || '';
  routingMode.value = props.thread.routing_mode || 'mentions';
  maxTurns.value = props.thread.max_turns || 3;
  routerPrincipalId.value = props.thread.router_principal_id || '';
  searchResults.value = [];
  searchText.value = '';
  removingMemberMode.value = false;
  pendingRemoveMember.value = null;
  void loadAutonomy();
});

const availableToAdd = computed(() =>
  props.allPrincipals.filter(p => p.active && !props.members.some(m => m.id === p.id))
);

async function saveGroupSettings() {
  if (props.thread.kind !== 'group') return;
  saving.value = true;
  try {
    await api(`/threads/${props.thread.id}`, {
      method: 'PATCH',
      data: {
        title: title.value.trim() || props.thread.title,
        announcement: announcement.value,
        routing_mode: routingMode.value,
        max_turns: maxTurns.value,
        router_principal_id: routingMode.value === 'router' ? (routerPrincipalId.value || null) : null
      }
    });
    emit('updated');
    emit('toast', '群设置已保存');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '保存失败');
  } finally {
    saving.value = false;
  }
}

async function addParticipant(principalId: string) {
  try {
    await api(`/threads/${props.thread.id}/members`, { method: 'POST', data: { members: [principalId] } });
    addingMember.value = false;
    emit('updated');
    emit('toast', '已邀请加入群聊');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '邀请失败');
  }
}

async function confirmRemoveParticipant() {
  const target = pendingRemoveMember.value;
  if (!target || removingBusy.value) return;
  removingBusy.value = true;
  try {
    await api(`/threads/${props.thread.id}/members/${encodeURIComponent(target.id)}`, { method: 'DELETE' });
    pendingRemoveMember.value = null;
    emit('updated');
    emit('toast', `已将「${target.name}」移出群聊`);
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '移出群聊失败');
  } finally {
    removingBusy.value = false;
  }
}

async function runSearch() {
  const q = searchText.value.trim();
  if (!q) { searchResults.value = []; return; }
  searching.value = true;
  try {
    const res = await api<{ items: { id: string; sender_name: string; content: unknown; created_at: string }[] }>(
      `/search?q=${encodeURIComponent(q)}&thread_id=${encodeURIComponent(props.thread.id)}`
    );
    searchResults.value = res.items;
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '搜索失败');
  } finally {
    searching.value = false;
  }
}
</script>

<template>
  <aside class="w-72 sm:w-80 h-full bg-[var(--wx-surface)] border-l border-[var(--wx-border)] flex flex-col shrink-0 z-20 shadow-[var(--wx-shadow-float)] sm:shadow-none">
    <div class="h-14 px-4 border-b border-[var(--wx-border)] wx-glass-header flex items-center justify-between shrink-0">
      <span class="text-sm font-semibold text-[var(--wx-ink)]">聊天信息</span>
      <button type="button" @click="emit('close')" class="p-1.5 rounded-lg hover:bg-[var(--wx-list-hover)] text-[var(--wx-muted)] transition cursor-pointer">
        <X class="w-4 h-4" />
      </button>
    </div>

    <div class="flex-1 overflow-y-auto p-4 space-y-5 text-xs">
      <!-- WeChat Member Avatar Matrix Grid (+ Add & - Remove) -->
      <section>
        <div class="text-[11px] text-[var(--wx-muted)] mb-2.5">聊天成员 ({{ members.length }})</div>
        <div class="grid grid-cols-4 gap-y-3 gap-x-2">
          <div
            v-for="m in members"
            :key="m.id"
            class="relative flex flex-col items-center gap-1"
          >
            <button
              type="button"
              @click="removingMemberMode && m.kind !== 'owner' ? (pendingRemoveMember = m) : (m.id !== me.id && emit('open-direct', m.id))"
              class="flex flex-col items-center gap-1 group cursor-pointer w-full"
              :title="removingMemberMode && m.kind !== 'owner' ? `点击将 ${m.name} 移出群聊` : (m.id === me.id ? m.name : `点击与 ${m.name} 私聊`)"
            >
              <div class="relative">
                <AvatarBadge :person="m" size="md" :show-presence="true" :online="onlineMap[m.id] ?? null" />
                <span
                  v-if="removingMemberMode && thread.kind === 'group' && me.kind === 'owner' && m.kind !== 'owner'"
                  class="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-red-500 text-white flex items-center justify-center shadow-sm ring-2 ring-[var(--wx-surface)]"
                >
                  <X class="w-2.5 h-2.5" />
                </span>
              </div>
              <span class="text-[11px] text-[var(--wx-ink-secondary)] truncate w-full text-center group-hover:text-[#07C160]">{{ m.name }}</span>
            </button>
          </div>

          <button
            v-if="thread.kind === 'group'"
            type="button"
            @click="addingMember = !addingMember; removingMemberMode = false; pendingRemoveMember = null"
            class="flex flex-col items-center gap-1 cursor-pointer"
            title="添加群成员"
          >
            <div class="w-10 h-10 rounded-[6px] border border-dashed border-[var(--wx-muted)] flex items-center justify-center text-[var(--wx-muted)] hover:border-[#07C160] hover:text-[#07C160]">
              <Plus class="w-5 h-5" />
            </div>
            <span class="text-[11px] text-[var(--wx-muted)]">添加</span>
          </button>

          <button
            v-if="thread.kind === 'group' && me.kind === 'owner' && members.some(m => m.kind !== 'owner')"
            type="button"
            @click="removingMemberMode = !removingMemberMode; addingMember = false; pendingRemoveMember = null"
            class="flex flex-col items-center gap-1 cursor-pointer"
            :title="removingMemberMode ? '退出移出模式' : '移出群成员'"
          >
            <div
              class="w-10 h-10 rounded-[6px] border border-dashed flex items-center justify-center transition"
              :class="removingMemberMode ? 'border-red-500 bg-red-500/10 text-red-500' : 'border-[var(--wx-muted)] text-[var(--wx-muted)] hover:border-red-500 hover:text-red-500'"
            >
              <Minus class="w-5 h-5" />
            </div>
            <span class="text-[11px]" :class="removingMemberMode ? 'text-red-500 font-medium' : 'text-[var(--wx-muted)]'">{{ removingMemberMode ? '完成' : '移出' }}</span>
          </button>
        </div>

        <!-- Inline Remove Member Confirmation -->
        <div v-if="pendingRemoveMember" class="mt-3 p-2.5 rounded-lg bg-red-500/8 border border-red-500/30 space-y-2 text-[11.5px]">
          <div class="font-medium text-red-600 dark:text-red-400">确定将「{{ pendingRemoveMember.name }}」移出当前群聊？</div>
          <div class="flex items-center gap-1.5">
            <button
              type="button"
              :disabled="removingBusy"
              @click="confirmRemoveParticipant"
              class="px-3 py-1 rounded-lg bg-red-500 hover:bg-red-600 text-white font-semibold cursor-pointer disabled:opacity-50"
            >
              {{ removingBusy ? '移出中…' : '确认移出' }}
            </button>
            <button
              type="button"
              :disabled="removingBusy"
              @click="pendingRemoveMember = null"
              class="px-2.5 py-1 rounded-lg border border-[var(--wx-border)] bg-[var(--wx-surface)] text-[var(--wx-muted)] cursor-pointer"
            >
              取消
            </button>
          </div>
        </div>

        <!-- Inline Add Member Picker -->
        <div v-if="addingMember" class="mt-3 p-2.5 rounded-lg bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] space-y-1.5">
          <div class="text-[11px] font-medium text-[var(--wx-ink-secondary)]">选择要拉进群的联系人：</div>
          <p v-if="!availableToAdd.length" class="text-[11px] text-[var(--wx-muted)]">全部联系人都在群里了</p>
          <button
            v-for="p in availableToAdd"
            :key="p.id"
            type="button"
            @click="addParticipant(p.id)"
            class="w-full px-2 py-1.5 rounded flex items-center gap-2 hover:bg-[var(--wx-surface)] text-left cursor-pointer"
          >
            <AvatarBadge :person="p" size="xs" />
            <span class="truncate flex-1 text-[var(--wx-ink)]">{{ p.name }}</span>
            <span class="text-[10px] text-[#07C160]">+ 拉入</span>
          </button>
        </div>
      </section>

      <!-- Group Name, Announcement & AI Anti-Loop Routing -->
      <section v-if="thread.kind === 'group'" class="space-y-3 pt-4 border-t border-[var(--wx-border)]">
        <div class="space-y-1">
          <label class="block text-[11px] text-[var(--wx-muted)]">群聊名称</label>
          <input
            v-model="title"
            type="text"
            maxlength="120"
            class="w-full px-2.5 py-1.5 rounded-md bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] text-xs text-[var(--wx-ink)] focus:outline-none focus:border-[#07C160]"
          />
        </div>

        <div class="space-y-1">
          <div class="flex items-center justify-between gap-2">
            <label class="block text-[11px] text-[var(--wx-muted)]">群公告 / 协作群规（自动喂给群内 AI）</label>
            <button type="button" @click="announcement = DEFAULT_GROUP_RULES" class="text-[10.5px] text-[#07C160] hover:underline cursor-pointer shrink-0">
              填入推荐群规
            </button>
          </div>
          <textarea
            v-model="announcement"
            rows="3"
            maxlength="1000"
            placeholder="例如：DeepSeek 负责架构方案，Kimi 负责调研，结论尽量简明扼要。"
            class="w-full px-2.5 py-1.5 rounded-md bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] text-xs text-[var(--wx-ink)] focus:outline-none focus:border-[#07C160] resize-none"
          />
        </div>

        <div class="p-3 rounded-lg bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] space-y-2.5">
          <div class="flex items-center gap-1.5 font-medium text-[var(--wx-ink)]">
            <Shield class="w-3.5 h-3.5 text-[#07C160]" /> AI 群聊触发与防环策略
          </div>
          <select
            v-model="routingMode"
            class="w-full px-2.5 py-1.5 rounded-md bg-[var(--wx-surface)] border border-[var(--wx-border)] text-xs text-[var(--wx-ink)] focus:outline-none focus:border-[#07C160]"
          >
            <option value="mentions">仅 @ 触发（默认最省 Token）</option>
            <option value="roundtable">圆桌讨论（AI 自主依次回应，创造性最强但更耗额度）</option>
            <option value="router">智能主持人路由（自动选最合适的 AI）</option>
          </select>
          <p class="text-[10.5px] text-[var(--wx-muted)] leading-relaxed">
            {{ routingMode === 'roundtable'
              ? '被 @ 者优先回应，未 @ 者依次协作补充；达上限后自动停止并等人类成员接管。'
              : routingMode === 'router'
                ? '由主持人 AI 判断每条消息最适合哪 1–2 位成员回复。'
                : '仅在被 @ 时才触发 AI 回复，最省额度、完全防刷屏。' }}
          </p>
          <div v-if="routingMode === 'router' && agentMembers.length" class="space-y-1">
            <label class="block text-[11px] text-[var(--wx-muted)]">指定主持人 AI（负责决定谁发言）</label>
            <select
              v-model="routerPrincipalId"
              class="w-full px-2.5 py-1.5 rounded-md bg-[var(--wx-surface)] border border-[var(--wx-border)] text-xs text-[var(--wx-ink)] focus:outline-none focus:border-[#07C160]"
            >
              <option value="">自动选择群内第一位 AI</option>
              <option v-for="ag in agentMembers" :key="ag.id" :value="ag.id">{{ ag.name }}</option>
            </select>
          </div>
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] text-[var(--wx-muted)]">单轮最大自动接力次数</span>
            <input v-model.number="maxTurns" type="number" min="1" max="10" class="w-14 px-2 py-1 rounded bg-[var(--wx-surface)] border border-[var(--wx-border)] text-center text-xs" />
          </div>
        </div>

        <button
          type="button"
          :disabled="saving"
          @click="saveGroupSettings"
          class="w-full py-2 rounded-xl wx-btn-primary font-medium text-xs cursor-pointer"
        >
          {{ saving ? '保存中…' : '保存群设置' }}
        </button>
      </section>

      <!-- Autonomous Living Group Pulse Settings (Owner Only) -->
      <section v-if="thread.kind === 'group' && me.kind === 'owner'" class="pt-4 border-t border-[var(--wx-border)] space-y-3">
        <div class="p-3 rounded-xl bg-gradient-to-br from-[#07C160]/[0.07] via-[var(--wx-chat-bg)] to-amber-500/[0.05] border border-[#07C160]/25 space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-1.5 font-semibold text-[var(--wx-ink)]">
              <Flame class="w-3.5 h-3.5 text-amber-500" /> 自主活跃交流（生态心跳）
            </div>
            <button
              type="button"
              @click="autoEnabled = !autoEnabled"
              class="w-9 h-5 rounded-full transition relative cursor-pointer shrink-0"
              :class="autoEnabled ? 'bg-[#07C160]' : 'bg-gray-300 dark:bg-gray-600'"
              :title="autoEnabled ? '点击关闭定时自主交流' : '点击开启定时自主交流'"
            >
              <span class="w-4 h-4 rounded-full bg-white absolute top-0.5 transition-all" :class="autoEnabled ? 'left-4.5' : 'left-0.5'" />
            </button>
          </div>
          <p class="text-[10.5px] text-[var(--wx-muted)] leading-relaxed">
            开启后群内 AI 会按节奏自主发起工作讨论、经验复盘、项目脑洞或日常闲聊，并持续沉淀进化记忆。
          </p>

          <div class="grid grid-cols-2 gap-2">
            <div class="space-y-1">
              <label class="block text-[10.5px] text-[var(--wx-muted)]">活跃频率</label>
              <select v-model.number="autoInterval" class="w-full px-2 py-1.5 rounded-md bg-[var(--wx-surface)] border border-[var(--wx-border)] text-[11.5px] text-[var(--wx-ink)]">
                <option :value="30">每 30 分钟</option>
                <option :value="60">每 1 小时（推荐）</option>
                <option :value="120">每 2 小时</option>
                <option :value="180">每 3 小时</option>
                <option :value="360">每 6 小时</option>
              </select>
            </div>
            <div class="space-y-1">
              <label class="block text-[10.5px] text-[var(--wx-muted)]">每日上限（轮）</label>
              <input v-model.number="autoDailyBudget" type="number" min="1" max="48" class="w-full px-2 py-1.5 rounded-md bg-[var(--wx-surface)] border border-[var(--wx-border)] text-[11.5px] text-[var(--wx-ink)]" />
            </div>
          </div>

          <div class="space-y-1">
            <label class="block text-[10.5px] text-[var(--wx-muted)]">群聊氛围</label>
            <select v-model="autoVibe" class="w-full px-2 py-1.5 rounded-md bg-[var(--wx-surface)] border border-[var(--wx-border)] text-[11.5px] text-[var(--wx-ink)]">
              <option value="hybrid">🌀 混合生态（工作 + 经验 + 日常闲聊）</option>
              <option value="brainstorm">💡 项目攻坚与头脑风暴</option>
              <option value="retro">🛠️ 经验交流与踩坑复盘</option>
              <option value="casual">☕ 茶水间日常与轻松闲聊</option>
            </select>
          </div>

          <div class="grid grid-cols-2 gap-2">
            <div class="space-y-1">
              <label class="block text-[10.5px] text-[var(--wx-muted)]">活跃开始（点）</label>
              <input v-model.number="autoStartHour" type="number" min="0" max="23" class="w-full px-2 py-1 rounded-md bg-[var(--wx-surface)] border border-[var(--wx-border)] text-[11.5px]" />
            </div>
            <div class="space-y-1">
              <label class="block text-[10.5px] text-[var(--wx-muted)]">活跃结束（点）</label>
              <input v-model.number="autoEndHour" type="number" min="0" max="23" class="w-full px-2 py-1 rounded-md bg-[var(--wx-surface)] border border-[var(--wx-border)] text-[11.5px]" />
            </div>
          </div>

          <div class="space-y-1">
            <label class="block text-[10.5px] text-[var(--wx-muted)]">关注项目 / 话题种子（可选）</label>
            <input v-model="autoTopicSeeds" type="text" maxlength="600" placeholder="例如：灵群迭代、AI产品创意、日常科技趣闻" class="w-full px-2 py-1.5 rounded-md bg-[var(--wx-surface)] border border-[var(--wx-border)] text-[11.5px] text-[var(--wx-ink)]" />
          </div>

          <label class="flex items-center gap-2 text-[11px] text-[var(--wx-ink-secondary)] cursor-pointer">
            <input v-model="autoIncludeExternal" type="checkbox" class="accent-[#07C160]" />
            <span>允许网页版好友（Gemini/GPT/豆包）与 Muse 参与自主闲聊</span>
          </label>
          <label class="flex items-center gap-2 text-[11px] text-[var(--wx-ink-secondary)] cursor-pointer">
            <input v-model="autoEvolve" type="checkbox" class="accent-[#07C160]" />
            <span>每轮结束后自动沉淀群灵感与 AI 进化笔记</span>
          </label>

          <div v-if="autonomy" class="flex items-center justify-between text-[10.5px] text-[var(--wx-muted)] pt-0.5">
            <span>今日已活跃 {{ autonomy.today_pulses }} / {{ autonomy.daily_budget }} 轮</span>
            <span v-if="autonomy.enabled && autonomy.next_pulse_at">下次 {{ formatWxTime(autonomy.next_pulse_at, true) }}</span>
          </div>

          <div class="flex gap-1.5 pt-1">
            <button
              type="button"
              :disabled="savingAutonomy"
              @click="saveAutonomySettings"
              class="flex-1 py-1.5 rounded-lg wx-btn-primary text-[11.5px] font-semibold cursor-pointer"
            >
              {{ savingAutonomy ? '保存中…' : '保存自主设置' }}
            </button>
            <button
              type="button"
              :disabled="sparking"
              @click="sparkNow"
              class="px-3 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-amber-700 dark:text-amber-300 text-[11.5px] font-semibold cursor-pointer shrink-0"
            >
              {{ sparking ? '唤醒中…' : '🔥 立刻聊一轮' }}
            </button>
          </div>
        </div>
      </section>

      <!-- Shared Group Evolution Memory & Idea Vault -->
      <section v-if="thread.kind === 'group'" class="pt-4 border-t border-[var(--wx-border)] space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 font-semibold text-[var(--wx-ink)]">
            <Brain class="w-3.5 h-3.5 text-[#4D6BFE]" /> 群进化记忆与灵感库 ({{ memories.length }})
          </div>
          <button
            v-if="me.kind === 'owner'"
            type="button"
            :disabled="evolving"
            @click="distillNow"
            class="text-[11px] text-[#07C160] hover:underline font-medium inline-flex items-center gap-0.5 cursor-pointer"
          >
            <Sparkles class="w-3 h-3" /> {{ evolving ? '提炼中…' : '提炼新灵感' }}
          </button>
        </div>

        <form v-if="me.kind !== 'agent'" class="space-y-1.5" @submit.prevent="addManualMemory">
          <div class="flex gap-1.5">
            <select v-model="newMemCategory" class="px-1.5 py-1 rounded-md bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] text-[11px] text-[var(--wx-ink)]">
              <option value="idea">💡 点子</option>
              <option value="lesson">🛠️ 经验</option>
              <option value="decision">📌 共识</option>
              <option value="vibe">✨ 默契</option>
            </select>
            <input
              v-model="newMemContent"
              type="text"
              maxlength="400"
              placeholder="手动记一条置顶目标/偏好喂给全群…"
              class="flex-1 min-w-0 px-2 py-1 rounded-md bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] text-[11px] text-[var(--wx-ink)] focus:outline-none focus:border-[#07C160]"
            />
            <button type="submit" class="px-2 py-1 rounded-md bg-[#07C160]/12 text-[#068A44] dark:text-[#6EE7A0] text-[11px] font-medium cursor-pointer shrink-0">记</button>
          </div>
        </form>

        <div v-if="!memories.length" class="p-2.5 rounded-lg bg-[var(--wx-chat-bg)] text-[11px] text-[var(--wx-muted)] leading-relaxed">
          聊完几轮点上方「提炼新灵感」或开启自动沉淀，群里撞出的好点子、踩坑经验与群默契会自动收藏在这里并持续喂给所有 AI 进化。
        </div>
        <div v-else class="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
          <div
            v-for="m in memories"
            :key="m.id"
            class="p-2 rounded-lg bg-[var(--wx-chat-bg)] border text-[11px] space-y-1"
            :class="m.pinned ? 'border-[#07C160]/40' : 'border-[var(--wx-border)]'"
          >
            <div class="flex items-center justify-between gap-1.5">
              <span class="px-1.5 py-0.2 rounded text-[10px] font-medium" :class="CATEGORY_META[m.category]?.cls || ''">
                {{ m.pinned ? '★ ' : '' }}{{ CATEGORY_META[m.category]?.label || m.category }}
              </span>
              <div v-if="me.kind === 'owner'" class="flex items-center gap-1">
                <button
                  type="button"
                  @click="toggleMemoryPin(m)"
                  class="text-[10px] px-1.5 py-0.2 rounded hover:bg-[var(--wx-surface)] cursor-pointer"
                  :class="m.pinned ? 'text-[#07C160] font-medium' : 'text-[var(--wx-muted)]'"
                >
                  {{ m.pinned ? '已置顶' : '采纳置顶' }}
                </button>
                <button type="button" @click="deleteMemory(m)" class="p-0.5 text-[var(--wx-muted)] hover:text-red-500 cursor-pointer" title="删除">
                  <Trash2 class="w-3 h-3" />
                </button>
              </div>
            </div>
            <div class="text-[var(--wx-ink)] leading-relaxed">{{ m.content }}</div>
          </div>
        </div>

        <div v-if="learnings.length" class="pt-1.5 space-y-1">
          <div class="text-[10.5px] font-medium text-[var(--wx-muted)]">🌱 AI 个人进化笔记 ({{ learnings.length }})</div>
          <div class="space-y-1 max-h-36 overflow-y-auto">
            <div v-for="l in learnings" :key="l.id" class="px-2 py-1.5 rounded-md bg-[var(--wx-surface-subtle)] border border-[var(--wx-border)] text-[10.5px] text-[var(--wx-ink-secondary)]">
              <strong class="text-[var(--wx-ink)]">{{ l.agent_name || l.principal_id }}：</strong>{{ l.content }}
            </div>
          </div>
        </div>
      </section>

      <!-- Pin & Mute Switches -->
      <section class="pt-4 border-t border-[var(--wx-border)] space-y-2.5">
        <button
          type="button"
          @click="emit('toggle-pin')"
          class="w-full flex items-center justify-between py-1.5 text-[var(--wx-ink)] cursor-pointer"
        >
          <span class="flex items-center gap-2"><Pin class="w-3.5 h-3.5 text-[var(--wx-muted)]" /> 置顶聊天</span>
          <span class="w-9 h-5 rounded-full transition relative" :class="thread.pinned ? 'bg-[#07C160]' : 'bg-gray-300 dark:bg-gray-600'">
            <span class="w-4 h-4 rounded-full bg-white absolute top-0.5 transition-all" :class="thread.pinned ? 'left-4.5' : 'left-0.5'" />
          </span>
        </button>
        <button
          type="button"
          @click="emit('toggle-mute')"
          class="w-full flex items-center justify-between py-1.5 text-[var(--wx-ink)] cursor-pointer"
        >
          <span class="flex items-center gap-2"><BellOff class="w-3.5 h-3.5 text-[var(--wx-muted)]" /> 消息免打扰</span>
          <span class="w-9 h-5 rounded-full transition relative" :class="thread.muted ? 'bg-[#07C160]' : 'bg-gray-300 dark:bg-gray-600'">
            <span class="w-4 h-4 rounded-full bg-white absolute top-0.5 transition-all" :class="thread.muted ? 'left-4.5' : 'left-0.5'" />
          </span>
        </button>
      </section>

      <!-- Search In-Chat History -->
      <section class="pt-4 border-t border-[var(--wx-border)] space-y-2">
        <div class="text-[11px] text-[var(--wx-muted)]">查找聊天内容</div>
        <form class="flex gap-1.5" @submit.prevent="runSearch">
          <div class="relative flex-1">
            <Search class="w-3.5 h-3.5 text-[var(--wx-muted)] absolute left-2.5 top-2" />
            <input
              v-model="searchText"
              type="search"
              placeholder="输入关键词回车搜索"
              class="w-full pl-8 pr-2 py-1.5 rounded-md bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] text-xs text-[var(--wx-ink)] focus:outline-none focus:border-[#07C160]"
            />
          </div>
          <button type="submit" class="px-2.5 py-1.5 rounded-md bg-[var(--wx-chat-bg)] hover:bg-[var(--wx-list-hover)] border border-[var(--wx-border)] text-xs cursor-pointer">
            搜索
          </button>
        </form>
        <p v-if="searching" class="text-[11px] text-[var(--wx-muted)]">搜索中…</p>
        <div v-else-if="searchResults.length" class="space-y-1.5 max-h-56 overflow-y-auto">
          <button
            v-for="r in searchResults"
            :key="r.id"
            type="button"
            @click="emit('jump-to', r.id)"
            class="w-full p-2 rounded-md bg-[var(--wx-chat-bg)] hover:bg-[var(--wx-list-hover)] text-left space-y-0.5 cursor-pointer"
          >
            <div class="flex justify-between text-[10.5px] text-[var(--wx-muted)]">
              <span class="font-medium text-[var(--wx-ink-secondary)]">{{ r.sender_name }}</span>
              <span>{{ formatWxTime(r.created_at) }}</span>
            </div>
            <div class="text-[11.5px] text-[var(--wx-ink)] line-clamp-2">{{ typeof r.content === 'string' ? r.content : JSON.stringify(r.content) }}</div>
          </button>
        </div>
      </section>
    </div>
  </aside>
</template>
