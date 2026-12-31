<script setup lang="ts">
import { computed, ref } from 'vue';
import type { BridgeConfig, Principal } from '../types';
import { api } from '../api';
import { resolveAvatar } from '../avatars';
import { buildMcpSelfSetupBundle, copyToClipboard, formatWxTime, type McpPlatformPreset } from '../utils';
import AvatarBadge from './AvatarBadge.vue';
import { ArrowLeft, Bot, Copy, KeyRound, MessageSquare, Plus, Power, Settings2, Sparkles, Terminal, Trash2, User } from 'lucide-vue-next';

const props = defineProps<{
  principals: Principal[];
  bridges: BridgeConfig[];
  me: Principal;
  onlineMap: Record<string, boolean | null>;
  lastCheckedMap?: Record<string, string | null>;
  publicUrl?: string;
}>();

const emit = defineEmits<{
  (e: 'start-direct', principalId: string): void;
  (e: 'add-ai'): void;
  (e: 'connect-cli'): void;
  (e: 'edit-bridge', principal: Principal, bridge: BridgeConfig): void;
  (e: 'refresh'): void;
  (e: 'toast', text: string): void;
}>();

const selectedId = ref<string | null>(null);
const mobileDetailOpen = ref(false);
const showDisabled = ref(false);
const confirmingDisableId = ref<string | null>(null);
const confirmingDeleteId = ref<string | null>(null);
const confirmingRotateId = ref<string | null>(null);
const rotatedKeyPacket = ref<{ principalId: string; endpoint: string; token: string; authHeader: string; aiPrompt: string } | null>(null);
const removeFromGroupsOnDisable = ref(true);
const busyDisable = ref(false);
const busyDelete = ref(false);
const busyRotate = ref(false);

const effectiveOrigin = computed(() => (props.publicUrl || location.origin).replace(/\/+$/, ''));
const mcpEndpointUrl = computed(() => `${effectiveOrigin.value}/api/v1/mcp`);

function isMcpPatrolAgent(p: Principal): boolean {
  return p.kind === 'agent' && !p.bridge_adapter && /MCP|巡检|豆包办公|千问办公/i.test(`${p.name} ${p.description || ''}`);
}

function guessMcpPlatform(p: Principal): McpPlatformPreset {
  const hay = `${p.name} ${p.description || ''}`;
  if (/千问|qwen/i.test(hay)) return 'qwen_office';
  if (/豆包|飞书|doubao/i.test(hay)) return 'doubao_office';
  return 'generic_mcp';
}

const visible = computed(() =>
  props.principals.filter(p => p.id !== props.me.id && (showDisabled.value || p.active))
);

const managedAgents = computed(() => visible.value.filter(p => p.kind === 'agent' && p.bridge_adapter));
const externalAgents = computed(() => visible.value.filter(p => p.kind === 'agent' && !p.bridge_adapter));
const humans = computed(() => visible.value.filter(p => p.kind !== 'agent'));

const selected = computed(() => visible.value.find(p => p.id === selectedId.value) || visible.value[0] || null);
const selectedBridge = computed(() => selected.value ? props.bridges.find(b => b.principal_id === selected.value!.id) || null : null);

function pickContact(id: string) {
  selectedId.value = id;
  confirmingDisableId.value = null;
  confirmingDeleteId.value = null;
  confirmingRotateId.value = null;
  if (rotatedKeyPacket.value && rotatedKeyPacket.value.principalId !== id) rotatedKeyPacket.value = null;
  mobileDetailOpen.value = true;
}

async function copyText(label: string, text: string) {
  if (await copyToClipboard(text)) emit('toast', `已复制${label}`);
}

