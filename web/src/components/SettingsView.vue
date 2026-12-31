<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import type { BridgeConfig, Principal } from '../types';
import { allPages, api } from '../api';
import { copyToClipboard, formatWxTime } from '../utils';
import AvatarBadge from './AvatarBadge.vue';
import {
  Activity, Copy, Download, KeyRound, Loader2, LogOut, Moon, Plus, RefreshCw, ShieldCheck, Sun, Trash2, Upload, UserPlus, Volume2, VolumeX
} from 'lucide-vue-next';

const props = defineProps<{
  me: Principal;
  principals: Principal[];
  bridges: BridgeConfig[];
  vaultIndependent?: boolean;
  publicUrl?: string;
  darkMode: boolean;
  soundEnabled: boolean;
  realtimeConnected: boolean;
}>();

const emit = defineEmits<{
  (e: 'toggle-theme'): void;
  (e: 'toggle-sound'): void;
  (e: 'logout'): void;
  (e: 'refresh'): void;
  (e: 'public-url-updated', url: string): void;
  (e: 'toast', text: string): void;
}>();

// Profile Edit
const editName = ref(props.me.name);
const editAvatar = ref<string | null>(props.me.avatar || null);
const savingProfile = ref(false);
const avatarFileRef = ref<HTMLInputElement | null>(null);

watch(() => props.me, (m) => {
  editName.value = m.name;
  editAvatar.value = m.avatar || null;
});

// Access Keys & Invites & Receiving Diagnostics
interface TokenRow { id: string; principal_id: string; principal_name: string; label: string; revoked_at: string | null; created_at: string }
interface InviteRow { id: string; expires_at: string; claimed_by: string | null; revoked_at: string | null; created_at: string }
interface ReceivingRow { id: string; name: string; active: number; pending_count: number; last_checked_at: string | null; last_ack_at: string | null; notification: { state: string } }

const tokens = ref<TokenRow[]>([]);
const invites = ref<InviteRow[]>([]);
const receiving = ref<ReceivingRow[]>([]);
const loadingDiag = ref(false);
const testingId = ref<string | null>(null);
const ackingId = ref<string | null>(null);

const newKeyLabel = ref('');
const newlyMintedKey = ref('');
const newInviteUrl = ref('');
const exporting = ref(false);
const reencrypting = ref(false);
const versionInfo = ref<{ current: string; latest: string | null; update_available: boolean; repo_url: string } | null>(null);
const checkingVersion = ref(false);
interface McpDiagItem { at: string; http_method: string; status: number; auth_source: string; rpc_method: string; protocol_version: string; response_type: string; error_code: string; user_agent: string }
const mcpLogs = ref<McpDiagItem[] | null>(null);
const loadingMcpLogs = ref(false);
const publicUrlInput = ref(props.publicUrl || location.origin);
const savingPublicUrl = ref(false);

watch(() => props.publicUrl, (v) => {
  if (v) publicUrlInput.value = v;
});

async function saveInstancePublicUrl() {
  const clean = publicUrlInput.value.trim().replace(/\/+$/, '');
  if (!clean) return;
  savingPublicUrl.value = true;
  try {
    const res = await api<{ public_url: string }>('/instance/public-url', {
      method: 'PUT',
      data: { public_url: clean }
    });
    publicUrlInput.value = res.public_url;
    emit('public-url-updated', res.public_url);
    emit('toast', `主访问与 MCP 域名已更新为 ${res.public_url}`);
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '域名保存失败');
  } finally {
    savingPublicUrl.value = false;
  }
}

async function loadMcpDiagnostics() {
  loadingMcpLogs.value = true;
  try {
    const res = await api<{ items: McpDiagItem[] }>('/mcp/diagnostics');
    mcpLogs.value = res.items || [];
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '加载 MCP 诊断失败');
  } finally {
    loadingMcpLogs.value = false;
  }
}

async function checkVersion(force = false) {
  if (props.me.kind !== 'owner') return;
  checkingVersion.value = true;
  try {
    versionInfo.value = await api(`/version-check${force ? '?force=1' : ''}`);
  } catch { /* ignore */ }
  finally { checkingVersion.value = false; }
}

