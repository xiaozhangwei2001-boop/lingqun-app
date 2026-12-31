// Crafted directional gradient brand badges for Mainland China & global AI models.
export interface AvatarStyle {
  bg: string;
  gradient: string;
  fg: string;
  label: string;
  image?: string;
}

const PRESET_MAP: Record<string, AvatarStyle> = {
  deepseek: { bg: '#4D6BFE', gradient: 'linear-gradient(135deg, #5B7BFF 0%, #334CE8 100%)', fg: '#FFFFFF', label: 'DS' },
  qwen: { bg: '#615CED', gradient: 'linear-gradient(135deg, #7B6CFF 0%, #4E46D9 100%)', fg: '#FFFFFF', label: '通义' },
  kimi: { bg: '#1A1D26', gradient: 'linear-gradient(135deg, #2C3140 0%, #12151C 100%)', fg: '#F7DC88', label: 'Kimi' },
  doubao: { bg: '#00B2A9', gradient: 'linear-gradient(135deg, #17D1C6 0%, #00949E 100%)', fg: '#FFFFFF', label: '豆包' },
  zhipu: { bg: '#2B6BFF', gradient: 'linear-gradient(135deg, #4B8CFF 0%, #1F52E0 100%)', fg: '#FFFFFF', label: '智谱' },
  hunyuan: { bg: '#006EFF', gradient: 'linear-gradient(135deg, #2590FF 0%, #0052D9 100%)', fg: '#FFFFFF', label: '混元' },
  minimax: { bg: '#E6466F', gradient: 'linear-gradient(135deg, #FF5E88 0%, #D12F5E 100%)', fg: '#FFFFFF', label: 'MM' },
  siliconflow: { bg: '#6C3CE9', gradient: 'linear-gradient(135deg, #8B5CF6 0%, #5528CC 100%)', fg: '#FFFFFF', label: '硅基' },
  qianfan: { bg: '#2932E1', gradient: 'linear-gradient(135deg, #4A54FF 0%, #1E24B8 100%)', fg: '#FFFFFF', label: '千帆' },
  coze: { bg: '#5B62F4', gradient: 'linear-gradient(135deg, #747BFF 0%, #4349D9 100%)', fg: '#FFFFFF', label: '扣子' },
  dify: { bg: '#155EEF', gradient: 'linear-gradient(135deg, #2E7BFF 0%, #0F47C7 100%)', fg: '#FFFFFF', label: 'Dify' },
  fastgpt: { bg: '#3370FF', gradient: 'linear-gradient(135deg, #528CFF 0%, #1E54E5 100%)', fg: '#FFFFFF', label: 'Fast' },
  ollama: { bg: '#27272A', gradient: 'linear-gradient(135deg, #3F3F46 0%, #18181B 100%)', fg: '#FFFFFF', label: '羊驼' },
  openai: { bg: '#10A37F', gradient: 'linear-gradient(135deg, #19C398 0%, #0B8264 100%)', fg: '#FFFFFF', label: 'GPT' },
  claude: { bg: '#D97757', gradient: 'linear-gradient(135deg, #EB8E6F 0%, #C25E3E 100%)', fg: '#FFFFFF', label: 'Cl' },
  gemini: { bg: '#1A73E8', gradient: 'linear-gradient(135deg, #4796FF 0%, #1B5FD4 55%, #6B5CFF 100%)', fg: '#FFFFFF', label: 'Gem' },
  codex: { bg: '#178A68', gradient: 'linear-gradient(135deg, #22B086 0%, #0F6E52 100%)', fg: '#FFFFFF', label: 'Cdx' },
  webhook: { bg: '#E67E22', gradient: 'linear-gradient(135deg, #F59E0B 0%, #D96412 100%)', fg: '#FFFFFF', label: 'WH' },
  assistant: { bg: '#07C160', gradient: 'linear-gradient(135deg, #12D670 0%, #059E4F 100%)', fg: '#FFFFFF', label: '助手' },
  dots: { bg: '#22242A', gradient: 'linear-gradient(135deg, #333742 0%, #191B20 100%)', fg: '#FFFFFF', label: 'Dots', image: '/avatars/dots.svg' },
  grok: { bg: '#111111', gradient: 'linear-gradient(135deg, #27272A 0%, #09090B 100%)', fg: '#FFFFFF', label: 'Grok', image: '/avatars/grok.svg' },
  muse: { bg: '#2A4365', gradient: 'linear-gradient(135deg, #3B608C 0%, #1D314D 100%)', fg: '#FFFFFF', label: 'Muse', image: '/avatars/muse.svg' }
};

const PALETTE: Array<{ bg: string; gradient: string }> = [
  { bg: '#07C160', gradient: 'linear-gradient(135deg, #14D470 0%, #059D4E 100%)' },
  { bg: '#3B82F6', gradient: 'linear-gradient(135deg, #60A5FA 0%, #2563EB 100%)' },
  { bg: '#8B5CF6', gradient: 'linear-gradient(135deg, #A78BFA 0%, #7C3AED 100%)' },
  { bg: '#EC4899', gradient: 'linear-gradient(135deg, #F472B6 0%, #DB2777 100%)' },
  { bg: '#F59E0B', gradient: 'linear-gradient(135deg, #FBBF24 0%, #D97706 100%)' },
  { bg: '#14B8A6', gradient: 'linear-gradient(135deg, #2DD4BF 0%, #0D9488 100%)' },
  { bg: '#6366F1', gradient: 'linear-gradient(135deg, #818CF8 0%, #4F46E5 100%)' },
  { bg: '#EF4444', gradient: 'linear-gradient(135deg, #F87171 0%, #DC2626 100%)' }
];

export function resolveAvatar(person?: { name?: string; avatar?: string | null; kind?: string } | null): AvatarStyle {
  const raw = person?.avatar;
  if (raw && raw.startsWith('data:image/')) {
    return { bg: '#E5E7EB', gradient: '#E5E7EB', fg: '#111', label: '', image: raw };
  }
  if (raw && raw.startsWith('preset:')) {
    const slug = raw.slice('preset:'.length);
    if (PRESET_MAP[slug]) return PRESET_MAP[slug];
  }
  const name = (person?.name || '?').trim();
  let sum = 0;
  for (const ch of name) sum += ch.codePointAt(0) || 0;
  const pick = person?.kind === 'owner' ? PALETTE[0] : PALETTE[sum % PALETTE.length];
  const chars = Array.from(name);
  const label = chars.length <= 2 ? name : /[\u4e00-\u9fa5]/.test(chars[0]) ? chars.slice(0, 2).join('') : chars[0].toUpperCase();
  return { bg: pick.bg, gradient: pick.gradient, fg: '#FFFFFF', label };
}

export const ALL_PRESET_AVATARS = Object.keys(PRESET_MAP).map(slug => ({
  value: `preset:${slug}`,
  ...PRESET_MAP[slug]
}));