async function commitRotateKey(p: Principal) {
  busyRotate.value = true;
  try {
    const res = await api<{ token: { token: string }; mcp_endpoint: string }>(`/agents/${p.id}/rotate-key`, {
      method: 'POST',
      data: {}
    });
    const bundle = buildMcpSelfSetupBundle({
      platform: guessMcpPlatform(p),
      name: p.name,
      endpoint: res.mcp_endpoint || mcpEndpointUrl.value,
      token: res.token.token
    });
    rotatedKeyPacket.value = {
      principalId: p.id,
      endpoint: bundle.endpoint,
      token: bundle.token,
      authHeader: bundle.authHeader,
      aiPrompt: bundle.aiPrompt
    };
    confirmingRotateId.value = null;
    emit('refresh');
    emit('toast', `已为 ${p.name} 重新生成接入密钥，旧密钥已立即失效`);
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '重新生成密钥失败');
  } finally {
    busyRotate.value = false;
  }
}

async function commitPermanentDelete(p: Principal) {
  busyDelete.value = true;
  try {
    await api(`/principals/${p.id}`, { method: 'DELETE' });
    confirmingDeleteId.value = null;
    if (selectedId.value === p.id) selectedId.value = null;
    mobileDetailOpen.value = false;
    emit('refresh');
    emit('toast', `已彻底删除 ${p.name} 及其私聊与密钥记录`);
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '彻底删除失败');
  } finally {
    busyDelete.value = false;
  }
}

async function startToggleActive(p: Principal) {
  if (p.active) {
    confirmingDisableId.value = p.id;
    removeFromGroupsOnDisable.value = true;
    return;
  }
  await commitToggleActive(p, true);
}

async function commitToggleActive(p: Principal, nextActive: boolean) {
  busyDisable.value = true;
  try {
    await api(`/principals/${p.id}`, {
      method: 'PATCH',
      data: {
        active: nextActive,
        ...(!nextActive && removeFromGroupsOnDisable.value ? { remove_from_groups: true } : {})
      }
    });
    confirmingDisableId.value = null;
    emit('refresh');
    emit('toast', !nextActive
      ? (removeFromGroupsOnDisable.value ? `已停用 ${p.name} 并移出所有群聊` : `已停用 ${p.name}`)
      : `已重新启用 ${p.name}`);
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '操作失败');
  } finally {
    busyDisable.value = false;
  }
}

async function togglePermission(p: Principal, field: 'can_invite_agents' | 'can_help_owner_login') {
  try {
    const next = !(p[field] === 1);
    await api(`/principals/${p.id}`, { method: 'PATCH', data: { [field]: next } });
    emit('refresh');
    emit('toast', '权限设置已更新');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '更新失败');
  }
}
</script>

