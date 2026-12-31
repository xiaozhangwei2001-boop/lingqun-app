/* WeChat-style thread preferences (pin, mute, archive, synced read cursor, draft)
   plus group announcements and multi-agent anti-loop routing controls. */
ALTER TABLE threads ADD COLUMN announcement TEXT NOT NULL DEFAULT '';
ALTER TABLE threads ADD COLUMN routing_mode TEXT NOT NULL DEFAULT 'mentions' CHECK (routing_mode IN ('mentions', 'roundtable', 'router'));
ALTER TABLE threads ADD COLUMN max_turns INTEGER NOT NULL DEFAULT 3;
ALTER TABLE threads ADD COLUMN router_principal_id TEXT REFERENCES principals(id);

CREATE TABLE thread_preferences (
  principal_id TEXT NOT NULL REFERENCES principals(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  muted INTEGER NOT NULL DEFAULT 0 CHECK (muted IN (0, 1)),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  draft_text TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (principal_id, thread_id)
);
CREATE INDEX thread_preferences_principal ON thread_preferences(principal_id, pinned DESC, updated_at DESC);

CREATE TABLE thread_turn_guards (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
  chain_root_seq INTEGER NOT NULL DEFAULT 0,
  agent_turns INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