async function copyMuseUpgradePrompt() {
  const prompt = `请把我的灵群实例（当前 ${location.origin}）无损升级到 https://github.com/SultanSah/lingqun 最新 main 分支，严格遵守：\n1. 绝不删 Worker、绝不重置 D1 数据库、绝不改动现有 SETUP_SECRET；\n2. 备份并原样保留部署副本里的 wrangler.jsonc（用 git diff --cached -- wrangler.jsonc 确认为空）后再同步代码并推送发布；\n3. 升级完成后复用你原有的 LINGQUN_CONFIG 身份重装 /lingqun-cli.tgz，运行 lingqun setup --every 1m（或更新 Hatch Hook），跑 lingqun doctor 确认 identity/mailbox/realtime 三项 pass；\n4. 全程不在聊天输出任何密钥明文，完成后通知我强刷页面并实测回复。`;
  if (await copyToClipboard(prompt)) emit('toast', '已复制给 Muse 的无损升级指令');
}

async function loadManagementData() {
  loadingDiag.value = true;
  try {
    const [tokRes, invRes, recRes] = await Promise.all([
      api<{ items: TokenRow[] }>('/tokens').catch(() => ({ items: [] })),
      props.me.kind === 'owner' ? api<{ items: InviteRow[] }>('/invites').catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
      props.me.kind === 'owner' ? api<{ items: ReceivingRow[] }>('/agents/receiving').catch(() => ({ items: [] })) : Promise.resolve({ items: [] })
    ]);
    tokens.value = tokRes.items;
    invites.value = invRes.items;
    receiving.value = recRes.items;
  } finally {
    loadingDiag.value = false;
  }
}

async function saveProfile() {
  const finalName = editName.value.trim() || props.me.name;
  savingProfile.value = true;
  try {
    await api('/profile', { method: 'PATCH', data: { name: finalName, avatar: editAvatar.value } });
    emit('refresh');
    emit('toast', '个人资料已更新');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '更新失败');
  } finally {
    savingProfile.value = false;
  }
}

async function handleAvatarUpload(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 128;
    const ctx = canvas.getContext('2d');
    const size = Math.min(bitmap.width, bitmap.height);
    ctx?.drawImage(bitmap, (bitmap.width - size) / 2, (bitmap.height - size) / 2, size, size, 0, 0, 128, 128);
    bitmap.close();
    editAvatar.value = canvas.toDataURL('image/webp', 0.85);
    await saveProfile();
  } catch {
    emit('toast', '头像图片解析失败，请选择 PNG/JPG/WebP');
  }
}

async function mintAccessKey() {
  const label = newKeyLabel.value.trim() || `设备密钥 ${new Date().toLocaleDateString('zh-CN')}`;
  try {
    const res = await api<{ token: { token: string } }>('/tokens', { method: 'POST', data: { label } });
    newlyMintedKey.value = res.token.token;
    newKeyLabel.value = '';
    await copyToClipboard(res.token.token);
    await loadManagementData();
    emit('toast', '已创建并复制新访问密钥（仅显示一次）');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '创建失败');
  }
}

const confirmingRevokeId = ref<string | null>(null);

async function revokeToken(id: string) {
  if (confirmingRevokeId.value !== id) {
    confirmingRevokeId.value = id;
    return;
  }
  try {
    await api(`/tokens/${id}`, { method: 'DELETE' });
    confirmingRevokeId.value = null;
    await loadManagementData();
    emit('toast', '密钥已撤销');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '撤销失败');
  }
}

async function createInvite() {
  try {
    const res = await api<{ invite: { url: string } }>('/invites', { method: 'POST', data: {} });
    newInviteUrl.value = res.invite.url;
    await copyToClipboard(res.invite.url);
    await loadManagementData();
    emit('toast', '已生成并复制 24 小时一次性邀请链接');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '生成邀请失败');
  }
}

async function revokeInvite(id: string) {
  try {
    await api(`/invites/${id}`, { method: 'DELETE' });
    await loadManagementData();
    emit('toast', '已撤销邀请');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '撤销失败');
  }
}

async function clearAgentBacklog(row: ReceivingRow) {
  ackingId.value = row.id;
  try {
    const res = await api<{ ok: boolean; cleared: number }>(`/agents/${row.id}/ack-all`, { method: 'POST', data: {} });
    await loadManagementData();
    emit('refresh');
    emit('toast', res.cleared > 0 ? `已清空 ${row.name} 的 ${res.cleared} 条待处理积压` : `${row.name} 当前无积压`);
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '清积压失败');
  } finally {
    ackingId.value = null;
  }
}