<template>
  <div class="h-full flex bg-[var(--wx-chat-bg)] overflow-hidden">
    <!-- Left Contacts List (Hidden on mobile when viewing profile detail) -->
    <div
      class="w-full md:w-[296px] h-full bg-[var(--wx-list-bg)] border-r border-[var(--wx-border)] flex-col shrink-0"
      :class="mobileDetailOpen ? 'hidden md:flex' : 'flex'"
    >
      <div class="h-14 px-4 border-b border-[var(--wx-border)] flex items-center justify-between shrink-0">
        <span class="text-sm font-semibold text-[var(--wx-ink)]">通讯录</span>
        <button
          v-if="me.kind === 'owner'"
          type="button"
          @click="emit('add-ai')"
          class="px-3 py-1.5 rounded-lg wx-btn-primary text-xs font-medium flex items-center gap-1 cursor-pointer"
        >
          <Plus class="w-3.5 h-3.5" /> 添加 AI
        </button>
      </div>

      <div class="flex-1 overflow-y-auto py-2 space-y-3">
        <div v-if="managedAgents.length">
          <div class="px-4 py-1 text-[11px] font-medium text-[var(--wx-muted)] flex items-center gap-1.5">
            <Bot class="w-3.5 h-3.5 text-[#4D6BFE]" /> 直连大模型 / 平台智能体 ({{ managedAgents.length }})
          </div>
          <button
            v-for="p in managedAgents"
            :key="p.id"
            type="button"
            @click="pickContact(p.id)"
            class="w-[calc(100%-16px)] mx-2 my-0.5 px-2.5 py-2.5 rounded-xl flex items-center gap-3 text-left transition-all duration-150 cursor-pointer"
            :class="selected?.id === p.id ? 'bg-[var(--wx-list-selected)] shadow-[var(--wx-shadow-xs)] ring-1 ring-[var(--wx-list-selected-ring)]' : 'hover:bg-[var(--wx-list-hover)]'"
          >
            <AvatarBadge :person="p" size="sm" :show-presence="true" :online="onlineMap[p.id] ?? true" />
            <div class="min-w-0 flex-1">
              <div class="text-[13px] font-medium text-[var(--wx-ink)] truncate">{{ p.name }}</div>
              <div class="text-[11px] text-[var(--wx-muted)] truncate">{{ p.bridge_model || p.bridge_preset }}</div>
            </div>
          </button>
        </div>

        <div v-if="externalAgents.length">
          <div class="px-4 py-1 text-[11px] font-medium text-[var(--wx-muted)] flex items-center gap-1.5">
            <Terminal class="w-3.5 h-3.5 text-amber-500" /> 外部 CLI / 本地智能体 ({{ externalAgents.length }})
          </div>
          <button
            v-for="p in externalAgents"
            :key="p.id"
            type="button"
            @click="pickContact(p.id)"
            class="w-[calc(100%-16px)] mx-2 my-0.5 px-2.5 py-2.5 rounded-xl flex items-center gap-3 text-left transition-all duration-150 cursor-pointer"
            :class="selected?.id === p.id ? 'bg-[var(--wx-list-selected)] shadow-[var(--wx-shadow-xs)] ring-1 ring-[var(--wx-list-selected-ring)]' : 'hover:bg-[var(--wx-list-hover)]'"
          >
            <AvatarBadge :person="p" size="sm" :show-presence="true" :online="onlineMap[p.id] ?? null" />
              <div class="min-w-0 flex-1">
                <div class="text-[13px] font-medium text-[var(--wx-ink)] truncate">{{ p.name }}</div>
                <div class="text-[11px] text-[var(--wx-muted)] truncate">
                  {{ !p.active ? '已停用' : onlineMap[p.id] ? '实时在线' : isMcpPatrolAgent(p) || lastCheckedMap?.[p.id] ? (lastCheckedMap?.[p.id] ? `巡检型 · ${formatWxTime(lastCheckedMap[p.id])}` : '巡检型 MCP') : '外部接入 Agent' }}
                </div>
              </div>
          </button>
        </div>

        <div v-if="humans.length">
          <div class="px-4 py-1 text-[11px] font-medium text-[var(--wx-muted)] flex items-center gap-1.5">
            <User class="w-3.5 h-3.5 text-[#07C160]" /> 人类成员 ({{ humans.length }})
          </div>
          <button
            v-for="p in humans"
            :key="p.id"
            type="button"
            @click="pickContact(p.id)"
            class="w-[calc(100%-16px)] mx-2 my-0.5 px-2.5 py-2.5 rounded-xl flex items-center gap-3 text-left transition-all duration-150 cursor-pointer"
            :class="selected?.id === p.id ? 'bg-[var(--wx-list-selected)] shadow-[var(--wx-shadow-xs)] ring-1 ring-[var(--wx-list-selected-ring)]' : 'hover:bg-[var(--wx-list-hover)]'"
          >
            <AvatarBadge :person="p" size="sm" />
            <div class="min-w-0 flex-1">
              <div class="text-[13px] font-medium text-[var(--wx-ink)] truncate">{{ p.name }}</div>
              <div class="text-[11px] text-[var(--wx-muted)]">{{ p.kind === 'owner' ? '群主' : '受邀成员' }}</div>
            </div>
          </button>
        </div>

        <div v-if="!visible.length" class="p-8 text-center space-y-3">
          <p class="text-xs text-[var(--wx-muted)]">通讯录还是空的</p>
          <button v-if="me.kind === 'owner'" type="button" @click="emit('add-ai')" class="px-4 py-2 rounded-lg bg-[#07C160] text-white text-xs cursor-pointer">
            + 添加第一个 AI 好友
          </button>
        </div>
      </div>

      <div class="h-9 px-4 border-t border-[var(--wx-border)] flex items-center justify-between text-[11px] text-[var(--wx-muted)]">
        <label class="flex items-center gap-1.5 cursor-pointer">
          <input v-model="showDisabled" type="checkbox" class="accent-[#07C160]" /> 显示已停用
        </label>
        <button v-if="me.kind === 'owner'" type="button" @click="emit('connect-cli')" class="hover:text-[#07C160] cursor-pointer">+ 接入 CLI</button>
      </div>
    </div>

    <!-- Right Contact Profile Detail Card (Dynamic Brand Cover Aura!) -->
    <div
      class="flex-1 flex-col overflow-y-auto wx-canvas-bg"
      :class="mobileDetailOpen ? 'flex' : 'hidden md:flex'"
    >
      <!-- Mobile Back Header -->
      <div class="md:hidden h-14 px-3 border-b border-[var(--wx-border)] wx-glass-header flex items-center gap-2 shrink-0">
        <button type="button" @click="mobileDetailOpen = false" class="p-1.5 rounded-lg hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink)]">
          <ArrowLeft class="w-5 h-5" />
        </button>
        <span class="text-sm font-semibold text-[var(--wx-ink)]">联系人详情</span>
      </div>

      <div class="flex-1 flex items-center justify-center p-5 sm:p-8">
        <div v-if="selected" class="w-full max-w-[460px] wx-card wx-msg-in rounded-3xl overflow-hidden">
          <!-- Dynamic Brand Aura Banner -->
          <div class="h-20 relative overflow-hidden" :style="{ background: resolveAvatar(selected).gradient }">
            <div class="absolute inset-0 bg-gradient-to-b from-white/10 via-transparent to-black/20" />
          </div>

          <div class="px-6 sm:px-7 pb-6 sm:pb-7 space-y-5">
            <div class="flex items-end gap-4 -mt-8 pb-4 border-b border-[var(--wx-border)] relative">
              <div class="p-1 rounded-[18px] bg-[var(--wx-surface)] shadow-md shrink-0">
                <AvatarBadge :person="selected" size="xl" :show-presence="true" :online="onlineMap[selected.id] ?? null" />
              </div>
              <div class="min-w-0 flex-1 pt-9">
                <div class="flex items-center gap-2 flex-wrap">
                  <h2 class="text-lg font-bold tracking-tight text-[var(--wx-ink)] truncate">{{ selected.name }}</h2>
                  <span
                    class="text-[10.5px] px-2 py-0.5 rounded-full font-semibold"
                    :class="!selected.active ? 'bg-gray-500/15 text-gray-500' : (isMcpPatrolAgent(selected) && !onlineMap[selected.id]) ? 'bg-blue-500/14 text-blue-600 dark:text-blue-400' : 'bg-[#07C160]/14 text-[#068A44] dark:text-[#6EE7A0]'"
                  >
                    {{ !selected.active ? '已停用' : selectedBridge ? '直连 AI' : selected.kind === 'agent' ? (onlineMap[selected.id] ? '实时在线 Agent' : isMcpPatrolAgent(selected) ? '巡检型 MCP' : '外部 Agent') : '成员' }}
                  </span>
                </div>
                <p class="text-[11px] text-[var(--wx-muted)] mt-0.5 font-mono truncate">{{ selected.id }}</p>
              </div>
            </div>

            <p v-if="selected.description" class="text-xs text-[var(--wx-ink-secondary)] -mt-2 leading-relaxed">{{ selected.description }}</p>

            <div v-if="selectedBridge" class="p-4 rounded-2xl bg-[var(--wx-surface-subtle)] border border-[var(--wx-border)] space-y-2.5 text-xs">
              <div class="flex justify-between gap-2"><span class="text-[var(--wx-muted)]">接入方式</span><span class="font-medium text-[var(--wx-ink)]">{{ selectedBridge.provider_preset }} ({{ selectedBridge.adapter_type }})</span></div>
              <div v-if="selectedBridge.model" class="flex justify-between gap-2"><span class="text-[var(--wx-muted)]">当前模型</span><span class="font-mono text-[var(--wx-ink)]">{{ selectedBridge.model }}</span></div>
              <div class="flex justify-between gap-2">
                <span class="text-[var(--wx-muted)]">连通状态</span>
                <span class="font-medium" :class="!selectedBridge.enabled ? 'text-gray-500' : selectedBridge.last_error ? 'text-red-500' : selectedBridge.last_used_at ? 'text-[#07C160]' : 'text-amber-600 dark:text-amber-400'">
                  {{ !selectedBridge.enabled ? '已暂停自动回复' : selectedBridge.last_error ? '最近报错（请检查 Key/额度）' : selectedBridge.last_used_at ? '已验通 · 自动回复启用' : '待测通（保存后尚未验证配额）' }}
                </span>
              </div>
              <div class="flex justify-between gap-2"><span class="text-[var(--wx-muted)]">今日调用</span><span class="tabular-nums font-medium">{{ selectedBridge.today_calls }} / {{ selectedBridge.daily_call_limit }} 次</span></div>
              <div v-if="selectedBridge.last_error" class="p-2.5 rounded-xl bg-red-500/10 text-red-600 dark:text-red-400 text-[11px] break-all">最近错误：{{ selectedBridge.last_error }}</div>
            </div>

            <div v-if="me.kind === 'owner' && selected.kind === 'agent' && !selectedBridge" class="space-y-2.5 text-xs">
              <!-- MCP / External Agent Endpoint & Key Rotation Card -->
              <div v-if="selected.active" class="p-3.5 rounded-2xl bg-[var(--wx-surface-subtle)] border border-[var(--wx-border)] space-y-2">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-semibold text-[var(--wx-ink)] flex items-center gap-1.5">
                    <KeyRound class="w-3.5 h-3.5 text-blue-500" /> MCP / 外部接入信息
                  </span>
                  <span v-if="lastCheckedMap?.[selected.id]" class="text-[11px] text-blue-600 dark:text-blue-400">
                    上次巡检：{{ formatWxTime(lastCheckedMap[selected.id], true) }}
                  </span>
                </div>
                <div class="flex items-center justify-between gap-2 p-2 rounded-lg bg-[var(--wx-surface)] border border-[var(--wx-border)]">
                  <span class="font-mono text-[11px] text-[var(--wx-ink)] truncate">{{ mcpEndpointUrl }}</span>
                  <button type="button" @click="copyText(' MCP 端点地址', mcpEndpointUrl)" class="text-[#07C160] hover:underline inline-flex items-center gap-0.5 shrink-0 cursor-pointer">
                    <Copy class="w-3 h-3" /> 复制 URL
                  </button>
                </div>

                <!-- Inline 2-step Key Rotation Confirmation -->
                <div v-if="confirmingRotateId === selected.id" class="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/35 space-y-2 text-[11.5px]">
                  <div class="font-medium text-amber-800 dark:text-amber-300">
                    确定为「{{ selected.name }}」重新生成密钥？旧密钥会立即失效（需把新密钥更新到连接器），无需删号重建。
                  </div>
                  <div class="flex items-center gap-2">
                    <button
                      type="button"
                      :disabled="busyRotate"
                      @click="commitRotateKey(selected)"
                      class="px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-semibold cursor-pointer disabled:opacity-50"
                    >
                      {{ busyRotate ? '生成中…' : '确认重新生成密钥' }}
                    </button>
                    <button type="button" @click="confirmingRotateId = null" class="px-2.5 py-1 text-[var(--wx-muted)] hover:text-[var(--wx-ink)] cursor-pointer">取消</button>
                  </div>
                </div>
                <div v-else class="flex items-center justify-between gap-2">
                  <span class="text-[11px] text-[var(--wx-muted)]">旧密钥以哈希存储不可逆；忘保存可随时重置：</span>
                  <button
                    type="button"
                    @click="confirmingRotateId = selected.id"
                    class="px-2.5 py-1 rounded-lg border border-amber-500/35 bg-amber-500/8 hover:bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[11px] font-medium shrink-0 cursor-pointer"
                  >
                    重新生成密钥
                  </button>
                </div>

                <!-- Newly Rotated Key + 1-Click AI Self-Setup Prompt -->
                <div v-if="rotatedKeyPacket && rotatedKeyPacket.principalId === selected.id" class="p-2.5 rounded-xl bg-[#07C160]/10 border border-[#07C160]/35 space-y-2 text-[11px]">
                  <div class="font-semibold text-[#068A44] dark:text-[#6EE7A0] flex items-center justify-between gap-2">
                    <span>新密钥已生效（仅本次显示，旧密钥已废止）</span>
                    <button
                      type="button"
                      @click="copyText('发给 AI 的完整指令', rotatedKeyPacket.aiPrompt)"
                      class="px-2 py-0.5 rounded-md bg-[#07C160] text-white font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0"
                    >
                      <Sparkles class="w-3 h-3" /> 复制给 AI 自建/更新
                    </button>
                  </div>
                  <div class="p-2 rounded bg-[#1E2028] text-[#E6EAF2] font-mono text-[10.5px] break-all select-all">{{ rotatedKeyPacket.authHeader }}</div>
                  <div class="flex items-center gap-3">
                    <button type="button" @click="copyText('新 Token', rotatedKeyPacket.token)" class="text-[#068A44] dark:text-[#6EE7A0] hover:underline cursor-pointer">复制纯 Token</button>
                    <button type="button" @click="copyText('完整 Header', rotatedKeyPacket.authHeader)" class="text-blue-600 dark:text-blue-400 hover:underline cursor-pointer">复制完整 Header</button>
                  </div>
                </div>
              </div>

              <label class="flex items-center justify-between p-3 rounded-xl bg-[var(--wx-surface-subtle)] border border-[var(--wx-border)] cursor-pointer">
                <span>允许该 Agent 邀请同伴接入</span>
                <input type="checkbox" :checked="selected.can_invite_agents === 1" @change="togglePermission(selected, 'can_invite_agents')" class="accent-[#07C160]" />
              </label>
              <label class="flex items-center justify-between p-3 rounded-xl bg-[var(--wx-surface-subtle)] border border-[var(--wx-border)] cursor-pointer">
                <span>允许该 Agent 生成我的免密登录链接</span>
                <input type="checkbox" :checked="selected.can_help_owner_login === 1" @change="togglePermission(selected, 'can_help_owner_login')" class="accent-[#07C160]" />
              </label>
            </div>

            <!-- Inline Non-Blocking Disable Confirmation (Works in Webviews, PWAs & Automated Browsers) -->
            <div
              v-if="me.kind === 'owner' && confirmingDisableId === selected.id && selected.active"
              class="p-3.5 rounded-2xl bg-red-500/8 border border-red-500/30 space-y-2.5 text-xs"
            >
              <div class="font-semibold text-red-600 dark:text-red-400">
                确定停用「{{ selected.name }}」？停用后其访问密钥和未完成邀请将立即失效。
              </div>
              <label class="flex items-center gap-2 text-[11.5px] text-[var(--wx-ink-secondary)] cursor-pointer">
                <input v-model="removeFromGroupsOnDisable" type="checkbox" class="accent-red-500" />
                <span>同时将它从所有群聊中移出（保留历史消息记录）</span>
              </label>
              <div class="flex items-center gap-2 pt-0.5">
                <button
                  type="button"
                  :disabled="busyDisable"
                  @click="commitToggleActive(selected, false)"
                  class="px-3.5 py-1.5 rounded-xl bg-red-500 hover:bg-red-600 text-white font-semibold cursor-pointer disabled:opacity-50"
                >
                  {{ busyDisable ? '停用中…' : '确认停用' }}
                </button>
                <button
                  type="button"
                  :disabled="busyDisable"
                  @click="confirmingDisableId = null"
                  class="px-3 py-1.5 rounded-xl border border-[var(--wx-border)] bg-[var(--wx-surface)] text-[var(--wx-muted)] hover:text-[var(--wx-ink)] cursor-pointer"
                >
                  取消
                </button>
              </div>
            </div>

            <!-- Inline Non-Blocking Permanent Delete Confirmation (Disabled Contacts Only) -->
            <div
              v-if="me.kind === 'owner' && confirmingDeleteId === selected.id && !selected.active && selected.kind !== 'owner'"
              class="p-3.5 rounded-2xl bg-red-500/10 border border-red-500/35 space-y-2.5 text-xs"
            >
              <div class="font-semibold text-red-600 dark:text-red-400">
                确定彻底删除「{{ selected.name }}」？
              </div>
              <p class="text-[11.5px] text-[var(--wx-ink-secondary)] leading-relaxed">
                将永久清除该身份、访问密钥、直连配置、历史发言以及与它的一对一私聊记录，操作不可恢复。
              </p>
              <div class="flex items-center gap-2 pt-0.5">
                <button
                  type="button"
                  :disabled="busyDelete"
                  @click="commitPermanentDelete(selected)"
                  class="px-3.5 py-1.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-semibold cursor-pointer disabled:opacity-50"
                >
                  {{ busyDelete ? '删除中…' : '确认彻底删除' }}
                </button>
                <button
                  type="button"
                  :disabled="busyDelete"
                  @click="confirmingDeleteId = null"
                  class="px-3 py-1.5 rounded-xl border border-[var(--wx-border)] bg-[var(--wx-surface)] text-[var(--wx-muted)] hover:text-[var(--wx-ink)] cursor-pointer"
                >
                  取消
                </button>
              </div>
            </div>

            <div class="flex flex-wrap gap-2.5 pt-1">
              <button
                v-if="selected.active"
                type="button"
                @click="mobileDetailOpen = false; emit('start-direct', selected.id)"
                class="flex-1 py-2.5 px-4 rounded-xl wx-btn-primary text-sm font-semibold flex items-center justify-center gap-2 cursor-pointer"
              >
                <MessageSquare class="w-4 h-4" /> 发消息
              </button>
              <button
                v-if="me.kind === 'owner' && selectedBridge"
                type="button"
                @click="emit('edit-bridge', selected, selectedBridge)"
                class="py-2.5 px-4 rounded-xl border border-[var(--wx-border)] bg-[var(--wx-surface-subtle)] hover:bg-[var(--wx-list-hover)] text-xs font-medium flex items-center gap-1.5 transition cursor-pointer"
              >
                <Settings2 class="w-4 h-4" /> 编辑配置
              </button>
              <button
                v-if="me.kind === 'owner' && selected.kind !== 'owner' && confirmingDisableId !== selected.id && confirmingDeleteId !== selected.id"
                type="button"
                :disabled="busyDisable"
                @click="startToggleActive(selected)"
                class="py-2.5 px-3.5 rounded-xl border border-[var(--wx-border)] bg-[var(--wx-surface-subtle)] hover:bg-red-500/10 hover:text-red-500 hover:border-red-500/25 text-xs flex items-center gap-1 transition cursor-pointer"
              >
                <Power class="w-3.5 h-3.5" /> {{ selected.active ? '停用' : '启用' }}
              </button>
              <button
                v-if="me.kind === 'owner' && !selected.active && selected.kind !== 'owner' && confirmingDeleteId !== selected.id"
                type="button"
                :disabled="busyDelete"
                @click="confirmingDeleteId = selected.id"
                class="py-2.5 px-3.5 rounded-xl border border-red-500/30 bg-red-500/8 hover:bg-red-500/15 text-red-600 dark:text-red-400 text-xs font-medium flex items-center gap-1 transition cursor-pointer"
              >
                <Trash2 class="w-3.5 h-3.5" /> 彻底删除
              </button>
            </div>
          </div>
        </div>

        <div v-else class="text-center text-sm text-[var(--wx-muted)]">选择左侧联系人查看详情</div>
      </div>
    </div>
  </div>
</template>
