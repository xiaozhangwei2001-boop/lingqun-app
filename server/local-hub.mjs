// In-memory WebSocket Notification Hub for Node.js + SQLite self-hosting.
// Implements the exact same NOTIFICATIONS DurableObjectNamespace contract as
// Cloudflare MailboxHub so China/local/VPS deployments get full realtime & streaming!
import { WebSocketServer } from 'ws';
import { createHash } from 'node:crypto';

const sha256 = value => createHash('sha256').update(value).digest('hex');

export function createLocalMailboxHub({ database, origin, resolveRequestOrigin, onPulse }) {
  const wss = new WebSocketServer({ noServer: true });
  /** @type {Map<string, Set<{ ws: import('ws').WebSocket, principal: string, token: string, browser: boolean, connected: number, heartbeat: number | null }>>} */
  const channels = new Map();
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const pulseTimers = new Map();
  /** @type {string[]} */
  const closedMcpSessions = [];
  /** @type {{ public_url: string | null }} */
  const instanceConfig = { public_url: null };

  function getChannel(name) {
    let set = channels.get(name);
    if (!set) { set = new Set(); channels.set(name, set); }
    return set;
  }

  async function isValidBrowserKey(principal, tokenId) {
    const now = new Date().toISOString();
    return !!await database.prepare(`SELECT 1 FROM tokens t JOIN principals p ON p.id=t.principal_id
      WHERE t.id=? AND p.id=? AND p.kind IN ('owner','human') AND p.active=1 AND t.kind='session' AND t.revoked_at IS NULL
      AND (t.expires_at IS NULL OR t.expires_at>?)`).bind(tokenId, principal, now).first();
  }

  async function isValidAgentKey(principal, tokenId) {
    const now = new Date().toISOString();
    return !!await database.prepare(`SELECT 1 FROM tokens t JOIN principals p ON p.id=t.principal_id
      WHERE t.id=? AND p.id=? AND p.kind='agent' AND p.active=1 AND t.kind='access' AND t.revoked_at IS NULL
      AND (t.expires_at IS NULL OR t.expires_at>?)`).bind(tokenId, principal, now).first();
  }

  function snapshot(set) {
    const now = Date.now();
    const open = [...set].filter(c => c.ws.readyState === 1);
    const heartbeats = open.map(c => c.heartbeat).filter(v => v !== null);
    const latest = heartbeats.length ? Math.max(...heartbeats) : null;
    const state = !open.length
      ? 'disconnected'
      : latest !== null && now - latest < 120000
        ? 'connected'
        : open.some(c => c.heartbeat === null && now - c.connected < 120000)
          ? 'connecting'
          : 'stale';
    return { state, connections: open.length, last_heartbeat_at: latest === null ? null : new Date(latest).toISOString() };
  }

  async function sendToChannel(name, payload, skipAuth = false) {
    const set = channels.get(name);
    if (!set || !set.size) return;
    for (const entry of [...set]) {
      if (entry.ws.readyState !== 1) { set.delete(entry); continue; }
      try {
        if (!skipAuth) {
          const valid = entry.browser
            ? await isValidBrowserKey(entry.principal, entry.token)
            : await isValidAgentKey(entry.principal, entry.token);
          if (!valid) { entry.ws.close(4401, 'Connection revoked'); set.delete(entry); continue; }
        }
        entry.ws.send(payload);
      } catch {
        try { entry.ws.close(1011, 'Reconnect'); } catch { /* ignore */ }
        set.delete(entry);
      }
    }
  }

  function acceptSocket(req, socket, head, { channelName, principal, token, browser }) {
    const set = getChannel(channelName);
    if (set.size >= 16) { socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      const entry = { ws, principal, token, browser, connected: Date.now(), heartbeat: Date.now() };
      set.add(entry);
      ws.send(JSON.stringify({ type: 'ready' }));
      ws.on('message', data => {
        const text = String(data);
        if (text === 'ping') { entry.heartbeat = Date.now(); ws.send('pong'); return; }
        ws.close(1008, 'Notification stream is receive-only');
      });
      const cleanup = () => set.delete(entry);
      ws.on('close', cleanup);
      ws.on('error', cleanup);
    });
  }

  async function handleUpgrade(req, socket, head) {
    try {
      const url = new URL(req.url || '/', origin);
      const protocols = String(req.headers['sec-websocket-protocol'] || '').split(',').map(s => s.trim()).filter(Boolean);
      if (!protocols.includes('apc-v1')) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'); socket.destroy(); return;
      }

      if (url.pathname === '/api/v1/browser/events') {
        const reqOrigin = req.headers.origin;
        const expectedOrigin = typeof resolveRequestOrigin === 'function' ? resolveRequestOrigin(req.headers.host, reqOrigin) : origin;
        if (reqOrigin && reqOrigin !== expectedOrigin.origin) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
        }
        const cookie = String(req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('ag_session='))?.slice(11);
        if (!cookie) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
        const now = new Date().toISOString();
        const row = await database.prepare(`SELECT p.id AS principal_id, t.id AS token_id FROM tokens t JOIN principals p ON p.id=t.principal_id
          WHERE t.hash=? AND t.kind='session' AND t.revoked_at IS NULL AND p.active=1 AND p.kind IN ('owner','human')
          AND (t.expires_at IS NULL OR t.expires_at>?)`).bind(sha256(cookie), now).first();
        if (!row) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
        acceptSocket(req, socket, head, { channelName: 'browser:' + row.principal_id, principal: row.principal_id, token: row.token_id, browser: true });
        return;
      }

      if (url.pathname === '/api/v1/events') {
        const ticket = protocols.find(s => s.startsWith('ticket.'))?.slice(7);
        if (!ticket || ticket.length > 256) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
        const claimed = await database.prepare('DELETE FROM realtime_tickets WHERE hash = ? AND expires_at > ? RETURNING principal_id, token_id')
          .bind(sha256(ticket), new Date().toISOString()).first();
        if (!claimed || !await isValidAgentKey(claimed.principal_id, claimed.token_id)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return;
        }
        acceptSocket(req, socket, head, { channelName: claimed.principal_id, principal: claimed.principal_id, token: claimed.token_id, browser: false });
        return;
      }

      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    } catch {
      socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
      socket.destroy();
    }
  }

  // DurableObjectNamespace-compatible binding passed as env.NOTIFICATIONS!
  const binding = {
    getByName(name) {
      return {
        async fetch(requestOrUrl, init) {
          const req = requestOrUrl instanceof Request ? requestOrUrl : new Request(requestOrUrl, init);
          const pathname = new URL(req.url).pathname;
          if (pathname === '/status' && req.method === 'GET') {
            return Response.json(snapshot(channels.get(name) || new Set()));
          }
          if (pathname === '/notify' && req.method === 'POST') {
            await sendToChannel(name, JSON.stringify({ type: 'mailbox_changed' }), false);
            return new Response(null, { status: 204 });
          }
          if (pathname === '/broadcast' && req.method === 'POST') {
            const payload = await req.text();
            await sendToChannel(name, payload || JSON.stringify({ type: 'mailbox_changed' }), true);
            return new Response(null, { status: 204 });
          }
          if (pathname === '/pulse/schedule') {
            const prev = pulseTimers.get(name);
            if (prev) { clearTimeout(prev); pulseTimers.delete(name); }
            if (req.method === 'DELETE') return new Response(null, { status: 204 });
            if (req.method === 'POST') {
              const cfg = await req.json();
              if (cfg?.thread_id && Number.isFinite(cfg?.next_at_ms) && typeof onPulse === 'function') {
                const delay = Math.max(5000, Math.min(24 * 60 * 60_000, cfg.next_at_ms - Date.now()));
                const timer = setTimeout(() => {
                  pulseTimers.delete(name);
                  void onPulse(cfg.thread_id);
                }, delay);
                if (typeof timer.unref === 'function') timer.unref();
                pulseTimers.set(name, timer);
              }
              return new Response(null, { status: 204 });
            }
          }
          if (pathname === '/mcp/session-close' && req.method === 'POST') {
            const payload = await req.json().catch(() => ({}));
            const sid = typeof payload?.session_id === 'string' ? payload.session_id.trim() : '';
            if (sid) {
              const filtered = closedMcpSessions.filter(x => x !== sid);
              filtered.push(sid);
              closedMcpSessions.splice(0, closedMcpSessions.length, ...filtered.slice(-100));
            }
            return new Response(null, { status: 204 });
          }
          if (pathname === '/mcp/session-check' && req.method === 'POST') {
            const payload = await req.json().catch(() => ({}));
            const sid = typeof payload?.session_id === 'string' ? payload.session_id.trim() : '';
            return Response.json({ closed: Boolean(sid && closedMcpSessions.includes(sid)) });
          }
          if (pathname === '/instance/config') {
            if (req.method === 'GET') return Response.json({ public_url: instanceConfig.public_url });
            if (req.method === 'PUT') {
              const payload = await req.json().catch(() => ({}));
              instanceConfig.public_url = typeof payload?.public_url === 'string' && payload.public_url.trim()
                ? payload.public_url.trim().replace(/\/+$/, '')
                : null;
              return Response.json({ public_url: instanceConfig.public_url });
            }
          }
          if (pathname.startsWith('/wake')) {
            return Response.json({ supported: false, configured: false, source: null, wake_webhook: null, verification: null });
          }
          return new Response(null, { status: 404 });
        }
      };
    }
  };

  function close() {
    for (const timer of pulseTimers.values()) clearTimeout(timer);
    pulseTimers.clear();
    for (const set of channels.values()) {
      for (const entry of set) {
        try { entry.ws.close(1001, 'Server shutting down'); } catch { /* ignore */ }
      }
      set.clear();
    }
    channels.clear();
    wss.close();
  }

  return { binding, handleUpgrade, close };
}
