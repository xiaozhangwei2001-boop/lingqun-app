CREATE TABLE IF NOT EXISTS thread_autonomy (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  interval_minutes INTEGER NOT NULL DEFAULT 60,
  vibe TEXT NOT NULL DEFAULT 'hybrid',
  active_start_hour INTEGER NOT NULL DEFAULT 9,
  active_end_hour INTEGER NOT NULL DEFAULT 23,
  tz_offset_minutes INTEGER NOT NULL DEFAULT 480,
  daily_budget INTEGER NOT NULL DEFAULT 8,
  include_external INTEGER NOT NULL DEFAULT 1,
  auto_evolve INTEGER NOT NULL DEFAULT 1,
  topic_seeds TEXT NOT NULL DEFAULT '',
  last_pulse_at TEXT,
  next_pulse_at TEXT,
  pulse_day TEXT,
  today_pulses INTEGER NOT NULL DEFAULT 0,
  last_starter_id TEXT,
  last_evolved_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS group_memories (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT 'idea',
  content TEXT NOT NULL,
  author_id TEXT REFERENCES principals(id),
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_group_memories_thread
  ON group_memories(thread_id, pinned DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_learnings (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_agent_learnings_principal
  ON agent_learnings(principal_id, created_at DESC);
