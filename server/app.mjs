import { createServer } from 'node:http';
import { readFile, mkdir, chmod } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { SQLiteDatabase } from './sqlite.mjs';
import { createLocalMailboxHub } from './local-hub.mjs';

const types = {
  '.tgz': 'application/gzip',
  '.zip': 'application/zip',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.md': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8'
};

const MAX_JSON_BODY = 65536;
const MAX_UPLOAD_BODY = 3 * 1024 * 1024; // 3 MiB for /api/v1/attachments

function readBody(request, maxBytes) {
  return new Promise((resolveBody, reject) => {
    const chunks = []; let size = 0;
    const data = chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        request.off('data', data); request.resume();
        reject(Object.assign(new Error('Request is too large.'), { status: 413 }));
      } else chunks.push(chunk);
    };
    request.on('data', data);
    request.once('end', () => resolveBody(Buffer.concat(chunks)));
    request.once('error', reject);
  });
}

function isLoopbackHost(hostname) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}

function isPrivateLanHost(hostname) {
  return isLoopbackHost(hostname)
    || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostname);
}

function makeOriginResolver(origin, lanOk) {
  const localHttpMode = origin.protocol === 'http:' && isPrivateLanHost(origin.hostname);
  return function resolveRequestOrigin(rawHost, rawOrigin) {
    if (!localHttpMode) return origin;
    if (typeof rawOrigin === 'string' && rawOrigin === origin.origin) return origin;
    if (typeof rawHost !== 'string' || !rawHost.trim() || /[\s/@\\]/.test(rawHost)) return origin;
    try {
      const candidate = new URL(`http://${rawHost.trim()}`);
      if (isLoopbackHost(candidate.hostname) || (lanOk && isPrivateLanHost(candidate.hostname))) {
        if (!rawOrigin || rawOrigin === candidate.origin) return candidate;
      }
    } catch { /* Fall back to configured origin */ }
    return origin;
  };
}

