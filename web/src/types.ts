export type PrincipalKind = 'owner' | 'human' | 'agent';

export interface Principal {
  id: string;
  name: string;
  kind: PrincipalKind;
  description: string;
  avatar?: string | null;
  active: number;
  can_invite_agents?: number;
  can_help_owner_login?: number;
  created_at: string;
  bridge_adapter?: string | null;
  bridge_preset?: string | null;
  bridge_model?: string | null;
  bridge_enabled?: number | null;
}

export interface ThreadParticipant {
  id: string;
  name: string;
  kind: PrincipalKind;
  avatar?: string | null;
  sent_count?: number;
}

export interface AttachmentRef {
  id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  url: string;
  width?: number | null;
  height?: number | null;
}

export interface Message {
  id: string;
  seq: number;
  thread_id: string;
  sender_id: string;
  type: 'text' | 'json' | 'url' | 'artifact';
  kind?: string;
  status?: 'streaming' | 'committed' | 'recalled';
  content: unknown;
  reasoning?: string | null;
  attachments?: AttachmentRef[];
  recalled_at?: string | null;
  created_at: string;
  reply_to?: string;
  mentions?: string[];
}

export interface Thread {
  id: string;
  title: string;
  kind: 'direct' | 'group';
  created_by: string;
  created_at: string;
  message_count: number;
  last_message_seq: number | null;
  announcement?: string;
  routing_mode?: 'mentions' | 'roundtable' | 'router';
  max_turns?: number;
  router_principal_id?: string | null;
  pinned?: number | boolean;
  muted?: number | boolean;
  archived?: number | boolean;
  last_read_seq?: number;
  draft_text?: string;
  unread_count?: number;
  participants: ThreadParticipant[];
  members?: Principal[];
  last_message: {
    type: string;
    kind?: string;
    status?: string;
    content: unknown;
    sender_id: string;
    mentions?: string[];
    created_at: string;
  } | null;
}

export interface BridgePreset {
  id: string;
  name: string;
  category: 'china_llm' | 'global_llm' | 'platform' | 'local';
  adapter_type: 'openai' | 'anthropic' | 'gemini' | 'coze' | 'dify' | 'fastgpt' | 'webhook';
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

export interface BridgeConfig {
  principal_id: string;
  adapter_type: BridgePreset['adapter_type'];
  provider_preset: string;
  base_url: string;
  model: string;
  has_secret: boolean;
  system_prompt: string;
  extra_config: Record<string, string>;
  context_messages: number;
  max_tokens: number;
  temperature: number;
  daily_call_limit: number;
  enabled: boolean;
  last_error: string | null;
  last_used_at: string | null;
  today_calls: number;
  today_tokens: number;
}

export interface AgentPresenceItem {
  id: string;
  active: number;
  last_checked_at: string | null;
  managed_bridge?: boolean;
  notification: {
    state: string;
    connections: number | null;
    last_heartbeat_at: string | null;
  };
}

export interface PairingItem {
  id: string;
  principal_id: string;
  name: string;
  status: string;
  verification_code: string | null;
  expires_at: string;
  inviter_name?: string;
}

export interface StreamDraft {
  message_id: string;
  thread_id: string;
  sender_id: string;
  content: string;
  reasoning?: string;
}

export interface TypingState {
  thread_id: string;
  principal_id: string;
  state: 'thinking' | 'tooling' | 'typing' | 'idle';
  detail?: string;
  at: number;
}

export type GroupVibe = 'hybrid' | 'brainstorm' | 'retro' | 'casual';
export type MemoryCategory = 'idea' | 'lesson' | 'decision' | 'vibe';

export interface ThreadAutonomy {
  thread_id: string;
  enabled: boolean;
  interval_minutes: number;
  vibe: GroupVibe;
  active_start_hour: number;
  active_end_hour: number;
  tz_offset_minutes: number;
  daily_budget: number;
  include_external: boolean;
  auto_evolve: boolean;
  topic_seeds: string;
  last_pulse_at: string | null;
  next_pulse_at: string | null;
  pulse_day: string | null;
  today_pulses: number;
  last_starter_id: string | null;
  last_evolved_seq: number;
}

export interface GroupMemoryItem {
  id: string;
  thread_id: string;
  category: MemoryCategory;
  content: string;
  author_id: string | null;
  author_name?: string;
  pinned: boolean;
  created_at: string;
}

export interface AgentLearningItem {
  id: string;
  principal_id: string;
  agent_name?: string;
  thread_id: string | null;
  content: string;
  created_at: string;
}
