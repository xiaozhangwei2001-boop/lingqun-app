/* Zero-config attachments table: works directly on Cloudflare D1 free tier
   without requiring R2 setup, and optionally supports local disk/object storage keys. */
CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  uploader_id TEXT NOT NULL REFERENCES principals(id),
  thread_id TEXT REFERENCES threads(id),
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  storage_key TEXT,
  data_base64 TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX attachments_thread ON attachments(thread_id, created_at);
CREATE INDEX attachments_uploader ON attachments(uploader_id, created_at);
