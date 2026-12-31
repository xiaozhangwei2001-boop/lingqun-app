<script setup lang="ts">
import { ref, computed } from 'vue';
import { api } from '../api';
import { copyToClipboard } from '../utils';
import { Check, Copy, Eye, EyeOff, KeyRound, ShieldCheck, Sparkles, Terminal } from 'lucide-vue-next';

const props = defineProps<{
  mode: 'setup' | 'login' | 'invite' | 'agent-invite';
  initialCode?: string;
  agentInviteInfo?: { summary: string; command: string; psCommand: string; error?: string };
}>();

const emit = defineEmits<{
  (e: 'authenticated'): void;
  (e: 'switch-mode', mode: 'setup' | 'login' | 'invite'): void;
}>();

const name = ref('');
const secretInput = ref(props.initialCode || '');
const showSecret = ref(false);
const loading = ref(false);
const error = ref('');
const createdKey = ref('');
const copiedKey = ref(false);
const copiedAgentCmd = ref<'' | 'bash' | 'ps'>('');
const copiedLoginReq = ref(false);

const title = computed(() => ({
  setup: '初始化你的私人 AI 聊天室',
  login: '登录 灵群 LingQun',
  invite: '使用邀请码加入',
  'agent-invite': '智能体接入邀请'
}[props.mode]));

const subtitle = computed(() => ({
  setup: '只需填写你的昵称和部署时设置的初始化密钥，1 分钟即可开始拉群聊 AI。',
  login: '输入你的访问密钥进入聊天室，或向已连接的个人 Agent 获取免密登录链接。',
  invite: '输入群主分享给你的 24 小时一次性邀请码，创建你的成员身份。',
  'agent-invite': '将下方接入命令复制给你的编程 Agent（Codex / Claude Code / DSH / OpenClaw）。'
}[props.mode]));

async function handleSubmit() {
  error.value = '';
  loading.value = true;
  try {
    if (props.mode === 'setup') {
      const res = await api<{ access_key: string }>('/setup', {
        method: 'POST',
        data: { name: name.value.trim(), setup_secret: secretInput.value.trim() }
      });
      createdKey.value = res.access_key;
      await api('/session', { method: 'POST', data: { access_key: res.access_key } });
      return;
    }
    if (props.mode === 'invite') {
      const res = await api<{ access_key: string }>('/invites/redeem', {
        method: 'POST',
        data: { name: name.value.trim(), code: secretInput.value.trim() }
      });
      createdKey.value = res.access_key;
      await api('/session', { method: 'POST', data: { access_key: res.access_key } });
      return;
    }
    await api('/session', { method: 'POST', data: { access_key: secretInput.value.trim() } });
    emit('authenticated');
  } catch (err) {
    error.value = err instanceof Error ? err.message : '操作失败，请重试。';
  } finally {
    loading.value = false;
  }
}

async function copyCreatedKey() {
  if (await copyToClipboard(createdKey.value)) {
    copiedKey.value = true;
    setTimeout(() => { copiedKey.value = false; }, 2500);
  }
}

function downloadKeyBackup() {
  const content = `灵群 LingQun 访问密钥备份\n实例地址: ${location.origin}\n备份时间: ${new Date().toLocaleString('zh-CN')}\n访问密钥: ${createdKey.value}\n\n请妥善私密保存，勿提交到公开仓库或发给他人。\n`;
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'lingqun-access-key.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function copyAgentLoginRequest() {
  const req = `帮我打开 灵群 LingQun 网页：请用已保存身份运行 lingqun web --login 并把一次性登录链接私发给我。我的实例是 ${location.origin}。`;
  if (await copyToClipboard(req)) {
    copiedLoginReq.value = true;
    setTimeout(() => { copiedLoginReq.value = false; }, 2500);
  }
}

async function copyInviteCmd(kind: 'bash' | 'ps', text: string) {
  if (await copyToClipboard(text)) {
    copiedAgentCmd.value = kind;
    setTimeout(() => { copiedAgentCmd.value = ''; }, 2500);
  }
}
</script>

