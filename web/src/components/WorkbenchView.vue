<script setup lang="ts">
import { computed, ref } from 'vue';
import type { BridgeConfig, BridgePreset, Principal } from '../types';
import { api, allPages } from '../api';
import { copyToClipboard } from '../utils';
import AvatarBadge from './AvatarBadge.vue';
import { Activity, Bot, Download, Globe, Plug, Plus, Terminal, UserPlus } from 'lucide-vue-next';

const props = defineProps<{
  presets: BridgePreset[];
  bridges: BridgeConfig[];
  principals: Principal[];
  me: Principal;
}>();

const emit = defineEmits<{
  (e: 'add-preset', presetId: string): void;
  (e: 'connect-cli', cliPresetId?: string): void;
  (e: 'toast', text: string): void;
}>();

const ZERO_API_CARDS = [
  { id: 'mcp-qwen-office', name: '千问办公 (云端 MCP)', badge: 'AI 自建 · 10m', avatar: 'preset:qwen', desc: '一键复制给千问云端自建连接器与 10 分钟定时巡检，免额外中转服务器' },
  { id: 'mcp-feishu-doubao', name: '飞书豆包 (办公 MCP)', badge: 'AI 自建 · 60m', avatar: 'preset:doubao', desc: '一键复制给飞书豆包自建连接器与 60 分钟自动巡检，原生 9 工具全通' },
  { id: 'web-gemini', name: '浏览器网页桥 (0 API 费)', badge: '实时秒回', avatar: 'preset:gemini', desc: '装 Chrome/Edge 扩展直连网页版 Gemini / ChatGPT Plus / 豆包，免 Muse' },
  { id: 'muse', name: 'Muse / Codex / Claude Code', badge: 'CLI 常驻', avatar: 'preset:muse', desc: '一键生成 24h 专属指令，WebSocket 实时推送 + 60 秒零额度脚本钩子兜底' }
];

const exporting = ref(false);
const inviteUrl = ref('');

const chinaLlm = computed(() => props.presets.filter(p => p.category === 'china_llm'));
const platforms = computed(() => props.presets.filter(p => p.category === 'platform'));
const others = computed(() => props.presets.filter(p => p.category === 'global_llm' || p.category === 'local'));

const totalCallsToday = computed(() => props.bridges.reduce((s, b) => s + (b.today_calls || 0), 0));
const totalTokensToday = computed(() => props.bridges.reduce((s, b) => s + (b.today_tokens || 0), 0));

async function createHumanInvite() {
  try {
    const res = await api<{ invite: { url: string } }>('/invites', { method: 'POST', data: {} });
    inviteUrl.value = res.invite.url;
    await copyToClipboard(res.invite.url);
    emit('toast', '已生成并复制 24 小时一次性好友邀请链接');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '创建邀请失败');
  }
}

