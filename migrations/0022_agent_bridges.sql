/* Built-in L1 (LLM API) and L2 (Coze / Dify / FastGPT / Webhook) AI agent bridges.
   Secrets are AES-256-GCM encrypted in encrypted_secret and never returned via API. */
CREATE TABLE agent_bridges (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id) ON DELETE CASCADE,
  adapter_type TEXT NOT NULL CHECK (adapter_type IN ('openai', 'anthropic', 'gemini', 'coze', 'dify', 'fastgpt', 'webhook')),
  provider_preset TEXT NOT NULL DEFAULT 'custom',
  base_url TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  encrypted_secret TEXT,
  system_prompt TEXT NOT NULL DEFAULT '',
  extra_config TEXT NOT NULL DEFAULT '{}',
  context_messages INTEGER NOT NULL DEFAULT 20,
  max_tokens INTEGER NOT NULL DEFAULT 4096,
  temperature REAL NOT NULL DEFAULT 0.7,
  daily_call_limit INTEGER NOT NULL DEFAULT 200,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_error TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE agent_usage_daily (
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  call_count INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (principal_id, day)
);

CREATE TABLE bridge_conversations (
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (principal_id, thread_id)
);
