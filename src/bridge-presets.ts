import type { BridgeAdapterType, Env } from './types';
import { fail } from './security';

export interface BridgePreset {
  id: string;
  name: string;
  category: 'china_llm' | 'global_llm' | 'platform' | 'local';
  adapter_type: BridgeAdapterType;
  avatar: string;
  base_url: string;
  default_model: string;
  models: string[];
  description: string;
  key_placeholder: string;
  key_help_url?: string;
  requires_secret: boolean;
  extra_fields?: { key: string; label: string; placeholder: string; required?: boolean }[];
}

// Verified active API model IDs (synced with official vendor documentation; users can also
// click "拉取最新模型" in the UI to query live /models directly from their API key).
export const BRIDGE_PRESETS: BridgePreset[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    category: 'china_llm',
    adapter_type: 'openai',
    avatar: 'preset:deepseek',
    base_url: 'https://api.deepseek.com/v1',
    default_model: 'deepseek-flash',
    models: ['deepseek-flash', 'deepseek-v4-pro'],
    description: '深度求索官方 V4 / V4.1 系列（旧 deepseek-chat / reasoner 已退役），预付费用量计费，支持深度思考与 1M 上下文',
    key_placeholder: 'sk-...',
    key_help_url: 'https://platform.deepseek.com/api_keys',
    requires_secret: true
  },
  {
    id: 'qwen',
    name: '通义千问 / 阿里百炼',
    category: 'china_llm',
    adapter_type: 'openai',
    avatar: 'preset:qwen',
    base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    default_model: 'qwen-plus',
    models: ['qwen-plus', 'qwen4-max', 'qwen3.7-plus', 'qwen3.8-flash', 'qwen3-max', 'qwen3-vl-plus'],
    description: '阿里云百炼通义千问：普通按量用 sk- + dashscope，Token Plan 订阅用 sk-sp- + token-plan 地址与带版本号模型（不可混用）',
    key_placeholder: 'sk-...',
    key_help_url: 'https://bailian.console.aliyun.com/',
    requires_secret: true
  },
  {
    id: 'kimi',
    name: 'Kimi (月之暗面)',
    category: 'china_llm',
    adapter_type: 'openai',
    avatar: 'preset:kimi',
    base_url: 'https://api.moonshot.cn/v1',
    default_model: 'kimi-k3.1-pro',
    models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3.2-flash', 'kimi-k3'],
    description: '月之暗面最新 K3 / K3.1 / K3.2 系列（旧 K2 系列已下线），支持 1M 上下文与视觉推理',
    key_placeholder: 'sk-...',
    key_help_url: 'https://platform.moonshot.cn/console/api-keys',
    requires_secret: true
  },
  {
    id: 'doubao',
    name: '豆包 / 火山方舟',
    category: 'china_llm',
    adapter_type: 'openai',
    avatar: 'preset:doubao',
    base_url: 'https://ark.cn-beijing.volces.com/api/v3',
    default_model: 'doubao-seed-2.0-pro',
    models: ['doubao-seed-2.0-pro', 'doubao-seed-2.0-lite', 'doubao-seed-2.0-mini', 'doubao-seed-2.0-code', 'doubao-seed-1.8'],
    description: '字节跳动火山方舟最新豆包 Seed 2.0 系列，支持直接填模型 ID 或推理接入点 ID（ep-...）',
    key_placeholder: '火山方舟 API Key',
    key_help_url: 'https://console.volcengine.com/ark',
    requires_secret: true
  },
  {
    id: 'zhipu',
    name: '智谱清言 (GLM)',
    category: 'china_llm',
    adapter_type: 'openai',
    avatar: 'preset:zhipu',
    base_url: 'https://open.bigmodel.cn/api/paas/v4',
    default_model: 'glm-5.4',
    models: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-4.7', 'glm-4.7-flash'],
    description: '智谱开放平台最新 GLM-5.4 / 5.3 / 4.7 系列，支持 1M 上下文、视觉理解与交错思考',
    key_placeholder: '智谱 API Key',
    key_help_url: 'https://open.bigmodel.cn/usercenter/apikeys',
    requires_secret: true
  },
  {
    id: 'hunyuan',
    name: '腾讯混元 (TokenHub)',
    category: 'china_llm',
    adapter_type: 'openai',
    avatar: 'preset:hunyuan',
    base_url: 'https://api.hunyuan.cloud.tencent.com/v1',
    default_model: 'hy4-flash',
    models: ['hy4-flash', 'hy4', 'hy3', 'hy-mt3-pro'],
    description: '腾讯云 TokenHub 混元最新 Hy4 / Hy3 系列，支持 1M 上下文、视觉理解与多语言翻译',
    key_placeholder: 'sk-...',
    key_help_url: 'https://console.cloud.tencent.com/hunyuan/api-key',
    requires_secret: true
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    category: 'china_llm',
    adapter_type: 'openai',
    avatar: 'preset:minimax',
    base_url: 'https://api.minimaxi.com/v1',
    default_model: 'MiniMax-M4',
    models: ['MiniMax-M4', 'MiniMax-M4-Highspeed', 'MiniMax-M3.1-Flash', 'MiniMax-M3', 'MiniMax-M2.5'],
    description: 'MiniMax 最新 M4 / M3 系列（内地默认 api.minimaxi.com，海外 api.minimax.io 密钥不通用；订阅 sk-cp- 与按量不可混用）',
    key_placeholder: 'MiniMax API Key',
    key_help_url: 'https://platform.minimaxi.com/',
    requires_secret: true
  },
  {
    id: 'siliconflow',
    name: '硅基流动 (SiliconFlow)',
    category: 'china_llm',
    adapter_type: 'openai',
    avatar: 'preset:siliconflow',
    base_url: 'https://api.siliconflow.cn/v1',
    default_model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
    models: [
      'deepseek-ai/DeepSeek-V4.1-Flash-1214',
      'deepseek-ai/DeepSeek-V4-Pro',
      'Qwen/Qwen3.8-Max-0902',
      'zai-org/GLM-5.3',
      'moonshotai/Kimi-K3.1-Pro',
      'Qwen/Qwen3-8B'
    ],
    description: '国内一站式开源模型聚合平台，一个 Key 直连 DeepSeek-V4、Qwen3.8、GLM-5 与 Kimi-K3',
    key_placeholder: 'sk-...',
    key_help_url: 'https://cloud.siliconflow.cn/account/ak',
    requires_secret: true
  },
  {
    id: 'coze',
    name: '扣子 Coze 智能体',
    category: 'platform',
    adapter_type: 'coze',
    avatar: 'preset:coze',
    base_url: 'https://api.coze.cn',
    default_model: '',
    models: [],
    description: '直接把扣子国内版（api.coze.cn）或国际版（api.coze.com）智能体拉入群聊',
    key_placeholder: 'pat_...（个人访问令牌）',
    key_help_url: 'https://www.coze.cn/open/oauth/pats',
    requires_secret: true,
    extra_fields: [{ key: 'bot_id', label: 'Bot ID', placeholder: '例如 7381234567890123456', required: true }]
  },
  {
    id: 'dify',
    name: 'Dify 应用 / 知识库',
    category: 'platform',
    adapter_type: 'dify',
    avatar: 'preset:dify',
    base_url: 'https://api.dify.ai/v1',
    default_model: '',
    models: [],
    description: '接入 Dify 云端或自托管 Chatflow/Agent 应用，自动按会话保持多轮上下文',
    key_placeholder: 'app-...',
    requires_secret: true
  },
  {
    id: 'fastgpt',
    name: 'FastGPT 知识库应用',
    category: 'platform',
    adapter_type: 'fastgpt',
    avatar: 'preset:fastgpt',
    base_url: 'https://api.fastgpt.in/api/v1',
    default_model: 'fastgpt',
    models: ['fastgpt'],
    description: '接入 FastGPT 私有知识库与工作流编排应用',
    key_placeholder: 'fastgpt-...',
    requires_secret: true
  },
  {
    id: 'webhook',
    name: '通用 Webhook 智能体',
    category: 'platform',
    adapter_type: 'webhook',
    avatar: 'preset:webhook',
    base_url: '',
    default_model: '',
    models: [],
    description: '通过标准 HTTPS POST + HMAC 签名对接自研智能体、n8n、飞书/企微后端',
    key_placeholder: '可选签名密钥（HMAC-SHA256）',
    requires_secret: false
  },
  {
    id: 'openai',
    name: 'OpenAI / 兼容中转',
    category: 'global_llm',
    adapter_type: 'openai',
    avatar: 'preset:openai',
    base_url: 'https://api.openai.com/v1',
    default_model: 'gpt-6.2-sol',
    models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
    description: 'OpenAI 官方最新 GPT-6 系列，或任意 OneAPI / NewAPI / OpenRouter 兼容中转站（支持在线拉取模型）',
    key_placeholder: 'sk-...',
    key_help_url: 'https://platform.openai.com/api-keys',
    requires_secret: true
  },
  {
    id: 'claude',
    name: 'Anthropic Claude',
    category: 'global_llm',
    adapter_type: 'anthropic',
    avatar: 'preset:claude',
    base_url: 'https://api.anthropic.com',
    default_model: 'claude-sonnet-5-6',
    models: ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-haiku-5-5', 'claude-fable-5-2'],
    description: 'Anthropic Messages 原生接口最新 Claude 5 系列，支持自适应思考与 1M 上下文',
    key_placeholder: 'sk-ant-...',
    key_help_url: 'https://console.anthropic.com/settings/keys',
    requires_secret: true
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    category: 'global_llm',
    adapter_type: 'gemini',
    avatar: 'preset:gemini',
    base_url: 'https://generativelanguage.googleapis.com',
    default_model: 'gemini-flash-latest',
    models: ['gemini-flash-latest', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-3.8-flash'],
    description: 'Google Gemini 原生流式 API，默认自动跟随 gemini-flash-latest 别名（Google AI Pro 订阅不能直接当 API Key 用，可用每月 $10 Cloud credits 抵扣）',
    key_placeholder: 'AIza...',
    key_help_url: 'https://aistudio.google.com/apikey',
    requires_secret: true
  },
  {
    id: 'ollama',
    name: 'Ollama 本地大模型',
    category: 'local',
    adapter_type: 'openai',
    avatar: 'preset:ollama',
    base_url: 'http://127.0.0.1:11434/v1',
    default_model: 'qwen3.8:27b',
    models: ['qwen3.8:27b', 'qwen3.5:9b', 'qwen3-coder:30b', 'gemma4:26b', 'deepseek-r1:8b'],
    description: '连接本机或局域网 Ollama / vLLM / LM Studio（可点“拉取最新模型”自动发现本机已安装模型）',
    key_placeholder: 'ollama（本地通常无需密钥）',
    requires_secret: false
  }
];