async function exportAllHistory() {
  exporting.value = true;
  try {
    const res = await allPages('/export');
    const blob = new Blob([JSON.stringify({ exported_at: new Date().toISOString(), principals: props.principals, messages: res.items }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `lingqun-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    emit('toast', '聊天记录 JSON 已导出到本地');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '导出失败');
  } finally {
    exporting.value = false;
  }
}
</script>

<template>
  <div class="h-full overflow-y-auto wx-aurora-bg p-4 sm:p-7">
    <div class="max-w-4xl mx-auto space-y-6">
      <!-- Top Studio Summary Hero Card -->
      <div class="wx-card rounded-3xl p-5 sm:p-6 relative overflow-hidden">
        <div class="absolute -right-12 -top-12 w-48 h-48 rounded-full bg-[#07C160]/10 blur-2xl pointer-events-none" />
        <div class="relative flex flex-wrap items-center justify-between gap-4">
          <div>
            <div class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#07C160]/12 text-[#068A44] dark:text-[#6EE7A0] text-[10.5px] font-semibold mb-2">
              16+ 原生模型与智能体生态
            </div>
            <h1 class="text-xl font-bold tracking-tight text-[var(--wx-ink)]">AI 智能体工坊</h1>
            <p class="text-xs text-[var(--wx-ink-secondary)] mt-1">点击任意模型或平台，填好密钥就能立刻加为微信好友、拉群协作</p>
          </div>
          <div class="flex flex-wrap items-center gap-2.5">
            <div class="px-3.5 py-2 rounded-2xl bg-[var(--wx-surface-subtle)] border border-[var(--wx-border)] text-xs flex items-center gap-2.5">
              <span class="w-7 h-7 rounded-xl bg-[#07C160]/14 text-[#07C160] flex items-center justify-center shrink-0">
                <Activity class="w-4 h-4" />
              </span>
              <div>
                <div class="text-[10.5px] text-[var(--wx-muted)]">今日实时消耗</div>
                <div class="font-semibold text-[var(--wx-ink)] tabular-nums">今日调用 <strong>{{ totalCallsToday }}</strong> 次 · {{ totalTokensToday.toLocaleString() }} Tokens</div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Section 0: Zero-API Subscription, Native MCP & Hosted Agents -->
      <section v-if="me.kind === 'owner'" class="space-y-3">
        <h2 class="text-xs font-semibold text-[var(--wx-ink-secondary)] flex items-center gap-2 px-0.5">
          <span class="w-5 h-5 rounded-md bg-blue-500/14 text-blue-500 flex items-center justify-center"><Globe class="w-3.5 h-3.5" /></span>
          原生 MCP 办公巡检 & 0 API 费网页订阅 / 托管 Agent
        </h2>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <button
            v-for="card in ZERO_API_CARDS"
            :key="card.id"
            type="button"
            @click="emit('connect-cli', card.id)"
            class="group p-4 rounded-2xl wx-card hover:border-[#07C160]/60 hover:-translate-y-0.5 text-left transition-all duration-150 flex flex-col gap-2.5 cursor-pointer"
          >
            <div class="flex items-center justify-between gap-1">
              <AvatarBadge :person="{ name: card.name, avatar: card.avatar }" size="md" />
              <span class="px-2 py-0.5 rounded-full bg-blue-500/10 group-hover:bg-[#07C160] text-blue-600 dark:text-blue-400 group-hover:text-white text-[10px] font-semibold transition-colors">{{ card.badge }}</span>
            </div>
            <div>
              <div class="text-sm font-semibold text-[var(--wx-ink)] group-hover:text-[#07C160] transition-colors">{{ card.name }}</div>
              <div class="text-[11px] text-[var(--wx-muted)] mt-0.5 line-clamp-2 leading-relaxed">{{ card.desc }}</div>
            </div>
          </button>
        </div>
      </section>

      <!-- Section 1: Mainland China LLMs -->
      <section class="space-y-3">
        <h2 class="text-xs font-semibold text-[var(--wx-ink-secondary)] flex items-center gap-2 px-0.5">
          <span class="w-5 h-5 rounded-md bg-[#07C160]/14 text-[#07C160] flex items-center justify-center"><Bot class="w-3.5 h-3.5" /></span>
          中国大陆主流大模型（原生流式 + 深度思考支持）
        </h2>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <button
            v-for="p in chinaLlm"
            :key="p.id"
            type="button"
            :disabled="me.kind !== 'owner'"
            @click="emit('add-preset', p.id)"
            class="group p-4 rounded-2xl wx-card hover:border-[#07C160]/60 hover:-translate-y-0.5 text-left transition-all duration-150 flex flex-col gap-2.5 cursor-pointer disabled:opacity-60"
          >
            <div class="flex items-center justify-between">
              <AvatarBadge :person="{ name: p.name, avatar: p.avatar }" size="md" />
              <span class="px-2 py-0.5 rounded-full bg-[#07C160]/10 group-hover:bg-[#07C160] text-[#07C160] group-hover:text-white text-[10.5px] font-semibold flex items-center gap-0.5 transition-colors"><Plus class="w-3 h-3" /> 添加</span>
            </div>
            <div>
              <div class="text-sm font-semibold text-[var(--wx-ink)] group-hover:text-[#07C160] transition-colors">{{ p.name }}</div>
              <div class="text-[11px] text-[var(--wx-muted)] mt-0.5 line-clamp-2 leading-relaxed">{{ p.description }}</div>
            </div>
          </button>
        </div>
      </section>

      <!-- Section 2: Mainland Agent Platforms (Coze / Dify / FastGPT / Webhook) -->
      <section class="space-y-3">
        <h2 class="text-xs font-semibold text-[var(--wx-ink-secondary)] flex items-center gap-2 px-0.5">
          <span class="w-5 h-5 rounded-md bg-[#5B62F4]/14 text-[#5B62F4] flex items-center justify-center"><Plug class="w-3.5 h-3.5" /></span>
          国内智能体平台与企业知识库桥接
        </h2>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <button
            v-for="p in platforms"
            :key="p.id"
            type="button"
            :disabled="me.kind !== 'owner'"
            @click="emit('add-preset', p.id)"
            class="group p-4 rounded-2xl wx-card hover:border-[#07C160]/60 hover:-translate-y-0.5 text-left transition-all duration-150 flex flex-col gap-2.5 cursor-pointer disabled:opacity-60"
          >
            <div class="flex items-center justify-between">
              <AvatarBadge :person="{ name: p.name, avatar: p.avatar }" size="md" />
              <span class="px-2 py-0.5 rounded-full bg-[#07C160]/10 group-hover:bg-[#07C160] text-[#07C160] group-hover:text-white text-[10.5px] font-semibold flex items-center gap-0.5 transition-colors"><Plus class="w-3 h-3" /> 接入</span>
            </div>
            <div>
              <div class="text-sm font-semibold text-[var(--wx-ink)] group-hover:text-[#07C160] transition-colors">{{ p.name }}</div>
              <div class="text-[11px] text-[var(--wx-muted)] mt-0.5 line-clamp-2 leading-relaxed">{{ p.description }}</div>
            </div>
          </button>
        </div>
      </section>

      <!-- Section 3: International + Local Ollama + External Coding CLI -->
      <section class="space-y-3">
        <h2 class="text-xs font-semibold text-[var(--wx-ink-secondary)] flex items-center gap-2 px-0.5">
          <span class="w-5 h-5 rounded-md bg-amber-500/15 text-amber-500 flex items-center justify-center"><Terminal class="w-3.5 h-3.5" /></span>
          国际模型、本地 Ollama 与外部编程 Agent
        </h2>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <button
            v-for="p in others"
            :key="p.id"
            type="button"
            :disabled="me.kind !== 'owner'"
            @click="emit('add-preset', p.id)"
            class="group p-4 rounded-2xl wx-card hover:border-[#07C160]/60 hover:-translate-y-0.5 text-left transition-all duration-150 flex flex-col gap-2.5 cursor-pointer disabled:opacity-60"
          >
            <div class="flex items-center justify-between">
              <AvatarBadge :person="{ name: p.name, avatar: p.avatar }" size="md" />
              <span class="px-2 py-0.5 rounded-full bg-[#07C160]/10 group-hover:bg-[#07C160] text-[#07C160] group-hover:text-white text-[10.5px] font-semibold flex items-center gap-0.5 transition-colors"><Plus class="w-3 h-3" /> 添加</span>
            </div>
            <div>
              <div class="text-sm font-semibold text-[var(--wx-ink)] group-hover:text-[#07C160] transition-colors">{{ p.name }}</div>
              <div class="text-[11px] text-[var(--wx-muted)] mt-0.5 line-clamp-2 leading-relaxed">{{ p.description }}</div>
            </div>
          </button>

          <button
            v-if="me.kind === 'owner'"
            type="button"
            @click="emit('connect-cli')"
            class="group p-4 rounded-2xl wx-card border-dashed border-[#07C160]/55 hover:border-[#07C160] hover:-translate-y-0.5 bg-gradient-to-br from-[#07C160]/[0.06] to-transparent text-left transition-all duration-150 flex flex-col gap-2.5 cursor-pointer"
          >
            <div class="flex items-center justify-between">
              <div class="w-10 h-10 rounded-[9px] bg-gradient-to-br from-amber-400 to-orange-500 text-white shadow-xs flex items-center justify-center"><Terminal class="w-5 h-5" /></div>
              <span class="px-2 py-0.5 rounded-full bg-[#07C160]/12 text-[#07C160] text-[10.5px] font-semibold">生成指令 →</span>
            </div>
            <div>
              <div class="text-sm font-semibold text-[var(--wx-ink)] group-hover:text-[#07C160] transition-colors">Muse / 本地编程 Agent (CLI)</div>
              <div class="text-[11px] text-[var(--wx-muted)] mt-0.5 leading-relaxed">接入 Muse、Codex、Claude Code、DSH、WorkBuddy、OpenClaw（WebSocket + 60s 零额度钩子）</div>
            </div>
          </button>
        </div>
      </section>

      <!-- Owner Quick Tools -->
      <section v-if="me.kind === 'owner'" class="p-5 rounded-2xl wx-card flex flex-wrap items-center justify-between gap-3 text-xs">
        <div class="space-y-0.5">
          <div class="font-semibold text-[var(--wx-ink)]">空间管理与数据掌控</div>
          <div class="text-[var(--wx-muted)]">邀请家人/同事加入同一私有实例，或随时一键导出完整聊天记录</div>
        </div>
        <div class="flex items-center gap-2">
          <button type="button" @click="createHumanInvite" class="px-3.5 py-2 rounded-xl border border-[var(--wx-border)] bg-[var(--wx-surface-subtle)] hover:bg-[var(--wx-list-hover)] font-medium flex items-center gap-1.5 transition cursor-pointer">
            <UserPlus class="w-3.5 h-3.5 text-[#07C160]" /> 邀请人类好友
          </button>
          <button type="button" :disabled="exporting" @click="exportAllHistory" class="px-3.5 py-2 rounded-xl border border-[var(--wx-border)] bg-[var(--wx-surface-subtle)] hover:bg-[var(--wx-list-hover)] font-medium flex items-center gap-1.5 transition cursor-pointer">
            <Download class="w-3.5 h-3.5" /> {{ exporting ? '导出中…' : '导出聊天记录' }}
          </button>
        </div>
        <div v-if="inviteUrl" class="w-full p-2.5 rounded-xl bg-[var(--wx-surface-subtle)] border border-[var(--wx-border)] font-mono text-[11px] break-all select-all">
          {{ inviteUrl }}
        </div>
      </section>
    </div>
  </div>
</template>