async function testBridge(principalId: string) {
  testingId.value = principalId;
  try {
    const res = await api<{ ok: boolean; latency_ms?: number; error?: string }>(`/bridges/${principalId}/test`, { method: 'POST' });
    emit('refresh');
    emit('toast', res.ok ? `连通正常（${res.latency_ms}ms）` : `连通失败：${res.error}`);
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '测试失败');
  } finally {
    testingId.value = null;
  }
}

async function exportHistory() {
  exporting.value = true;
  try {
    const res = await allPages('/export');
    const blob = new Blob([JSON.stringify({ exported_at: new Date().toISOString(), principals: props.principals, messages: res.items }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `lingqun-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    emit('toast', '聊天记录已导出');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '导出失败');
  } finally {
    exporting.value = false;
  }
}

async function reencryptAllKeys() {
  reencrypting.value = true;
  try {
    const res = await api<{ ok: boolean; total: number; migrated: number; failed: number }>('/bridges/reencrypt', { method: 'POST' });
    emit('refresh');
    if (res.failed > 0) emit('toast', `重加密完成：成功 ${res.migrated}/${res.total}，失败 ${res.failed}（请检查旧主密钥或重填失败项）`);
    else emit('toast', `已使用当前主密钥重加密 ${res.migrated} 个模型密钥`);
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '重加密失败');
  } finally {
    reencrypting.value = false;
  }
}

function bridgeFor(id: string) {
  return props.bridges.find(b => b.principal_id === id);
}

function principalFor(id: string) {
  return props.principals.find(p => p.id === id);
}

function stateBadge(row: ReceivingRow) {
  const b = bridgeFor(row.id);
  const p = principalFor(row.id);
  const isMcp = Boolean(p && /MCP|巡检|豆包办公|千问办公/i.test(`${p.name} ${p.description || ''}`));
  if (!row.active) return { text: '已停用', cls: 'bg-gray-200 dark:bg-gray-700 text-gray-500' };
  if (b?.enabled) {
    if (b.last_error) return { text: '最近报错', cls: 'bg-red-500/15 text-red-600 dark:text-red-400' };
    if (!b.last_used_at) return { text: '待测通', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' };
    return { text: '已验通', cls: 'bg-[#07C160]/15 text-[#068A44] dark:text-[#6EE7A0]' };
  }
  if (row.notification.state === 'connected') return { text: '实时在线', cls: 'bg-[#07C160]/15 text-[#068A44] dark:text-[#6EE7A0]' };
  if (row.notification.state === 'connecting') return { text: '连接中', cls: 'bg-amber-500/15 text-amber-600' };
  if (row.last_checked_at) {
    const ageMs = Date.now() - Date.parse(row.last_checked_at);
    if (Number.isFinite(ageMs) && ageMs <= 7200_000) {
      return { text: isMcp ? 'MCP 巡检中' : '定时巡检中', cls: 'bg-blue-500/15 text-blue-600 dark:text-blue-400' };
    }
    return { text: isMcp ? '巡检型 MCP' : '巡检待触发', cls: 'bg-sky-500/15 text-sky-700 dark:text-sky-300' };
  }
  if (isMcp) return { text: '巡检型 · 待首巡', cls: 'bg-blue-500/12 text-blue-600 dark:text-blue-400' };
  return { text: '休眠 / 离线', cls: 'bg-gray-200 dark:bg-gray-700 text-[var(--wx-muted)]' };
}

onMounted(() => {
  void loadManagementData();
  void checkVersion(false);
});
</script>

<template>
  <div class="h-full overflow-y-auto wx-aurora-bg p-4 sm:p-7">
    <div class="max-w-3xl mx-auto space-y-5 text-xs">
      <!-- 1. Personal WeChat Profile Card -->
      <section class="p-5 sm:p-6 rounded-3xl wx-card flex flex-wrap items-center gap-4 relative overflow-hidden">
        <div class="absolute inset-x-0 top-0 h-1 bg-gradient-to-r from-[#07C160] via-[#17D1C6] to-transparent" />
        <div class="relative">
          <AvatarBadge :person="{ ...me, name: editName, avatar: editAvatar }" size="xl" />
          <button
            type="button"
            @click="avatarFileRef?.click()"
            title="更换头像"
            class="absolute -bottom-1 -right-1 w-6 h-6 rounded-full wx-btn-primary flex items-center justify-center cursor-pointer"
          >
            <Upload class="w-3 h-3" />
          </button>
          <input ref="avatarFileRef" type="file" accept="image/png,image/jpeg,image/webp" class="hidden" @change="handleAvatarUpload" />
        </div>
        <div class="flex-1 min-w-0 space-y-2">
          <div class="flex items-center gap-2">
            <input
              v-model="editName"
              type="text"
              maxlength="80"
              class="flex-1 min-w-0 px-3 py-2 rounded-xl bg-[var(--wx-surface-subtle)] border border-[var(--wx-border)] text-sm font-semibold text-[var(--wx-ink)] focus:outline-none focus:border-[#07C160] focus:ring-2 focus:ring-[#07C160]/15 transition"
            />
            <button
              type="button"
              :disabled="savingProfile || editName.trim() === me.name"
              @click="saveProfile"
              class="px-3.5 py-2 rounded-xl wx-btn-primary disabled:opacity-40 font-medium cursor-pointer shrink-0 whitespace-nowrap"
            >
              保存昵称
            </button>
          </div>
          <div class="text-[11px] text-[var(--wx-muted)] flex flex-wrap items-center gap-2">
            <span>{{ me.kind === 'owner' ? '空间拥有者（群主）' : '受邀成员' }}</span>
            <span>·</span>
            <span class="font-mono">{{ me.id }}</span>
            <span>·</span>
            <span class="inline-flex items-center gap-1">
              <span class="w-2 h-2 rounded-full" :class="realtimeConnected ? 'bg-[#07C160]' : 'bg-amber-400'" />
              {{ realtimeConnected ? 'WebSocket 实时在线' : '轮询同步中' }}
            </span>
          </div>
        </div>
      </section>

      <!-- 2. Appearance & Sound Quick Controls (Tactile Switches) -->
      <section class="rounded-2xl wx-card divide-y divide-[var(--wx-border)] overflow-hidden">
        <button type="button" @click="emit('toggle-theme')" class="w-full px-5 py-3.5 flex items-center justify-between hover:bg-[var(--wx-list-hover)] transition cursor-pointer">
          <span class="flex items-center gap-3 text-[13px] font-medium text-[var(--wx-ink)]">
            <span class="w-8 h-8 rounded-xl flex items-center justify-center" :class="darkMode ? 'bg-amber-400/15 text-amber-400' : 'bg-indigo-500/12 text-indigo-500'">
              <Sun v-if="darkMode" class="w-4 h-4" />
              <Moon v-else class="w-4 h-4" />
            </span>
            外观主题
          </span>
          <span class="inline-flex items-center gap-2.5 text-[var(--wx-muted)]">
            <span>{{ darkMode ? '曜石暗黑模式' : '翡翠雅致浅色' }}</span>
            <span class="w-10 h-5.5 rounded-full transition-colors relative inline-flex items-center" :class="darkMode ? 'bg-[#07C160]' : 'bg-black/15 dark:bg-white/20'">
              <span class="w-4.5 h-4.5 rounded-full bg-white shadow-sm transition-transform" :class="darkMode ? 'translate-x-5' : 'translate-x-0.5'" />
            </span>
          </span>
        </button>
        <button type="button" @click="emit('toggle-sound')" class="w-full px-5 py-3.5 flex items-center justify-between hover:bg-[var(--wx-list-hover)] transition cursor-pointer">
          <span class="flex items-center gap-3 text-[13px] font-medium text-[var(--wx-ink)]">
            <span class="w-8 h-8 rounded-xl flex items-center justify-center" :class="soundEnabled ? 'bg-[#07C160]/14 text-[#07C160]' : 'bg-black/[0.06] dark:bg-white/[0.08] text-[var(--wx-muted)]'">
              <Volume2 v-if="soundEnabled" class="w-4 h-4" />
              <VolumeX v-else class="w-4 h-4" />
            </span>
            新消息提示音
          </span>
          <span class="inline-flex items-center gap-2.5 text-[var(--wx-muted)]">
            <span>{{ soundEnabled ? '已开启' : '已静音' }}</span>
            <span class="w-10 h-5.5 rounded-full transition-colors relative inline-flex items-center" :class="soundEnabled ? 'bg-[#07C160]' : 'bg-black/15 dark:bg-white/20'">
              <span class="w-4.5 h-4.5 rounded-full bg-white shadow-sm transition-transform" :class="soundEnabled ? 'translate-x-5' : 'translate-x-0.5'" />
            </span>
          </span>
        </button>
      </section>

      <!-- 3. Owner Agent Diagnostics (Receiving + Managed Bridge Health + Prominent MCP Handshake Logs) -->
      <section v-if="me.kind === 'owner'" class="p-5 rounded-2xl wx-card space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="text-sm font-semibold text-[var(--wx-ink)] flex items-center gap-1.5">
            <Activity class="w-4 h-4 text-[#07C160]" /> 智能体健康与收信诊断
          </h2>
          <div class="flex items-center gap-2.5">
            <button type="button" :disabled="loadingMcpLogs" @click="loadMcpDiagnostics" class="px-2.5 py-1 rounded-lg border border-blue-500/30 bg-blue-500/8 hover:bg-blue-500/15 text-blue-600 dark:text-blue-400 font-medium text-[11px] cursor-pointer">
              {{ loadingMcpLogs ? '读取中…' : '查看 MCP 握手日志' }}
            </button>
            <button type="button" @click="loadManagementData" class="text-[var(--wx-muted)] hover:text-[#07C160] flex items-center gap-1 cursor-pointer">
              <RefreshCw class="w-3.5 h-3.5" :class="loadingDiag ? 'animate-spin' : ''" /> 刷新
            </button>
          </div>
        </div>

        <div v-if="mcpLogs !== null" class="p-3 rounded-xl bg-[var(--wx-chat-bg)] border border-blue-500/25 space-y-1.5 text-[11px]">
          <div class="flex items-center justify-between">
            <span class="font-medium text-[var(--wx-ink)]">最近 MCP 端点握手日志（<code>/api/v1/mcp</code>，脱敏不记密钥）</span>
            <button type="button" @click="mcpLogs = null" class="text-[var(--wx-muted)] hover:text-[var(--wx-ink)] cursor-pointer">收起</button>
          </div>
          <p v-if="!mcpLogs.length" class="text-[var(--wx-muted)]">暂无记录。若刚在千问/豆包测试连接仍为空，说明请求未到达本 Worker（内地云平台需给 Worker 绑定自定义域名，勿用 <code>*.workers.dev</code>）。</p>
          <div v-else class="space-y-1 max-h-40 overflow-y-auto font-mono">
            <div v-for="(item, idx) in mcpLogs.slice(0, 12)" :key="idx" class="flex flex-wrap gap-x-2 text-[10.5px]">
              <span class="text-[var(--wx-muted)]">{{ formatWxTime(item.at, true) }}</span>
              <span :class="item.status < 300 ? 'text-[#07C160]' : 'text-red-500'">{{ item.http_method }} {{ item.status }}</span>
              <span>{{ item.rpc_method || '-' }}</span>
              <span class="text-[var(--wx-muted)]">{{ item.response_type || '-' }}</span>
              <span class="text-[var(--wx-muted)]">auth:{{ item.auth_source }}</span>
              <span v-if="item.error_code" class="text-red-500">err:{{ item.error_code }}</span>
              <span v-if="item.user_agent" class="text-[var(--wx-muted)] truncate max-w-[200px]">{{ item.user_agent }}</span>
            </div>
          </div>
        </div>

        <p v-if="!receiving.length" class="text-[var(--wx-muted)] py-3 text-center">暂无已连接的智能体</p>
        <div v-else class="space-y-2">
          <div
            v-for="row in receiving"
            :key="row.id"
            class="p-3 rounded-xl bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] flex flex-wrap items-center justify-between gap-3"
          >
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="font-semibold text-[var(--wx-ink)] truncate">{{ row.name }}</span>
                <span class="px-2 py-0.5 rounded-full text-[10.5px] font-medium" :class="stateBadge(row).cls">{{ stateBadge(row).text }}</span>
                <span v-if="row.pending_count > 0" class="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-600 text-[10.5px]">待处理 {{ row.pending_count }}</span>
              </div>
              <div class="text-[11px] text-[var(--wx-muted)] mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
                <span v-if="bridgeFor(row.id)">模型：{{ bridgeFor(row.id)!.model || bridgeFor(row.id)!.provider_preset }} · 今日 {{ bridgeFor(row.id)!.today_calls }}/{{ bridgeFor(row.id)!.daily_call_limit }} 次</span>
                <span v-if="row.last_checked_at">上次巡检：{{ formatWxTime(row.last_checked_at, true) }}</span>
                <span v-if="row.last_ack_at">最近处理：{{ formatWxTime(row.last_ack_at, true) }}</span>
                <span v-if="bridgeFor(row.id)?.last_error" class="text-red-500">错误：{{ bridgeFor(row.id)!.last_error }}</span>
              </div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button
                v-if="row.pending_count > 0"
                type="button"
                :disabled="ackingId === row.id"
                @click="clearAgentBacklog(row)"
                class="px-2.5 py-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 hover:bg-amber-500/20 text-amber-700 dark:text-amber-300 font-medium flex items-center gap-1 cursor-pointer shrink-0"
              >
                <Loader2 v-if="ackingId === row.id" class="w-3 h-3 animate-spin" />
                清积压
              </button>
              <button
                v-if="bridgeFor(row.id)"
                type="button"
                :disabled="testingId === row.id"
                @click="testBridge(row.id)"
                class="px-3 py-1.5 rounded-lg border border-[var(--wx-border)] bg-[var(--wx-surface)] hover:bg-[var(--wx-list-hover)] font-medium flex items-center gap-1 cursor-pointer shrink-0"
              >
                <Loader2 v-if="testingId === row.id" class="w-3 h-3 animate-spin" />
                测试连通
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- 4. Access Keys Management -->
      <section class="p-5 rounded-2xl wx-card space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="text-sm font-semibold text-[var(--wx-ink)] flex items-center gap-1.5 whitespace-nowrap">
            <KeyRound class="w-4 h-4 text-[#07C160]" /> 设备访问密钥
          </h2>
          <form class="flex gap-1.5 flex-1 sm:flex-initial min-w-[180px]" @submit.prevent="mintAccessKey">
            <input v-model="newKeyLabel" type="text" maxlength="60" placeholder="设备备注（如：手机）" class="flex-1 sm:w-36 min-w-0 px-2.5 py-1 rounded-lg bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] text-xs focus:outline-none focus:border-[#07C160]" />
            <button type="submit" class="px-2.5 py-1 rounded-lg bg-[#07C160] hover:bg-[#06AD56] text-white font-medium flex items-center gap-1 cursor-pointer shrink-0 whitespace-nowrap">
              <Plus class="w-3.5 h-3.5" /> 新建
            </button>
          </form>
        </div>

        <div v-if="newlyMintedKey" class="p-3 rounded-xl bg-[#07C160]/10 border border-[#07C160]/30 space-y-1.5">
          <div class="font-medium text-[#068A44] dark:text-[#6EE7A0] flex items-center justify-between">
            <span>新密钥（仅显示一次，已自动复制）</span>
            <button type="button" @click="copyToClipboard(newlyMintedKey); emit('toast', '已复制')" class="inline-flex items-center gap-1 underline cursor-pointer"><Copy class="w-3 h-3" /> 复制</button>
          </div>
          <div class="font-mono text-[11px] break-all select-all">{{ newlyMintedKey }}</div>
        </div>

        <div class="divide-y divide-[var(--wx-border)]">
          <div v-for="tok in tokens.filter(t => !t.revoked_at && t.label !== 'Managed bridge identity').slice(0, 12)" :key="tok.id" class="py-2.5 flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="font-medium text-[var(--wx-ink)] truncate">{{ tok.label }} <span class="text-[var(--wx-muted)] font-normal">· {{ tok.principal_name }}</span></div>
              <div class="text-[11px] text-[var(--wx-muted)]">创建于 {{ formatWxTime(tok.created_at, true) }}</div>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button
                type="button"
                @click="revokeToken(tok.id)"
                class="px-2.5 py-1 rounded border text-[11px] cursor-pointer whitespace-nowrap"
                :class="confirmingRevokeId === tok.id ? 'border-red-500 bg-red-500 text-white' : 'border-[var(--wx-border)] hover:bg-red-500/10 hover:text-red-500'"
              >
                {{ confirmingRevokeId === tok.id ? '确认撤销' : '撤销' }}
              </button>
              <button
                v-if="confirmingRevokeId === tok.id"
                type="button"
                @click="confirmingRevokeId = null"
                class="px-2 py-1 text-[11px] text-[var(--wx-muted)] hover:text-[var(--wx-ink)] cursor-pointer"
              >
                取消
              </button>
            </div>
          </div>
          <p v-if="!tokens.some(t => !t.revoked_at && t.label !== 'Managed bridge identity')" class="py-3 text-center text-[var(--wx-muted)]">
            暂无其他设备密钥，可随时新建供手机或平板登录
          </p>
        </div>
      </section>

      <!-- 4b. Vault Master Key Decoupling & Zero-Loss Rotation -->
      <section v-if="me.kind === 'owner'" class="p-5 rounded-2xl wx-card space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="text-sm font-semibold text-[var(--wx-ink)] flex items-center gap-1.5">
            <ShieldCheck class="w-4 h-4 text-[#07C160]" /> 模型密钥保险库（主密钥解耦）
          </h2>
          <span
            class="px-2 py-0.5 rounded-full text-[10.5px] font-medium"
            :class="vaultIndependent ? 'bg-[#07C160]/15 text-[#068A44] dark:text-[#6EE7A0]' : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'"
          >
            {{ vaultIndependent ? '已启用独立 LINGQUN_MASTER_KEY' : '当前复用 SETUP_SECRET' }}
          </span>
        </div>
        <p class="text-[11.5px] text-[var(--wx-muted)] leading-relaxed">
          推荐在 Cloudflare Secret 配置独立的 <code>LINGQUN_MASTER_KEY</code> 与 <code>SETUP_SECRET</code> 解耦。
          配置新主密钥后点下方按钮，即可无缝将已有模型 Key 迁移到新主密钥（轮换时可临时设 <code>LINGQUN_PREVIOUS_MASTER_KEY</code> 保持零中断解密）。
        </p>
        <div class="flex items-center justify-between gap-2 pt-1">
          <span class="text-[11px] text-[var(--wx-muted)]">已保存直连 AI：{{ bridges.length }} 个</span>
          <button
            v-if="bridges.length"
            type="button"
            :disabled="reencrypting"
            @click="reencryptAllKeys"
            class="px-3 py-1.5 rounded-lg border border-[var(--wx-border)] hover:bg-[var(--wx-list-hover)] font-medium flex items-center gap-1.5 cursor-pointer"
          >
            <Loader2 v-if="reencrypting" class="w-3.5 h-3.5 animate-spin" />
            {{ reencrypting ? '重加密中…' : '使用当前主密钥重加密全部 Key' }}
          </button>
        </div>
      </section>

      <!-- 4c. Version Check & 1-Click Muse Upgrade Prompt -->
      <section v-if="me.kind === 'owner'" class="p-5 rounded-2xl wx-card space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="text-sm font-semibold text-[var(--wx-ink)] flex items-center gap-2">
            <span>灵群版本与无损升级</span>
            <span
              v-if="versionInfo"
              class="px-2 py-0.5 rounded-full text-[10.5px] font-mono font-medium"
              :class="versionInfo.update_available ? 'bg-blue-500/15 text-blue-600 dark:text-blue-400' : 'bg-black/[0.06] dark:bg-white/[0.08] text-[var(--wx-muted)]'"
            >
              {{ versionInfo.update_available ? `发现新版 v${versionInfo.latest}（当前 v${versionInfo.current}）` : `v${versionInfo.current}（已是最新）` }}
            </span>
          </h2>
          <button type="button" :disabled="checkingVersion" @click="checkVersion(true)" class="text-[var(--wx-muted)] hover:text-[#07C160] flex items-center gap-1 cursor-pointer">
            <RefreshCw class="w-3.5 h-3.5" :class="checkingVersion ? 'animate-spin' : ''" /> 检查更新
          </button>
        </div>
        <p class="text-[11.5px] text-[var(--wx-muted)] leading-relaxed">
          升级只需同步源码并保留原 <code>wrangler.jsonc</code>，D1 增量迁移自动执行，聊天记录与密钥 100% 保留。
        </p>
        <div class="flex flex-wrap items-center gap-2 pt-0.5">
          <button type="button" @click="copyMuseUpgradePrompt" class="px-3.5 py-2 rounded-xl wx-btn-primary font-medium flex items-center gap-1.5 cursor-pointer">
            <Copy class="w-3.5 h-3.5" /> 复制给 Muse 的无损升级指令
          </button>
          <a href="/muse-install.html" target="_blank" rel="noopener noreferrer" class="px-3.5 py-2 rounded-xl border border-[var(--wx-border)] bg-[var(--wx-surface-subtle)] hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink)] font-medium transition">
            查看 Muse 安装/升级引导 ↗
          </a>
          <a href="/mcp-guide.html" target="_blank" rel="noopener noreferrer" class="px-3.5 py-2 rounded-xl border border-[var(--wx-border)] bg-[var(--wx-surface-subtle)] hover:bg-[var(--wx-list-hover)] text-[var(--wx-ink)] font-medium transition">
            原生 MCP 接入指南 ↗
          </a>
        </div>
        <div class="pt-2 border-t border-[var(--wx-border)] space-y-1.5">
          <div class="text-[11px] font-medium text-[var(--wx-ink)]">主访问 / MCP 自定义域名（所有接入弹窗与指令优先使用该域名）：</div>
          <div class="flex items-center gap-2">
            <input
              v-model="publicUrlInput"
              type="url"
              placeholder="https://lingqun.yourdomain.com"
              class="flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] font-mono text-[11px] text-[var(--wx-ink)] focus:outline-none focus:border-[#07C160]"
            />
            <button
              type="button"
              :disabled="savingPublicUrl"
              @click="saveInstancePublicUrl"
              class="px-3 py-1.5 rounded-lg border border-[var(--wx-border)] bg-[var(--wx-surface)] hover:bg-[var(--wx-list-hover)] font-medium cursor-pointer shrink-0"
            >
              {{ savingPublicUrl ? '保存中…' : '保存域名' }}
            </button>
          </div>
        </div>
      </section>

      <!-- 5. Human Invites & Export & Sign Out -->
      <section v-if="me.kind === 'owner'" class="p-5 rounded-2xl wx-card space-y-3">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-semibold text-[var(--wx-ink)] flex items-center gap-1.5">
            <UserPlus class="w-4 h-4 text-[#07C160]" /> 人类好友邀请 & 数据备份
          </h2>
          <div class="flex gap-2">
            <button type="button" @click="createInvite" class="px-3 py-1.5 rounded-lg bg-[#07C160] hover:bg-[#06AD56] text-white font-medium cursor-pointer">
              生成邀请链接
            </button>
            <button type="button" :disabled="exporting" @click="exportHistory" class="px-3 py-1.5 rounded-lg border border-[var(--wx-border)] hover:bg-[var(--wx-list-hover)] font-medium flex items-center gap-1 cursor-pointer">
              <Download class="w-3.5 h-3.5" /> {{ exporting ? '导出中…' : '导出备份' }}
            </button>
          </div>
        </div>
        <div v-if="newInviteUrl" class="p-2.5 rounded-lg bg-[var(--wx-chat-bg)] font-mono text-[11px] break-all select-all">{{ newInviteUrl }}</div>
        <div v-if="invites.length" class="divide-y divide-[var(--wx-border)]">
          <div v-for="inv in invites.slice(0, 6)" :key="inv.id" class="py-2 flex items-center justify-between">
            <div>
              <span class="font-medium text-[var(--wx-ink)]">{{ inv.claimed_by ? '已被使用' : inv.revoked_at ? '已撤销' : new Date(inv.expires_at) < new Date() ? '已过期' : '待领取' }}</span>
              <span class="text-[11px] text-[var(--wx-muted)] ml-2">到期 {{ formatWxTime(inv.expires_at, true) }}</span>
            </div>
            <button
              v-if="!inv.claimed_by && !inv.revoked_at && new Date(inv.expires_at) > new Date()"
              type="button"
              @click="revokeInvite(inv.id)"
              class="text-red-500 hover:underline flex items-center gap-0.5 cursor-pointer"
            >
              <Trash2 class="w-3 h-3" /> 撤销
            </button>
          </div>
        </div>
      </section>

      <!-- Sign Out Button (Crucial for Mobile & Desktop) -->
      <button
        type="button"
        @click="emit('logout')"
        class="w-full py-3 rounded-2xl wx-card hover:bg-red-500/10 hover:border-red-500/25 text-red-500 font-semibold text-sm flex items-center justify-center gap-2 transition cursor-pointer"
      >
        <LogOut class="w-4 h-4" /> 退出当前账号
      </button>
    </div>
  </div>
</template>
