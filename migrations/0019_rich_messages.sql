/* Rich message metadata, streaming/thinking support, attachments, and recall.
   Preserves messages.type CHECK constraint for 100% backward compatibility with
   legacy AgentPeerChat CLI and Cloudflare D1 foreign-key constraints. */
ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text';
ALTER TABLE messages ADD COLUMN status TEXT NOT NULL DEFAULT 'committed';
ALTER TABLE messages ADD COLUMN reasoning TEXT;
ALTER TABLE messages ADD COLUMN tool_events TEXT;
ALTER TABLE messages ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';
ALTER TABLE messages ADD COLUMN recalled_at TEXT;
ALTER TABLE messages ADD COLUMN edited_at TEXT;