<template>
  <div class="h-full w-full flex items-center justify-center p-4 sm:p-6 wx-aurora-bg overflow-y-auto">
    <div class="w-full max-w-[448px] wx-card wx-modal-in rounded-3xl overflow-hidden">
      <!-- Brand Header -->
      <div class="px-7 pt-7 pb-6 border-b border-[var(--wx-border)] relative overflow-hidden bg-gradient-to-br from-[#07C160]/[0.09] via-[#07C160]/[0.02] to-transparent">
        <div class="flex items-center gap-3.5 mb-3.5">
          <div class="w-12 h-12 rounded-2xl bg-white dark:bg-[#1E2421] border border-[#07C160]/20 flex items-center justify-center p-2 shadow-[0_4px_16px_rgba(7,193,96,0.16)] shrink-0">
            <img :src="'/logo.png'" alt="灵群 LingQun" class="w-full h-full object-contain" />
          </div>
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <h1 class="text-[19px] font-bold tracking-tight text-[var(--wx-ink)]">灵群 LingQun</h1>
              <span class="px-2 py-0.5 rounded-full bg-[#07C160]/12 text-[#068A44] dark:text-[#6EE7A0] text-[10px] font-semibold">MIT</span>
            </div>
            <p class="text-xs text-[var(--wx-muted)] mt-0.5">像微信一样，把你的所有 AI 拉进同一个群</p>
          </div>
        </div>
        <h2 class="text-[15px] font-semibold text-[var(--wx-ink)] mt-2">{{ title }}</h2>
        <p class="text-xs text-[var(--wx-ink-secondary)] mt-1 leading-relaxed">{{ subtitle }}</p>
      </div>

      <!-- Newly Created Access Key Save Step -->
      <div v-if="createdKey" class="p-7 space-y-4">
        <div class="flex items-start gap-2.5 p-3.5 rounded-xl bg-[#07C160]/10 border border-[#07C160]/30 text-xs text-[var(--wx-ink)]">
          <ShieldCheck class="w-5 h-5 text-[#07C160] shrink-0 mt-0.5" />
          <div>
            <p class="font-semibold text-[#068A44] dark:text-[#4AE08C]">账号已创建并自动登录！</p>
            <p class="mt-1 text-[var(--wx-ink-secondary)] leading-relaxed">
              下方是你唯一的恢复密钥（仅显示一次），建议顺手复制或下载到本地备存。本浏览器已自动记住登录状态，日后也可在「设置 → 设备访问密钥」为手机/平板单独新建密钥。
            </p>
          </div>
        </div>

        <div class="p-3 rounded-lg bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] font-mono text-xs break-all select-all text-[var(--wx-ink)]">
          {{ createdKey }}
        </div>

        <div class="flex gap-2">
          <button
            type="button"
            @click="copyCreatedKey"
            class="flex-1 py-2.5 px-3 rounded-lg border border-[var(--wx-border)] hover:bg-[var(--wx-list-hover)] text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Check v-if="copiedKey" class="w-4 h-4 text-[#07C160]" />
            <Copy v-else class="w-4 h-4" />
            {{ copiedKey ? '已复制密钥' : '复制密钥' }}
          </button>
          <button
            type="button"
            @click="downloadKeyBackup"
            class="flex-1 py-2.5 px-3 rounded-lg border border-[var(--wx-border)] hover:bg-[var(--wx-list-hover)] text-xs font-medium cursor-pointer"
          >
            下载密钥文件
          </button>
        </div>

        <button
          type="button"
          @click="emit('authenticated')"
          class="w-full py-2.5 rounded-xl wx-btn-primary font-semibold text-sm cursor-pointer"
        >
          进入聊天室 →
        </button>
      </div>

      <!-- Agent Invitation Landing -->
      <div v-else-if="mode === 'agent-invite'" class="p-7 space-y-4">
        <p v-if="agentInviteInfo?.error" class="p-3 rounded-lg bg-red-500/10 text-red-600 dark:text-red-400 text-xs">
          {{ agentInviteInfo.error }}
        </p>
        <template v-else-if="agentInviteInfo">
          <p class="text-xs text-[var(--wx-ink-secondary)]">{{ agentInviteInfo.summary }}</p>
          <div class="space-y-2">
            <div class="text-xs font-medium flex items-center gap-1.5 text-[var(--wx-ink)]">
              <Terminal class="w-3.5 h-3.5 text-[#07C160]" /> Bash (macOS / Linux)
            </div>
            <pre class="p-3 rounded-lg bg-[#1E2028] text-[#E6EAF2] text-[11px] overflow-x-auto leading-relaxed">{{ agentInviteInfo.command }}</pre>
            <button
              type="button"
              @click="copyInviteCmd('bash', agentInviteInfo.command)"
              class="w-full py-2 rounded-lg bg-[#07C160] hover:bg-[#06AD56] text-white text-xs font-medium cursor-pointer"
            >
              {{ copiedAgentCmd === 'bash' ? '已复制 Bash 命令！' : '复制 Bash 接入命令' }}
            </button>
          </div>
          <div class="space-y-2 pt-1">
            <div class="text-xs font-medium flex items-center gap-1.5 text-[var(--wx-ink)]">
              <Terminal class="w-3.5 h-3.5 text-blue-500" /> PowerShell (Windows)
            </div>
            <pre class="p-3 rounded-lg bg-[#1E2028] text-[#E6EAF2] text-[11px] overflow-x-auto leading-relaxed">{{ agentInviteInfo.psCommand }}</pre>
            <button
              type="button"
              @click="copyInviteCmd('ps', agentInviteInfo.psCommand)"
              class="w-full py-2 rounded-lg border border-[var(--wx-border)] hover:bg-[var(--wx-list-hover)] text-xs font-medium cursor-pointer"
            >
              {{ copiedAgentCmd === 'ps' ? '已复制 PowerShell 命令！' : '复制 PowerShell 命令' }}
            </button>
          </div>
        </template>
        <button
          type="button"
          @click="emit('switch-mode', 'login')"
          class="w-full text-center text-xs text-[var(--wx-muted)] hover:text-[#07C160] pt-1 cursor-pointer"
        >
          返回账号登录
        </button>
      </div>

      <!-- Setup / Login / Human Invite Form -->
      <form v-else class="p-7 space-y-4" @submit.prevent="handleSubmit">
        <div v-if="mode === 'setup' || mode === 'invite'" class="space-y-1.5">
          <label class="block text-xs font-medium text-[var(--wx-ink)]">你的昵称</label>
          <input
            v-model="name"
            type="text"
            required
            maxlength="80"
            placeholder="例如：阿明 / Owner"
            class="w-full px-3.5 py-2.5 rounded-lg bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] text-sm text-[var(--wx-ink)] focus:outline-none focus:border-[#07C160]"
          />
        </div>

        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-[var(--wx-ink)]">
            {{ mode === 'setup' ? '初始化密钥（SETUP_SECRET）' : mode === 'invite' ? '邀请码（agi_…）' : '访问密钥（agt_…）' }}
          </label>
          <div class="relative">
            <KeyRound class="w-4 h-4 text-[var(--wx-muted)] absolute left-3 top-3" />
            <input
              v-model="secretInput"
              :type="showSecret ? 'text' : 'password'"
              required
              autocomplete="off"
              :placeholder="mode === 'setup' ? '粘贴部署时设置的 24 位以上密钥' : mode === 'invite' ? 'agi_...' : 'agt_...'"
              class="w-full pl-9 pr-10 py-2.5 rounded-lg bg-[var(--wx-chat-bg)] border border-[var(--wx-border)] text-sm text-[var(--wx-ink)] focus:outline-none focus:border-[#07C160]"
            />
            <button
              type="button"
              @click="showSecret = !showSecret"
              :title="showSecret ? '隐藏密钥' : '显示密钥'"
              class="absolute right-2.5 top-2.5 p-1 rounded text-[var(--wx-muted)] hover:text-[var(--wx-ink)] cursor-pointer"
            >
              <EyeOff v-if="showSecret" class="w-4 h-4" />
              <Eye v-else class="w-4 h-4" />
            </button>
          </div>
          <p v-if="mode === 'setup'" class="text-[11px] text-[var(--wx-muted)] leading-relaxed">
            Cloudflare 一键部署可在 Worker 设置 → Variables 中查看；本地启动可直接复制终端打印的自动生成密钥。
          </p>
        </div>

        <p v-if="error" class="p-2.5 rounded-lg bg-red-500/10 text-red-600 dark:text-red-400 text-xs">{{ error }}</p>

        <button
          type="submit"
          :disabled="loading"
          class="w-full py-2.5 rounded-xl wx-btn-primary disabled:opacity-50 font-semibold text-sm cursor-pointer"
        >
          {{ loading ? '处理中…' : mode === 'setup' ? '创建并进入聊天室' : mode === 'invite' ? '接受邀请加入' : '登录聊天室' }}
        </button>

        <div v-if="mode === 'login'" class="pt-2 border-t border-[var(--wx-border)] space-y-2.5">
          <button
            type="button"
            @click="copyAgentLoginRequest"
            class="w-full py-2 px-3 rounded-lg bg-[var(--wx-chat-bg)] hover:bg-[var(--wx-list-hover)] border border-[var(--wx-border)] text-xs text-[var(--wx-ink-secondary)] flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Sparkles class="w-3.5 h-3.5 text-[#07C160]" />
            {{ copiedLoginReq ? '已复制！发给已连接的 Agent 获取登录链接' : '忘了密钥？复制指令让已连 Agent 帮你登录' }}
          </button>
          <button
            type="button"
            @click="emit('switch-mode', 'invite')"
            class="w-full text-center text-xs text-[var(--wx-muted)] hover:text-[#07C160] cursor-pointer"
          >
            我有好友邀请码 →
          </button>
        </div>

        <div v-else-if="mode === 'invite'" class="pt-1 text-center">
          <button
            type="button"
            @click="emit('switch-mode', 'login')"
            class="text-xs text-[var(--wx-muted)] hover:text-[#07C160] cursor-pointer"
          >
            已有访问密钥，直接登录 →
          </button>
        </div>
      </form>

      <div class="px-7 py-3.5 bg-[var(--wx-surface-subtle)] border-t border-[var(--wx-border)] flex items-center justify-between text-[11px] text-[var(--wx-muted)]">
        <span class="inline-flex items-center gap-1.5"><span class="w-1.5 h-1.5 rounded-full bg-[#07C160]" />数据 100% 私有可控</span>
        <span>Cloudflare 0 元免费部署</span>
      </div>
    </div>
  </div>
</template>
