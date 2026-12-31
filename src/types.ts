export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  SETUP_SECRET: string;
  NOTIFICATIONS?: DurableObjectNamespace;
  AGENTPEERCHAT_WAKE_WEBHOOKS?: string;
  AGENTPEERCHAT_MASTER_KEY?: string;
  AGENTPEERCHAT_ALLOW_LOCAL_BRIDGES?: string;
  LINGQUN_MASTER_KEY?: string;
  LINGQUN_PREVIOUS_MASTER_KEY?: string;
  LINGQUN_ALLOW_LOCAL_BRIDGES?: string;
  LINGQUN_PUBLIC_URL?: string;
}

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
}

export type MessageKind = 'text' | 'markdown' | 'image' | 'file' | 'audio' | 'card' | 'system' | 'json' | 'url' | 'artifact';
export type MessageStatus = 'streaming' | 'committed' | 'recalled';

export interface AttachmentRef {
  id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  url: string;
  width?: number | null;
  height?: number | null;
}

export interface ToolEvent {
  name: string;
  status: 'running' | 'done' | 'error';
  detail?: string;
  at?: string;
}

export interface Message {
  id: string;
  seq: number;
  thread_id: string;
  sender_id: string;
  type: 'text' | 'json' | 'url' | 'artifact';
  kind?: MessageKind;
  status?: MessageStatus;
  content: unknown;
  reasoning?: string | null;
  tool_events?: ToolEvent[];
  attachments?: AttachmentRef[];
  recalled_at?: string | null;
  edited_at?: string | null;
  created_at: string;
  acked_at?: string | null;
  reply_to?: string;
  mentions?: string[];
}

export interface NewMessage {
  id: string;
  thread_id: string;
  sender_id: string;
  type: Message['type'];
  kind?: MessageKind;
  status?: MessageStatus;
  content: unknown;
  reasoning?: string | null;
  tool_events?: ToolEvent[];
  attachments?: AttachmentRef[];
  idempotency_key: string;
  request_hash: string;
  reply_to?: string;
  mentions?: string[];
  recipients: string[];
  new_thread?: { title: string; members: string[]; kind?: 'group' | 'direct' };
}

export type BridgeAdapterType = 'openai' | 'anthropic' | 'gemini' | 'coze' | 'dify' | 'fastgpt' | 'webhook';

export interface AgentBridgeRow {
  principal_id: string;
  adapter_type: BridgeAdapterType;
  provider_preset: string;
  base_url: string;
  model: string;
  encrypted_secret: string | null;
  system_prompt: string;
  extra_config: string;
  context_messages: number;
  max_tokens: number;
  temperature: number;
  daily_call_limit: number;
  enabled: number;
  last_error: string | null;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Page<T> {
  items: T[];
  next_cursor: string;
  has_more: boolean;
}

export interface MessageStore {
  put(message: NewMessage): Promise<{ message: Message; replayed: boolean }>;
  get(id: string): Promise<Message | null>;
  listInbox(principal: string, cursor: number, limit: number, includeAcked: boolean): Promise<Page<Message>>;
  listThread(thread: string, cursor: number, limit: number): Promise<Page<Message>>;
  ack(id: string, principal: string): Promise<string | null>;
}
