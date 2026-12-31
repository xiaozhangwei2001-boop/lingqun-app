import type { AttachmentRef } from './types';

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function api<T = unknown>(
  path: string,
  options: { method?: string; data?: unknown; key?: string } = {}
): Promise<T> {
  const { method = 'GET', data, key } = options;
  const headers: Record<string, string> = {};
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  if (key) headers['Idempotency-Key'] = key;
  const response = await fetch(`/api/v1${path}`, {
    method,
    headers,
    body: data === undefined ? undefined : JSON.stringify(data),
    credentials: 'same-origin'
  });
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* ignore */ }
  if (!response.ok) {
    const errObj = parsed.error as { message?: string; code?: string } | undefined;
    throw new ApiError(errObj?.message || `请求失败 (${response.status})`, response.status, errObj?.code);
  }
  return parsed as T;
}

export async function allPages<T>(path: string, initial = '0'): Promise<{ items: T[]; next_cursor: string; last: Record<string, unknown> }> {
  const items: T[] = [];
  let cursor = initial;
  let last: Record<string, unknown> = {};
  do {
    const sep = path.includes('?') ? '&' : '?';
    const page = await api<{ items: T[]; next_cursor: string; has_more: boolean } & Record<string, unknown>>(
      `${path}${sep}after=${cursor}&limit=100`
    );
    items.push(...page.items);
    cursor = page.next_cursor;
    last = page;
    if (!page.has_more) break;
  } while (true);
  return { items, next_cursor: cursor, last };
}

// Client-side smart image compression so screenshots & phone photos stay nimble on Cloudflare D1 Free Tier.
async function maybeCompressImage(file: File): Promise<{ blob: Blob; filename: string; mime: string; width?: number; height?: number }> {
  if (!file.type.startsWith('image/') || file.type === 'image/gif') {
    return { blob: file, filename: file.name, mime: file.type || 'application/octet-stream' };
  }
  try {
    const bitmap = await createImageBitmap(file);
    let { width, height } = bitmap;
    const maxDim = 1600;
    if (width > maxDim || height > maxDim) {
      const ratio = Math.min(maxDim / width, maxDim / height);
      width = Math.round(width * ratio);
      height = Math.round(height * ratio);
    }
    if (file.size <= 900 * 1024 && width === bitmap.width && height === bitmap.height) {
      bitmap.close();
      return { blob: file, filename: file.name, mime: file.type, width, height };
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx?.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', 0.84));
    if (blob && blob.size < file.size) {
      const name = file.name.replace(/\.[^.]+$/, '') + '.webp';
      return { blob, filename: name, mime: 'image/webp', width, height };
    }
    return { blob: file, filename: file.name, mime: file.type, width, height };
  } catch {
    return { blob: file, filename: file.name, mime: file.type || 'application/octet-stream' };
  }
}

export async function uploadAttachment(file: File, threadId?: string): Promise<AttachmentRef> {
  const prepared = await maybeCompressImage(file);
  if (prepared.blob.size > 1536 * 1024) {
    throw new Error('文件体积不能超过 1.5 MB（大文件建议发送链接或压缩后上传）。');
  }
  const form = new FormData();
  form.append('file', prepared.blob, prepared.filename);
  if (threadId) form.append('thread_id', threadId);
  if (prepared.width) form.append('width', String(prepared.width));
  if (prepared.height) form.append('height', String(prepared.height));

  const response = await fetch('/api/v1/attachments', {
    method: 'POST',
    body: form,
    credentials: 'same-origin'
  });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error?.message || `上传失败 (${response.status})`);
  }
  return data.attachment as AttachmentRef;
}

export interface BrowserStreamHandlers {
  onMailboxChanged: () => void;
  onTyping: (ev: { thread_id: string; principal_id: string; state: 'thinking' | 'tooling' | 'typing' | 'idle'; detail?: string }) => void;
  onStreamDelta: (ev: { thread_id: string; message_id: string; sender_id: string; content: string; reasoning?: string; done?: boolean }) => void;
  onMessageUpdated: (ev: { thread_id: string; message_id: string; status: string }) => void;
  onStateChange: (connected: boolean) => void;
}

export function createRealtimeClient(handlers: BrowserStreamHandlers) {
  let active = false;
  let socket: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let failures = 0;
  let lastPong = 0;

  const clearTimers = () => {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
  };

  function connect() {
    if (!active) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const target = `${proto}//${location.host}/api/v1/browser/events`;
    let ws: WebSocket;
    try { ws = new WebSocket(target, 'apc-v1'); } catch { scheduleRetry(); return; }
    socket = ws;

    ws.onopen = () => {
      if (!active) { ws.close(); return; }
      failures = 0;
      lastPong = Date.now();
      handlers.onStateChange(true);
      pingTimer = setInterval(() => {
        if (Date.now() - lastPong > 90000) { ws.close(); return; }
        if (ws.readyState === WebSocket.OPEN) ws.send('ping');
      }, 25000);
    };

    ws.onmessage = event => {
      if (event.data === 'pong') { lastPong = Date.now(); return; }
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.type === 'mailbox_changed') handlers.onMailboxChanged();
        else if (msg.type === 'typing') handlers.onTyping(msg);
        else if (msg.type === 'stream_delta') handlers.onStreamDelta(msg);
        else if (msg.type === 'message_updated') handlers.onMessageUpdated(msg);
      } catch { /* ignore */ }
    };

    ws.onerror = () => ws.close();
    ws.onclose = () => {
      if (socket !== ws) return;
      clearTimers();
      handlers.onStateChange(false);
      scheduleRetry();
    };
  }

  function scheduleRetry() {
    if (!active) return;
    clearTimers();
    const delay = Math.min(30000, 1000 * 2 ** Math.min(failures++, 5));
    retryTimer = setTimeout(connect, delay);
  }

  return {
    start() { if (active) return; active = true; connect(); },
    stop() {
      active = false;
      clearTimers();
      const old = socket;
      socket = null;
      old?.close();
      handlers.onStateChange(false);
    }
  };
}
