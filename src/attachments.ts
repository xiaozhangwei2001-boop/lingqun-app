import type { AttachmentRef, Env, Principal } from './types';
import { fail, hash, id } from './security';

// 1.5 MiB default max attachment size keeps D1 row sizes well within Cloudflare Free Tier limits
// while comfortably storing compressed screenshots, photos, PDFs, Markdown, and code files.
const MAX_ATTACHMENT_BYTES = 1536 * 1024;

const ALLOWED_MIME_PREFIXES = [
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
  'application/pdf', 'application/json',
  'text/plain', 'text/markdown', 'text/csv', 'text/html',
  'audio/webm', 'audio/mpeg', 'audio/ogg', 'audio/mp4', 'audio/wav'
];

function allowedMime(mime: string): string {
  const clean = mime.split(';')[0].trim().toLowerCase();
  if (ALLOWED_MIME_PREFIXES.includes(clean)) return clean;
  if (clean.startsWith('text/')) return clean;
  return 'application/octet-stream';
}

function sanitizeFilename(name: string): string {
  const cleaned = name.replace(/[\x00-\x1f\\/:*?"<>|]/g, '_').trim();
  return (cleaned || 'file').slice(0, 140);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function attachmentRoutes(request: Request, env: Env, path: string, principal: Principal): Promise<Response | null> {
  if (path === '/attachments' && request.method === 'POST') {
    const contentType = request.headers.get('Content-Type')?.toLowerCase() || '';
    let filename = 'attachment';
    let mimeType = 'application/octet-stream';
    let bytes: Uint8Array;
    let threadId: string | null = null;
    let width: number | null = null;
    let height: number | null = null;

    if (contentType.startsWith('multipart/form-data')) {
      const form = await request.formData();
      const file = form.get('file');
      if (!file || typeof file === 'string') fail(400, 'invalid_file', '请上传文件（字段名 file）。');
      if (file.size <= 0 || file.size > MAX_ATTACHMENT_BYTES) {
        fail(413, 'file_too_large', `文件大小不能超过 ${Math.round(MAX_ATTACHMENT_BYTES / 1024)} KB（图片建议自动压缩）。`);
      }
      filename = sanitizeFilename(file.name || 'file');
      mimeType = allowedMime(file.type || 'application/octet-stream');
      bytes = new Uint8Array(await file.arrayBuffer());
      const rawThread = form.get('thread_id');
      if (typeof rawThread === 'string' && rawThread.trim()) threadId = rawThread.trim();
      const rawW = Number(form.get('width')), rawH = Number(form.get('height'));
      if (Number.isInteger(rawW) && rawW > 0 && rawW < 20000) width = rawW;
      if (Number.isInteger(rawH) && rawH > 0 && rawH < 20000) height = rawH;
    } else if (contentType.startsWith('application/json')) {
      const raw = await request.text();
      if (raw.length > MAX_ATTACHMENT_BYTES * 1.5) fail(413, 'file_too_large', '附件体积超出限制。');
      let body: Record<string, unknown>;
      try { body = JSON.parse(raw); } catch { fail(400, 'invalid_json', 'JSON 格式错误。'); }
      if (typeof body.data_base64 !== 'string' || !body.data_base64) fail(400, 'invalid_file', '缺少 data_base64。');
      try { bytes = base64ToBytes(body.data_base64); } catch { fail(400, 'invalid_file', 'Base64 编码无效。'); }
      if (!bytes.byteLength || bytes.byteLength > MAX_ATTACHMENT_BYTES) fail(413, 'file_too_large', '文件大小超出 1.5 MB 限制。');
      filename = sanitizeFilename(typeof body.filename === 'string' ? body.filename : 'file');
      mimeType = allowedMime(typeof body.mime_type === 'string' ? body.mime_type : 'application/octet-stream');
      if (typeof body.thread_id === 'string' && body.thread_id.trim()) threadId = body.thread_id.trim();
      if (typeof body.width === 'number' && Number.isInteger(body.width)) width = body.width;
      if (typeof body.height === 'number' && Number.isInteger(body.height)) height = body.height;
    } else {
      fail(415, 'content_type', '请使用 multipart/form-data 或 application/json 上传附件。');
    }

    if (threadId) {
      const exists = await env.DB.prepare('SELECT 1 FROM threads WHERE id = ?').bind(threadId).first();
      if (!exists) fail(404, 'not_found', '会话不存在。');
      if (principal.kind === 'agent') {
        const member = await env.DB.prepare('SELECT 1 FROM thread_members WHERE thread_id = ? AND principal_id = ?')
          .bind(threadId, principal.id).first();
        if (!member) fail(404, 'not_found', '会话不存在。');
      }
    }

    const attachmentId = id('att');
    const b64 = bytesToBase64(bytes);
    const sha256 = await hash(b64);
    await env.DB.prepare(
      `INSERT INTO attachments(id, uploader_id, thread_id, filename, mime_type, size_bytes, sha256, width, height, data_base64)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(attachmentId, principal.id, threadId, filename, mimeType, bytes.byteLength, sha256, width, height, b64).run();

    const ref: AttachmentRef = {
      id: attachmentId,
      filename,
      mime_type: mimeType,
      size_bytes: bytes.byteLength,
      url: `/api/v1/attachments/${attachmentId}`,
      ...(width ? { width } : {}),
      ...(height ? { height } : {})
    };
    return Response.json({ attachment: ref }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
  }

  const match = /^\/attachments\/([^/]+)$/.exec(path);
  if (match && (request.method === 'GET' || request.method === 'HEAD')) {
    const row = await env.DB.prepare(
      'SELECT id, uploader_id, thread_id, filename, mime_type, size_bytes, sha256, data_base64 FROM attachments WHERE id = ?'
    ).bind(match[1]).first<{
      id: string; uploader_id: string; thread_id: string | null; filename: string;
      mime_type: string; size_bytes: number; sha256: string; data_base64: string | null;
    }>();
    if (!row || !row.data_base64) fail(404, 'not_found', '附件不存在。');
    if (principal.kind === 'agent' && row.uploader_id !== principal.id) {
      if (!row.thread_id) fail(404, 'not_found', '附件不存在。');
      const member = await env.DB.prepare('SELECT 1 FROM thread_members WHERE thread_id = ? AND principal_id = ?')
        .bind(row.thread_id, principal.id).first();
      if (!member) fail(404, 'not_found', '附件不存在。');
    }
    const bytes = request.method === 'HEAD' ? null : base64ToBytes(row.data_base64);
    const inline = row.mime_type.startsWith('image/') || row.mime_type.startsWith('audio/') || row.mime_type === 'application/pdf';
    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': row.mime_type,
        'Content-Length': String(row.size_bytes),
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(row.filename)}`,
        'Cache-Control': 'private, max-age=31536000, immutable',
        'ETag': `"${row.sha256.slice(0, 24)}"`
      }
    });
  }
  return null;
}

export async function loadAttachmentDataUrl(env: Env, attachmentId: string): Promise<{ mime_type: string; data_url: string } | null> {
  const row = await env.DB.prepare('SELECT mime_type, data_base64 FROM attachments WHERE id = ?')
    .bind(attachmentId).first<{ mime_type: string; data_base64: string | null }>();
  if (!row || !row.data_base64 || !row.mime_type.startsWith('image/')) return null;
  return { mime_type: row.mime_type, data_url: `data:${row.mime_type};base64,${row.data_base64}` };
}