export async function createApplication({ worker, databasePath, setupSecret, publicUrl, assetsDirectory, migrationsDirectory, masterKey, allowLocalBridges, allowLanHttp }) {
  const origin = new URL(publicUrl);
  if (origin.pathname !== '/' || origin.username || origin.password || origin.search || origin.hash || !['http:', 'https:'].includes(origin.protocol)) {
    throw new Error('LINGQUN_PUBLIC_URL must be an HTTP(S) origin without a path or credentials.');
  }
  const lanOk = allowLanHttp || process.env.LINGQUN_ALLOW_LAN_HTTP === '1' || process.env.AGENTPEERCHAT_ALLOW_LAN_HTTP === '1';
  if (origin.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) && !(lanOk && isPrivateLanHost(origin.hostname))) {
    throw new Error('Use HTTPS for a public server; terminate TLS at your reverse proxy.');
  }
  if (typeof setupSecret !== 'string' || setupSecret.length < 24) {
    throw new Error('SETUP_SECRET must contain at least 24 characters.');
  }

  const path = resolve(databasePath);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const database = new SQLiteDatabase(path);
  try { await chmod(path, 0o600); } catch { /* Windows NTFS ignores POSIX chmod */ }
  try { await database.migrate(resolve(migrationsDirectory)); } catch (error) { database.close(); throw error; }

  const resolveRequestOrigin = makeOriginResolver(origin, lanOk);

  let environment;
  const hub = createLocalMailboxHub({
    database,
    origin,
    resolveRequestOrigin,
    onPulse: threadId => {
      if (environment && typeof worker.runScheduledPulse === 'function') {
        return worker.runScheduledPulse(environment, threadId);
      }
    }
  });

  environment = {
    DB: database,
    SETUP_SECRET: setupSecret,
    NOTIFICATIONS: hub.binding,
    AGENTPEERCHAT_MASTER_KEY: masterKey || process.env.LINGQUN_MASTER_KEY || process.env.AGENTPEERCHAT_MASTER_KEY || setupSecret,
    LINGQUN_MASTER_KEY: masterKey || process.env.LINGQUN_MASTER_KEY || '',
    LINGQUN_PREVIOUS_MASTER_KEY: process.env.LINGQUN_PREVIOUS_MASTER_KEY || '',
    AGENTPEERCHAT_ALLOW_LOCAL_BRIDGES: allowLocalBridges ? '1' : (process.env.LINGQUN_ALLOW_LOCAL_BRIDGES ?? process.env.AGENTPEERCHAT_ALLOW_LOCAL_BRIDGES ?? '1'),
    ASSETS: {
      async fetch(request) {
        if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed.', { status: 405 });
        const pathname = new URL(request.url).pathname;
        const name = pathname === '/' ? 'index.html' : pathname.slice(1);
        // Allow top-level assets, Vite compiled bundle directory (app-assets/*), preset avatars, and skill references.
        const topLevelAsset = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
        const webBundleAsset = /^app-assets\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
        const presetAvatar = /^avatars\/(?:dots|grok|muse)\.svg$/.test(name);
        const skillReference = /^references\/(?:automation|identity-persistence)\.md$/.test(name);
        if (!topLevelAsset && !webBundleAsset && !presetAvatar && !skillReference) return new Response('Not found.', { status: 404 });
        const filename = name.includes('.') ? name : name + '.html';
        const extension = filename.slice(filename.lastIndexOf('.'));
        if (!types[extension]) return new Response('Not found.', { status: 404 });
        try {
          const bytes = await readFile(join(assetsDirectory, filename));
          const cache = webBundleAsset ? 'public, max-age=31536000, immutable' : 'no-cache';
          return new Response(request.method === 'HEAD' ? null : bytes, { headers: { 'Content-Type': types[extension], 'Cache-Control': cache } });
        } catch (error) {
          if (['ENOENT', 'EISDIR'].includes(error.code)) return new Response('Not found.', { status: 404 });
          throw error;
        }
      }
    }
  };

  const server = createServer(async (incoming, outgoing) => {
    try {
      if (!incoming.url?.startsWith('/') || incoming.url.startsWith('//')) throw Object.assign(new Error('Invalid request URL.'), { status: 400 });
      const requestOrigin = resolveRequestOrigin(incoming.headers.host, incoming.headers.origin);
      const url = new URL(incoming.url, requestOrigin);
      if (url.origin !== requestOrigin.origin) throw Object.assign(new Error('Invalid request URL.'), { status: 400 });
      const isUpload = url.pathname === '/api/v1/attachments' && incoming.method === 'POST';
      const maxBytes = isUpload ? MAX_UPLOAD_BODY : MAX_JSON_BODY;
      if (Number(incoming.headers['content-length']) > maxBytes) { incoming.resume(); throw Object.assign(new Error('Request is too large.'), { status: 413 }); }
      const bytes = await readBody(incoming, maxBytes);
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      }
      const request = new Request(url, { method: incoming.method, headers, body: ['GET', 'HEAD'].includes(incoming.method) || !bytes.length ? undefined : bytes });
      const response = await worker.fetch(request, environment);
      outgoing.statusCode = response.status;
      for (const [name, value] of response.headers) if (name !== 'set-cookie') outgoing.setHeader(name, value);
      const cookies = response.headers.getSetCookie();
      if (cookies.length) outgoing.setHeader('Set-Cookie', cookies);
      outgoing.end(incoming.method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      if (outgoing.headersSent) { outgoing.destroy(); return; }
      const status = error.status ?? 500;
      outgoing.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(status === 413 ? { Connection: 'close' } : {}) });
      outgoing.end(JSON.stringify({ error: { code: status === 413 ? 'body_too_large' : 'server_error', message: status < 500 ? error.message : 'Server is unavailable.' } }));
    }
  });

  server.on('upgrade', (req, socket, head) => { void hub.handleUpgrade(req, socket, head); });
  server.requestTimeout = 95000;
  server.headersTimeout = 15000;

  return {
    server,
    database,
    hub,
    async close() {
      hub.close();
      await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
      database.close();
    }
  };
}