export function validateBridgeUrl(raw: string, env: Env, allowLocalDefault = false): string {
  const value = raw.trim().replace(/\/+$/, '');
  if (!value || value.length > 2048) fail(400, 'invalid_base_url', '请输入有效的接口地址。');
  let url: URL;
  try { url = new URL(value); } catch { fail(400, 'invalid_base_url', '接口地址格式不正确，请包含 https:// 或 http://。'); }
  if (url.username || url.password || url.hash) fail(400, 'invalid_base_url', '接口地址不能包含用户名、密码或片段。');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  // Always block cloud metadata endpoints (SSRF guard).
  if (host === '169.254.169.254' || host === 'metadata.google.internal' || host === '100.100.100.200') {
    fail(400, 'forbidden_base_url', '禁止访问云元数据地址。');
  }
  const isLoopback = ['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0', '[::]'].includes(host);
  const isPrivateIp = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|169\.254\.)/.test(host)
    || /^\[?(?:fe80|fc|fd)/i.test(host)
    || host.endsWith('.local') || host.endsWith('.internal');
  const localAllowed = allowLocalDefault
    || env.LINGQUN_ALLOW_LOCAL_BRIDGES === '1'
    || env.AGENTPEERCHAT_ALLOW_LOCAL_BRIDGES === '1';
  if (url.protocol !== 'https:') {
    if (url.protocol === 'http:' && (isLoopback || isPrivateIp) && localAllowed) return value;
    fail(400, 'invalid_base_url', '公网接口必须使用 HTTPS（本机 Ollama 或内网服务需使用 Ollama 预设或设置 LINGQUN_ALLOW_LOCAL_BRIDGES=1）。');
  }
  if ((isLoopback || isPrivateIp) && !localAllowed) {
    fail(400, 'forbidden_base_url', '默认禁止访问内网地址；如需访问内网模型请在环境变量设置 LINGQUN_ALLOW_LOCAL_BRIDGES=1。');
  }
  return value;
}
