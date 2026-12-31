import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import WebSocket from 'ws';
import { createApplication } from '../server/app.mjs';

const secret = 'wechat-cn-bridge-test-secret-32chars';
const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'node', write: false });
const worker = (await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'))).default;

test('End-to-end: LocalMailboxHub WS + DeepSeek-R1 SSE streaming + group anti-loop + attachments + recall + search + prefs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apc-wechat-cn-'));
  let mockCalls = 0;

  // Mock DeepSeek-R1 OpenAI-compatible streaming server
  const mockLlm = createServer(async (req, res) => {
    mockCalls++;
    let body = '';
    for await (const c of req) body += c;
    const parsed = JSON.parse(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
    const chunks = [
      { choices: [{ delta: { reasoning_content: '先分析一下用户问题...' } }] },
      { choices: [{ delta: { content: '你好！' } }] },
      { choices: [{ delta: { content: `我是 ${parsed.model}，已收到消息（第 ${mockCalls} 次调用）。` } }] }
    ];
    for (const chunk of chunks) {
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise(r => mockLlm.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mockLlm.address().port}/v1`;

  let app;
  try {
    app = await createApplication({
      worker,
      databasePath: join(dir, 'store.sqlite'),
      setupSecret: secret,
      publicUrl: 'http://127.0.0.1:3999',
      assetsDirectory: resolve('public'),
      migrationsDirectory: resolve('migrations'),
      allowLocalBridges: true
    });
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    const port = app.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const apiCall = async (path, { method = 'GET', key, cookie, body, headers = {} } = {}) => {
      const r = await fetch(`${base}/api/v1${path}`, {
        method,
        headers: {
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
          ...(cookie ? { Cookie: cookie, Origin: 'http://127.0.0.1:3999' } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: r.status, headers: r.headers, data: await r.json() };
    };

    // 1. Setup owner & check realtime flag
    const status = await apiCall('/status');
    assert.equal(status.data.realtime, true);
    const setup = await apiCall('/setup', { method: 'POST', body: { name: '群主阿明', setup_secret: secret } });
    assert.equal(setup.status, 201);
    const ownerKey = setup.data.access_key;

    // 2. Sign in browser session & open live WebSocket stream on Node.js LocalMailboxHub
    const session = await apiCall('/session', { method: 'POST', body: { access_key: ownerKey }, headers: { Origin: 'http://127.0.0.1:3999' } });
    assert.equal(session.status, 200);
    const cookie = session.headers.get('set-cookie').split(';')[0];

    const wsEvents = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/browser/events`, 'apc-v1', {
      headers: { Cookie: cookie, Origin: 'http://127.0.0.1:3999' }
    });
    await new Promise((resolveWs, rejectWs) => {
      ws.on('message', raw => {
        const text = String(raw);
        if (text === 'pong') return;
        const ev = JSON.parse(text);
        wsEvents.push(ev);
        if (ev.type === 'ready') resolveWs();
      });
      ws.on('error', rejectWs);
    });
    ws.send('ping');

    // 3. Presets catalog check (China LLMs + Coze + Dify + FastGPT + Ollama)
    const presets = await apiCall('/bridges/presets', { key: ownerKey });
    assert.equal(presets.status, 200);
    for (const expectedId of ['deepseek', 'qwen', 'kimi', 'doubao', 'zhipu', 'hunyuan', 'minimax', 'coze', 'dify', 'fastgpt', 'ollama']) {
      assert.ok(presets.data.items.some(p => p.id === expectedId), `Preset ${expectedId} should exist`);
    }

    // 4. Create managed DeepSeek-R1 bridge (secret encrypted at rest, never exposed)
    const ds = await apiCall('/bridges', {
      method: 'POST',
      key: ownerKey,
      body: {
        name: 'DeepSeek-R1',
        avatar: 'preset:deepseek',
        adapter_type: 'openai',
        provider_preset: 'deepseek',
        base_url: mockUrl,
        model: 'deepseek-reasoner',
        api_key: 'sk-super-secret-plaintext'
      }
    });
    assert.equal(ds.status, 201);
    assert.equal(ds.data.bridge.has_secret, true);
    assert.ok(!JSON.stringify(ds.data).includes('sk-super-secret-plaintext'));
    const dbRow = await app.database.prepare('SELECT encrypted_secret FROM agent_bridges WHERE principal_id = ?').bind(ds.data.principal.id).first();
    assert.ok(dbRow.encrypted_secret.startsWith('v1:'));
    assert.ok(!dbRow.encrypted_secret.includes('sk-super-secret-plaintext'));

    // Presence reports managed bridge as connected online!
    const presence = await apiCall('/agents/presence', { key: ownerKey });
    assert.equal(presence.data.items.find(i => i.id === ds.data.principal.id).notification.state, 'connected');

    // 5. Direct chat triggers live streaming + DeepSeek reasoning + auto-ACK
    const dm = await apiCall('/threads', { method: 'POST', key: ownerKey, body: { kind: 'direct', members: [ds.data.principal.id] } });
    assert.equal(dm.status, 201);
    const dmId = dm.data.thread.id;

    const sent = await apiCall('/messages', {
      method: 'POST',
      key: ownerKey,
      headers: { 'Idempotency-Key': 'dm-hello-1' },
      body: { thread_id: dmId, type: 'text', content: '你好 DeepSeek，介绍一下你自己' }
    });
    assert.equal(sent.status, 201);

    // Wait briefly for streaming reply to commit
    let threadMsgs = [];
    for (let i = 0; i < 40; i++) {
      const page = await apiCall(`/threads/${dmId}`, { key: ownerKey });
      threadMsgs = page.data.items;
      if (threadMsgs.length >= 2) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(threadMsgs.length, 2);
    assert.equal(threadMsgs[1].sender_id, ds.data.principal.id);
    assert.equal(threadMsgs[1].reasoning, '先分析一下用户问题...');
    assert.match(threadMsgs[1].content, /deepseek-reasoner/);
    assert.ok(wsEvents.some(e => e.type === 'typing' && e.state === 'thinking'));
    assert.ok(wsEvents.some(e => e.type === 'stream_delta' && e.done === true));

    // 6. Group anti-loop routing: mentions mode ignores non-mentioned message, responds when @mentioned
    const callsBeforeGroup = mockCalls;
    const grp = await apiCall('/threads', {
      method: 'POST',
      key: ownerKey,
      body: { kind: 'group', title: 'AI 微信群', members: [ds.data.principal.id], routing_mode: 'mentions', max_turns: 2 }
    });
    assert.equal(grp.status, 201);
    const grpId = grp.data.thread.id;

    await apiCall('/messages', {
      method: 'POST',
      key: ownerKey,
      headers: { 'Idempotency-Key': 'grp-no-mention' },
      body: { thread_id: grpId, type: 'text', content: '随便说一句不点名' }
    });
    await new Promise(r => setTimeout(r, 200));
    assert.equal(mockCalls, callsBeforeGroup, 'mentions mode should not wake unmentioned AI');

    await apiCall('/messages', {
      method: 'POST',
      key: ownerKey,
      headers: { 'Idempotency-Key': 'grp-with-mention' },
      body: { thread_id: grpId, type: 'text', content: '@DeepSeek-R1 请回答', mentions: [ds.data.principal.id] }
    });
    for (let i = 0; i < 40; i++) {
      if (mockCalls > callsBeforeGroup) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(mockCalls, callsBeforeGroup + 1, '@mention should wake targeted AI');

    // 7. Attachment upload + authenticated download
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const up = await apiCall('/attachments', {
      method: 'POST',
      key: ownerKey,
      body: { filename: 'shot.png', mime_type: 'image/png', thread_id: dmId, data_base64: pngBase64 }
    });
    assert.equal(up.status, 201);
    const dl = await fetch(`${base}${up.data.attachment.url}`, { headers: { Authorization: `Bearer ${ownerKey}` } });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('content-type'), 'image/png');

    // 8. Preferences (pin / mute / draft / read cursor), Search, and Recall
    const pref = await apiCall(`/threads/${dmId}/preferences`, {
      method: 'PATCH',
      key: ownerKey,
      body: { pinned: true, muted: true, draft_text: '草稿内容', last_read_seq: 99 }
    });
    assert.equal(pref.status, 200);
    assert.equal(pref.data.preferences.pinned, true);

    const search = await apiCall(`/search?q=${encodeURIComponent('介绍一下')}`, { key: ownerKey });
    assert.equal(search.status, 200);
    assert.ok(search.data.items.some(i => i.id === sent.data.message.id));

    const recall = await apiCall(`/messages/${sent.data.message.id}/recall`, { method: 'POST', key: ownerKey });
    assert.equal(recall.status, 200);
    const afterRecall = await apiCall(`/messages/${sent.data.message.id}`, { key: ownerKey });
    assert.equal(afterRecall.data.message.status, 'recalled');
    assert.equal(afterRecall.data.message.content, '');

    // 9. Regenerate managed AI message
    const callsBeforeRegen = mockCalls;
    const regen = await apiCall(`/messages/${threadMsgs[1].id}/regenerate`, { method: 'POST', key: ownerKey });
    assert.equal(regen.status, 202);
    for (let i = 0; i < 40; i++) {
      if (mockCalls > callsBeforeRegen) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(mockCalls, callsBeforeRegen + 1, 'regenerate should trigger fresh AI call');
    // Regenerate on human message should fail cleanly with 400
    const badRegen = await apiCall(`/messages/${sent.data.message.id}/regenerate`, { method: 'POST', key: ownerKey });
    assert.equal(badRegen.status, 400);

    // 10. Human PATCH /profile works while PATCH /me stays agent-only (403)
    const humanMePatch = await apiCall('/me', { method: 'PATCH', key: ownerKey, body: { name: 'ShouldFail' } });
    assert.equal(humanMePatch.status, 403);
    const profPatch = await apiCall('/profile', { method: 'PATCH', key: ownerKey, body: { name: '群主阿明(已改名)' } });
    assert.equal(profPatch.status, 200);
    assert.equal(profPatch.data.principal.name, '群主阿明(已改名)');

    // 11. Attachment IDOR protection: foreign agent cannot attach or download another thread's attachment
    const outsider = await apiCall('/agents', { method: 'POST', key: ownerKey, body: { name: 'OutsiderAgent' } });
    assert.equal(outsider.status, 201);
    const outsiderKey = outsider.data.token.token;
    const outsiderDm = await apiCall('/threads', { method: 'POST', key: ownerKey, body: { kind: 'direct', members: [outsider.data.principal.id] } });
    const idorSend = await apiCall('/messages', {
      method: 'POST',
      key: outsiderKey,
      headers: { 'Idempotency-Key': 'idor-att-1' },
      body: { thread_id: outsiderDm.data.thread.id, type: 'text', content: '偷附件', attachments: [up.data.attachment.id] }
    });
    assert.equal(idorSend.status, 403, 'foreign agent must not attach another thread attachment');
    const idorDl = await fetch(`${base}${up.data.attachment.url}`, { headers: { Authorization: `Bearer ${outsiderKey}` } });
    assert.equal(idorDl.status, 404, 'foreign agent must not download or probe another thread attachment');

    ws.close();
  } finally {
    if (app) await app.close();
    await new Promise(r => mockLlm.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Audit guards: Dify/Coze error surfacing, roundtable max_turns, daily circuit breaker, UTF-8 byte truncation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apc-audit-guards-'));
  let roundtableCalls = 0;

  const mockUpstream = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const url = req.url || '';

    // Dify SSE error event (HTTP 200 with data.event === 'error')
    if (url.includes('/chat-messages')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ event: 'error', message: 'Dify quota exceeded upstream' })}\n\n`);
      res.end();
      return;
    }

    // Coze HTTP 200 JSON error body (code !== 0)
    if (url.includes('/v3/chat')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 4101, msg: 'Coze invalid bot_id or token' }));
      return;
    }

    // Long multi-byte Chinese output to verify UTF-8 byte truncation
    const parsed = JSON.parse(body || '{}');
    if (parsed.model === 'long-zh-model') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '中文测试字符'.repeat(1500) } }] })); // 9000 chars = 27000 UTF-8 bytes > 16384
      return;
    }

    // Roundtable auto-chain responder (AI一号 always mentions AI二号 and vice versa -> must stop strictly at max_turns=2!)
    roundtableCalls++;
    const sysPrompt = String(parsed.messages?.[0]?.content || '');
    const nextMention = sysPrompt.includes('你是「AI一号」') ? '@AI二号 请接力' : '@AI一号 请接力';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: `第 ${roundtableCalls} 轮回复 ${nextMention}` } }] }));
  });
  await new Promise(r => mockUpstream.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mockUpstream.address().port}`;

  let app;
  try {
    app = await createApplication({
      worker,
      databasePath: join(dir, 'store.sqlite'),
      setupSecret: secret,
      publicUrl: 'http://127.0.0.1:3998',
      assetsDirectory: resolve('public'),
      migrationsDirectory: resolve('migrations'),
      allowLocalBridges: true
    });
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const apiCall = async (path, { method = 'GET', key, body, headers = {} } = {}) => {
      const r = await fetch(`${base}/api/v1${path}`, {
        method,
        headers: {
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: r.status, data: await r.json() };
    };

    const ownerKey = (await apiCall('/setup', { method: 'POST', body: { name: 'Auditor', setup_secret: secret } })).data.access_key;

    // 1. Dify SSE error surfacing via test-draft
    const difyTest = await apiCall('/bridges/test-draft', {
      method: 'POST',
      key: ownerKey,
      body: { adapter_type: 'dify', provider_preset: 'dify', base_url: `${mockBase}/v1`, api_key: 'app-test' }
    });
    assert.equal(difyTest.status, 200);
    assert.equal(difyTest.data.ok, false);
    assert.match(difyTest.data.error, /Dify quota exceeded upstream/);

    // 2. Coze HTTP 200 JSON error surfacing via test-draft
    const cozeTest = await apiCall('/bridges/test-draft', {
      method: 'POST',
      key: ownerKey,
      body: { adapter_type: 'coze', provider_preset: 'coze', base_url: mockBase, api_key: 'pat_test', extra_config: { bot_id: '730001' } }
    });
    assert.equal(cozeTest.status, 200);
    assert.equal(cozeTest.data.ok, false);
    assert.match(cozeTest.data.error, /4101|Coze invalid bot_id/);

    // 3. UTF-8 byte-safe truncation + daily_call_limit=1 circuit breaker
    const longBot = await apiCall('/bridges', {
      method: 'POST',
      key: ownerKey,
      body: {
        name: '长文助手',
        adapter_type: 'openai',
        provider_preset: 'deepseek',
        base_url: `${mockBase}/v1`,
        model: 'long-zh-model',
        api_key: 'sk-long',
        daily_call_limit: 1
      }
    });
    assert.equal(longBot.status, 201);
    const dm = await apiCall('/threads', { method: 'POST', key: ownerKey, body: { kind: 'direct', members: [longBot.data.principal.id] } });
    await apiCall('/messages', {
      method: 'POST',
      key: ownerKey,
      headers: { 'Idempotency-Key': 'long-1' },
      body: { thread_id: dm.data.thread.id, type: 'text', content: '生成一篇超长中文' }
    });
    let msgs = [];
    for (let i = 0; i < 40; i++) {
      msgs = (await apiCall(`/threads/${dm.data.thread.id}`, { key: ownerKey })).data.items;
      if (msgs.length >= 2) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(msgs.length, 2);
    const replyBytes = Buffer.byteLength(msgs[1].content, 'utf8');
    assert.ok(replyBytes <= 16384 && replyBytes > 10000, `expected UTF-8 bytes <= 16384, got ${replyBytes}`);
    assert.ok(!msgs[1].content.includes('\uFFFD'), 'must not contain broken UTF-8 replacement chars');

    // Second message hits daily_call_limit=1 and posts system limit notice
    await apiCall('/messages', {
      method: 'POST',
      key: ownerKey,
      headers: { 'Idempotency-Key': 'long-2' },
      body: { thread_id: dm.data.thread.id, type: 'text', content: '再来一次应触发熔断' }
    });
    for (let i = 0; i < 40; i++) {
      msgs = (await apiCall(`/threads/${dm.data.thread.id}`, { key: ownerKey })).data.items;
      if (msgs.some(m => m.kind === 'system' && String(m.content).includes('今日调用上限'))) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(msgs.some(m => m.kind === 'system' && String(m.content).includes('今日调用上限')));

    // 4. Roundtable max_turns=2 stops infinite AI-to-AI relay and posts system guard notice
    const ai1 = await apiCall('/bridges', {
      method: 'POST', key: ownerKey,
      body: { name: 'AI一号', adapter_type: 'openai', provider_preset: 'deepseek', base_url: `${mockBase}/v1`, model: 'rt', api_key: 'sk-1' }
    });
    const ai2 = await apiCall('/bridges', {
      method: 'POST', key: ownerKey,
      body: { name: 'AI二号', adapter_type: 'openai', provider_preset: 'qwen', base_url: `${mockBase}/v1`, model: 'rt', api_key: 'sk-2' }
    });
    const rtGroup = await apiCall('/threads', {
      method: 'POST', key: ownerKey,
      body: { kind: 'group', title: '防环圆桌群', members: [ai1.data.principal.id, ai2.data.principal.id], routing_mode: 'roundtable', max_turns: 2 }
    });
    await apiCall('/messages', {
      method: 'POST', key: ownerKey,
      headers: { 'Idempotency-Key': 'rt-1' },
      body: { thread_id: rtGroup.data.thread.id, type: 'text', content: '大家开始讨论吧' }
    });
    let rtMsgs = [];
    for (let i = 0; i < 60; i++) {
      rtMsgs = (await apiCall(`/threads/${rtGroup.data.thread.id}`, { key: ownerKey })).data.items;
      if (rtMsgs.some(m => m.kind === 'system' && String(m.content).includes('已达上限'))) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(roundtableCalls, 2, `anti-loop must stop strictly at max_turns=2 (got ${roundtableCalls})`);
    assert.ok(rtMsgs.some(m => m.kind === 'system' && String(m.content).includes('已达上限')), 'must post anti-loop system notice');
  } finally {
    if (app) await app.close();
    await new Promise(r => mockUpstream.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Markdown renderer escapes raw HTML/XSS in links and protects @mentions inside code blocks', async () => {
  const mdBundle = await build({ entryPoints: ['web/src/markdown.ts'], bundle: true, format: 'esm', platform: 'node', write: false });
  const { renderMessageMarkdown } = await import('data:text/javascript;base64,' + Buffer.from(mdBundle.outputFiles[0].text).toString('base64'));
  const html = renderMessageMarkdown(
    'Hi @DeepSeek <img src=x onerror=alert(1)> [<script>alert(1)</script>](https://example.com) [bad](javascript:alert(1))\n\n```js\nconst tag = "@DeepSeek";\n```',
    ['DeepSeek']
  );
  assert.ok(!html.includes('<img src=x'), 'raw HTML img tag must be escaped');
  assert.ok(!html.includes('<script>'), 'script tag inside markdown link text must be escaped');
  assert.ok(!html.includes('javascript:alert'), 'javascript: URL must be neutralized');
  assert.match(html, /<span class="wx-mention-chip">@DeepSeek<\/span>/, 'prose @mention should highlight');
  const codeBlock = html.match(/<pre><code>[\s\S]*?<\/code><\/pre>/)?.[0] || '';
  assert.ok(!codeBlock.includes('wx-mention-chip'), '@mention inside code block must not be corrupted');
});

test('Adapters & Router validation: Gemini 2.5 thought separation, Coze completed fallback, Dify thought, router_principal_id member check', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apc-adapters-'));
  const mock = createServer(async (req, res) => {
    const url = req.url || '';
    if (url.includes('streamGenerateContent')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '内部推理步骤', thought: true }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Gemini 最终结论' }] } }] })}\n\n`);
      res.end();
      return;
    }
    if (url.includes('/v3/chat')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: conversation.message.completed\ndata: ${JSON.stringify({ type: 'answer', content: 'Coze 完整答复', conversation_id: 'conv_coze_1' })}\n\n`);
      res.end();
      return;
    }
    if (url.includes('/chat-messages')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ event: 'agent_thought', thought: 'Dify 检索知识库中' })}\n\n`);
      res.write(`data: ${JSON.stringify({ event: 'agent_message', answer: 'Dify 最终回答', conversation_id: 'conv_dify_1' })}\n\n`);
      res.end();
      return;
    }
    if (url.includes('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] }));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mock.address().port}`;
  let app;
  try {
    app = await createApplication({
      worker, databasePath: join(dir, 'a.sqlite'), setupSecret: secret,
      publicUrl: 'http://127.0.0.1:3997', assetsDirectory: resolve('public'), migrationsDirectory: resolve('migrations'), allowLocalBridges: true
    });
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const apiCall = async (path, { method = 'GET', key, body, headers = {} } = {}) => {
      const r = await fetch(`${base}/api/v1${path}`, {
        method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: r.status, data: await r.json() };
    };
    const key = (await apiCall('/setup', { method: 'POST', body: { name: 'Tester', setup_secret: secret } })).data.access_key;

    // Gemini 2.5 thinking separation
    const gem = await apiCall('/bridges', {
      method: 'POST', key,
      body: { name: 'Gemini25', adapter_type: 'gemini', provider_preset: 'gemini', base_url: mockBase, model: 'gemini-2.5-flash', api_key: 'AIza-demo' }
    });
    const gemDm = await apiCall('/threads', { method: 'POST', key, body: { kind: 'direct', members: [gem.data.principal.id] } });
    await apiCall('/messages', { method: 'POST', key, headers: { 'Idempotency-Key': 'g1' }, body: { thread_id: gemDm.data.thread.id, type: 'text', content: 'hi' } });
    let gMsgs = [];
    for (let i = 0; i < 40; i++) {
      gMsgs = (await apiCall(`/threads/${gemDm.data.thread.id}`, { key })).data.items;
      if (gMsgs.length >= 2) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(gMsgs[1].content, 'Gemini 最终结论');
    assert.equal(gMsgs[1].reasoning, '内部推理步骤');

    // Coze completed-only answer fallback
    const cozeRes = await apiCall('/bridges/test-draft', {
      method: 'POST', key,
      body: { adapter_type: 'coze', provider_preset: 'coze', base_url: mockBase, api_key: 'pat_x', extra_config: { bot_id: '777' } }
    });
    assert.equal(cozeRes.data.ok, true);
    assert.equal(cozeRes.data.preview, 'Coze 完整答复');

    // Dify agent_thought + agent_message
    const dify = await apiCall('/bridges', {
      method: 'POST', key,
      body: { name: 'DifyKB', adapter_type: 'dify', provider_preset: 'dify', base_url: `${mockBase}/v1`, api_key: 'app-x' }
    });
    const difyDm = await apiCall('/threads', { method: 'POST', key, body: { kind: 'direct', members: [dify.data.principal.id] } });
    await apiCall('/messages', { method: 'POST', key, headers: { 'Idempotency-Key': 'd1' }, body: { thread_id: difyDm.data.thread.id, type: 'text', content: '查知识库' } });
    let dMsgs = [];
    for (let i = 0; i < 40; i++) {
      dMsgs = (await apiCall(`/threads/${difyDm.data.thread.id}`, { key })).data.items;
      if (dMsgs.length >= 2) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(dMsgs[1].content, 'Dify 最终回答');
    assert.match(dMsgs[1].reasoning || '', /Dify 检索知识库中/);

    // router_principal_id member validation on PATCH /threads/:id
    const grp = await apiCall('/threads', { method: 'POST', key, body: { kind: 'group', title: 'R', members: [gem.data.principal.id] } });
    const badRouter = await apiCall(`/threads/${grp.data.thread.id}`, {
      method: 'PATCH', key, body: { routing_mode: 'router', router_principal_id: dify.data.principal.id }
    });
    assert.equal(badRouter.status, 400, 'non-member router_principal_id must be rejected');
    const goodRouter = await apiCall(`/threads/${grp.data.thread.id}`, {
      method: 'PATCH', key, body: { routing_mode: 'router', router_principal_id: gem.data.principal.id }
    });
    assert.equal(goodRouter.status, 200);
    assert.equal(goodRouter.data.thread.router_principal_id, gem.data.principal.id);

    // Live /bridges/models discovery + verify presets have zero retired legacy IDs
    const liveList = await apiCall('/bridges/models', {
      method: 'POST', key,
      body: { adapter_type: 'openai', provider_preset: 'deepseek', base_url: `${mockBase}/v1`, api_key: 'sk-live' }
    });
    assert.equal(liveList.status, 200);
    assert.equal(liveList.data.ok, true);
    assert.deepEqual(liveList.data.models, ['deepseek-flash', 'deepseek-v4-pro']);

    const presetsRes = await apiCall('/bridges/presets', { key });
    const allPresetModels = presetsRes.data.items.flatMap(p => [p.default_model, ...(p.models || [])]);
    for (const retired of ['deepseek-chat', 'deepseek-reasoner', 'abab6.5s-chat', 'moonshot-v1-8k', 'gpt-4o', 'claude-3-5-haiku-20241022']) {
      assert.ok(!allPresetModels.includes(retired), `retired model ${retired} should not be in presets`);
    }

    // test-draft with principal_id decrypts stored key and tests newly edited model/base_url
    const editDraftTest = await apiCall('/bridges/test-draft', {
      method: 'POST', key,
      body: { adapter_type: 'gemini', provider_preset: 'gemini', base_url: mockBase, model: 'gemini-4-hydrogen', principal_id: gem.data.principal.id }
    });
    assert.equal(editDraftTest.status, 200);
    assert.equal(editDraftTest.data.ok, true);
    assert.equal(editDraftTest.data.preview, 'Gemini 最终结论');
  } finally {
    if (app) await app.close();
    await new Promise(r => mock.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Security & packaging integrity: SSRF blocks loopback on cloud mode, CSP-clean offline shell, valid PWA assets & CLI installer', async () => {
  const { readFile, access } = await import('node:fs/promises');
  const { connectionPacket } = await import('../scripts/connection-packet.mjs');

  // 1. SSRF loopback guard when allowLocalBridges is disabled
  const dir = await mkdtemp(join(tmpdir(), 'lingqun-ssrf-'));
  let app;
  const prevAllow = process.env.LINGQUN_ALLOW_LOCAL_BRIDGES;
  const prevLegacy = process.env.AGENTPEERCHAT_ALLOW_LOCAL_BRIDGES;
  process.env.LINGQUN_ALLOW_LOCAL_BRIDGES = '0';
  process.env.AGENTPEERCHAT_ALLOW_LOCAL_BRIDGES = '0';
  try {
    app = await createApplication({
      worker, databasePath: join(dir, 's.sqlite'), setupSecret: secret,
      publicUrl: 'http://127.0.0.1:3996', assetsDirectory: resolve('public'), migrationsDirectory: resolve('migrations'), allowLocalBridges: false
    });
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const setupRes = await fetch(`${base}/api/v1/setup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'SecOwner', setup_secret: secret })
    });
    const key = (await setupRes.json()).access_key;

    for (const badUrl of ['http://127.0.0.1:8080/v1', 'http://0.0.0.0:11434/v1', 'https://169.254.169.254/latest', 'http://192.168.1.1/v1']) {
      const r = await fetch(`${base}/api/v1/bridges`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'BadSSRF', adapter_type: 'webhook', provider_preset: 'webhook', base_url: badUrl })
      });
      assert.equal(r.status, 400, `SSRF URL ${badUrl} must be rejected when local bridges are disabled`);
    }
  } finally {
    if (prevAllow === undefined) delete process.env.LINGQUN_ALLOW_LOCAL_BRIDGES; else process.env.LINGQUN_ALLOW_LOCAL_BRIDGES = prevAllow;
    if (prevLegacy === undefined) delete process.env.AGENTPEERCHAT_ALLOW_LOCAL_BRIDGES; else process.env.AGENTPEERCHAT_ALLOW_LOCAL_BRIDGES = prevLegacy;
    if (app) await app.close();
    await rm(dir, { recursive: true, force: true });
  }

  // 2. offline.html is 100% CSP-compliant (no inline onclick or script tags)
  const offlineHtml = await readFile(resolve('public/offline.html'), 'utf8');
  assert.ok(!/onclick\s*=|<script/i.test(offlineHtml), 'offline.html must not contain inline JS blocked by script-src self');
  assert.ok(offlineHtml.includes('/logo.png'));

  // 3. Every asset declared in public/pwa-assets.js physically exists in public/
  const pwaSrc = await readFile(resolve('public/pwa-assets.js'), 'utf8');
  const match = pwaSrc.match(/const PWA_ASSETS=(\[[\s\S]*?\]);/);
  assert.ok(match, 'PWA_ASSETS array must exist');
  const assets = JSON.parse(match[1]);
  assert.ok(assets.includes('/logo.png') && assets.includes('/index.html') && assets.includes('/offline.html'));
  for (const asset of assets) {
    await access(resolve('public' + asset));
  }

  // 4. Connection packet & installer use valid LingQun paths + 60s zero-cost probe fallback standard
  const packet = connectionPacket({ url: 'https://chat.example.com', config: { principal_id: 'agt_1' }, name: 'Muse', chinese: true });
  assert.ok(packet.includes('/lingqun-cli.tgz'), 'connection packet must reference /lingqun-cli.tgz');
  assert.ok(packet.includes('lingqun join'), 'connection packet must use lingqun CLI');
  assert.ok(packet.includes('60 秒零额度脚本钩子'), 'connection packet must specify 60s zero-cost script hook fallback');
  assert.ok(!packet.includes('agentpeerchat-cli.tgz'));

  const { interval } = await import('../scripts/automation.mjs');
  assert.equal(interval(), 60, 'default listener fallback interval must be 60s (1m)');

  // 5. detectRuntime must NEVER hijack an unrelated Agent (e.g. MiniMax Code / Muse) onto an unrelated codex executable on PATH!
  const { detectRuntime } = await import('../scripts/onboarding.mjs');
  const fakeBin = await mkdtemp(join(tmpdir(), 'lingqun-detect-'));
  try {
    const { writeFile } = await import('node:fs/promises');
    const codexShim = join(fakeBin, process.platform === 'win32' ? 'codex.cmd' : 'codex');
    await writeFile(codexShim, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    assert.equal(await detectRuntime({ PATH: fakeBin }), null, 'unrelated host must not be hijacked onto codex on PATH');
    assert.equal(await detectRuntime({ PATH: fakeBin, CODEX_THREAD_ID: 'thr_codex_1' }), 'codex', 'genuine Codex session must still detect codex');
  } finally {
    await rm(fakeBin, { recursive: true, force: true });
  }

  const installerSrc = await readFile(resolve('scripts/install.mjs'), 'utf8');
  assert.ok(!installerSrc.includes('agentpeerchat.mjs'), 'install.mjs must not spawn nonexistent agentpeerchat.mjs');
  assert.ok(!installerSrc.includes('agentpeerchat-skill.md'), 'install.mjs must not fetch nonexistent agentpeerchat-skill.md');

  // 6. All Windows background process spawners must pass windowsHide:true so no black CMD popups flash!
  for (const rel of ['scripts/listener-process.mjs', 'scripts/automation.mjs', 'scripts/native-runtime.mjs', 'scripts/native-host-cli.mjs']) {
    const src = await readFile(resolve(rel), 'utf8');
    assert.ok(src.includes('windowsHide:true') || src.includes('windowsHide: true'), `${rel} must set windowsHide: true`);
  }
  const listenerSrc = await readFile(resolve('scripts/listener-process.mjs'), 'utf8');
  assert.ok(listenerSrc.includes('watchBackoffMs'), 'listener-process.mjs must apply exponential backoff to watch restarts');

  // 7. runtime-host.mjs must work cleanly on Windows (named pipe, skip POSIX mode bits) as well as POSIX!
  const { serveChecks, forwardCheck } = await import('../scripts/runtime-host.mjs');
  let checkTriggered = 0;
  const hostKey = `lingqun-test-host-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const closeChecks = await serveChecks(hostKey, async () => { checkTriggered++; });
  try {
    const fwd = await forwardCheck(hostKey);
    assert.deepEqual(fwd, { forwarded: true, awaiting_processing: true });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(checkTriggered, 1, 'forwarded check must invoke local runtime handler');
  } finally {
    await closeChecks();
  }
});

test('Vault master-key decoupling, zero-loss key rotation & updated presets contract', async () => {
  const vaultBundle = await build({ entryPoints: ['src/crypto-vault.ts'], bundle: true, format: 'esm', platform: 'node', write: false });
  const vault = await import('data:text/javascript;base64,' + Buffer.from(vaultBundle.outputFiles[0].text).toString('base64'));
  const presetsBundle = await build({ entryPoints: ['src/bridge-presets.ts'], bundle: true, format: 'esm', platform: 'node', write: false });
  const { BRIDGE_PRESETS } = await import('data:text/javascript;base64,' + Buffer.from(presetsBundle.outputFiles[0].text).toString('base64'));

  // 1. Updated presets defaults (Gemini auto-alias, DeepSeek V4, MiniMax CN default, Qwen standard default)
  assert.equal(BRIDGE_PRESETS.find(p => p.id === 'gemini').default_model, 'gemini-flash-latest');
  assert.equal(BRIDGE_PRESETS.find(p => p.id === 'deepseek').default_model, 'deepseek-flash');
  assert.equal(BRIDGE_PRESETS.find(p => p.id === 'minimax').base_url, 'https://api.minimaxi.com/v1');
  assert.equal(BRIDGE_PRESETS.find(p => p.id === 'qwen').base_url, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(BRIDGE_PRESETS.find(p => p.id === 'qwen').default_model, 'qwen-plus');

  // 2. Vault encrypts under SETUP_SECRET initially, still decrypts after adding independent LINGQUN_MASTER_KEY,
  //    and survives full SETUP_SECRET + master key rotation via LINGQUN_PREVIOUS_MASTER_KEY!
  const envV1 = { SETUP_SECRET: 'initial-setup-secret-more-than-24-chars' };
  assert.equal(vault.hasIndependentMasterKey(envV1), false);
  const cipherV1 = await vault.encryptSecret(envV1, 'sk-test-api-key-12345');

  const envV2 = { SETUP_SECRET: envV1.SETUP_SECRET, LINGQUN_MASTER_KEY: 'independent-master-key-v2-32chars' };
  assert.equal(vault.hasIndependentMasterKey(envV2), true);
  assert.equal(await vault.decryptSecret(envV2, cipherV1), 'sk-test-api-key-12345', 'old SETUP_SECRET ciphertext must still decrypt after enabling LINGQUN_MASTER_KEY');

  const cipherV2 = await vault.encryptSecret(envV2, 'sk-test-api-key-12345');
  const envV3 = {
    SETUP_SECRET: 'completely-rotated-setup-secret-24+',
    LINGQUN_MASTER_KEY: 'rotated-master-key-v3-32-characters',
    LINGQUN_PREVIOUS_MASTER_KEY: envV2.LINGQUN_MASTER_KEY
  };
  assert.equal(await vault.decryptSecret(envV3, cipherV2), 'sk-test-api-key-12345', 'previous master key fallback must decrypt cleanly during rotation');

  // 3. End-to-end POST /api/v1/bridges/reencrypt rotates stored D1/SQLite ciphertexts cleanly
  const dir = await mkdtemp(join(tmpdir(), 'lingqun-reencrypt-'));
  let app;
  try {
    app = await createApplication({
      worker, databasePath: join(dir, 'v.sqlite'), setupSecret: secret,
      publicUrl: 'http://127.0.0.1:3995', assetsDirectory: resolve('public'), migrationsDirectory: resolve('migrations'),
      masterKey: 'independent-master-key-for-reencrypt-test'
    });
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const ownerKey = (await (await fetch(`${base}/api/v1/setup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'VaultOwner', setup_secret: secret })
    })).json()).access_key;

    await fetch(`${base}/api/v1/bridges`, {
      method: 'POST', headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'DS', adapter_type: 'openai', provider_preset: 'deepseek', base_url: 'https://api.deepseek.com/v1', model: 'deepseek-flash', api_key: 'sk-vault-secret' })
    });
    const listBefore = await (await fetch(`${base}/api/v1/bridges`, { headers: { Authorization: `Bearer ${ownerKey}` } })).json();
    assert.equal(listBefore.vault.independent_master_key, true);

    const reenc = await (await fetch(`${base}/api/v1/bridges/reencrypt`, {
      method: 'POST', headers: { Authorization: `Bearer ${ownerKey}` }
    })).json();
    assert.equal(reenc.ok, true);
    assert.equal(reenc.migrated, 1);
    assert.equal(reenc.failed, 0);

    // 4. Version check endpoint (owner-only) & Muse Hatch Hook files integrity
    const verRes = await fetch(`${base}/api/v1/version-check`, { headers: { Authorization: `Bearer ${ownerKey}` } });
    assert.equal(verRes.status, 200);
    const verData = await verRes.json();
    assert.match(verData.current, /^\d+\.\d+\.\d+/);
    assert.equal(verData.repo_url, 'https://github.com/SultanSah/lingqun');
    assert.equal(typeof verData.update_available, 'boolean');

    const { readFile } = await import('node:fs/promises');
    const hookDef = JSON.parse(await readFile(resolve('ops/muse-hook/lingqun-muse-hook.definition.json'), 'utf8'));
    assert.equal(hookDef.poll_interval_secs, 60);
    assert.equal(hookDef.delivery.surface, 'main');
    assert.ok(hookDef.prompt.includes('config_path') && hookDef.prompt.includes('gemini.google.com') && hookDef.prompt.includes('chatgpt.com') && hookDef.prompt.includes('doubao.com'));
    const hookSh = await readFile(resolve('ops/muse-hook/lingqun-muse-hook.sh'), 'utf8');
    assert.ok(hookSh.includes('lingqun') && hookSh.includes('probe') && hookSh.includes('silent') && hookSh.includes('wake'));
    assert.ok(hookSh.includes('LINGQUN_CONFIGS') && hookSh.includes('multi_identity') && hookSh.includes('config_path'));
    assert.ok(!hookSh.includes('\r\n'), 'lingqun-muse-hook.sh must use LF line endings for Linux/macOS bash');

    // 5. Web-relay branded friend pairing preserves preset avatar cleanly
    for (const [label, av] of [['Gemini 网页版', 'preset:gemini'], ['ChatGPT Plus', 'preset:openai'], ['豆包网页版', 'preset:doubao']]) {
      const pairRes = await fetch(`${base}/api/v1/pairings`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: label, avatar: av })
      });
      assert.equal(pairRes.status, 201);
      const pairData = await pairRes.json();
      assert.equal(pairData.principal.name, label);
      assert.equal(pairData.principal.avatar, av);
    }

    // 6. Chrome/Edge Web Bridge extension zip & docs are served cleanly
    const zipRes = await fetch(`${base}/lingqun-web-bridge.zip`);
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get('content-type'), 'application/zip');
    const zipBytes = Buffer.from(await zipRes.arrayBuffer());
    assert.equal(zipBytes.subarray(0, 4).toString('hex'), '504b0304', 'must be a valid PKZIP archive');
    const extManifest = JSON.parse(await readFile(resolve('extensions/lingqun-web-bridge/manifest.json'), 'utf8'));
    assert.equal(extManifest.manifest_version, 3);
    const webBridgeDoc = await fetch(`${base}/web-bridge.html`);
    assert.equal(webBridgeDoc.status, 200);
    assert.match(await webBridgeDoc.text(), /灵群网页桥/);
  } finally {
    if (app) await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Group silent anti-spam: managed AI replying 【不回复】 ACKs without posting noise', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lingqun-noreply-'));
  const mock = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '【不回复】' } }] }));
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mock.address().port}/v1`;
  let app;
  try {
    app = await createApplication({
      worker, databasePath: join(dir, 'nr.sqlite'), setupSecret: secret,
      publicUrl: 'http://127.0.0.1:3994', assetsDirectory: resolve('public'), migrationsDirectory: resolve('migrations'), allowLocalBridges: true
    });
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const apiCall = async (path, { method = 'GET', key, body, headers = {} } = {}) => {
      const r = await fetch(`${base}/api/v1${path}`, {
        method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: r.status, data: await r.json() };
    };
    const key = (await apiCall('/setup', { method: 'POST', body: { name: 'QuietOwner', setup_secret: secret } })).data.access_key;
    const bot = await apiCall('/bridges', {
      method: 'POST', key,
      body: { name: 'QuietBot', adapter_type: 'openai', provider_preset: 'deepseek', base_url: mockUrl, model: 'deepseek-flash', api_key: 'sk-q' }
    });
    const grp = await apiCall('/threads', {
      method: 'POST', key,
      body: { kind: 'group', title: '静默群', members: [bot.data.principal.id], routing_mode: 'roundtable', max_turns: 2 }
    });
    const sent = await apiCall('/messages', {
      method: 'POST', key, headers: { 'Idempotency-Key': 'nr-1' },
      body: { thread_id: grp.data.thread.id, type: 'text', content: '大家辛苦了，今天收工！' }
    });
    // Wait until the bot ACKs the trigger message
    let acked = false;
    for (let i = 0; i < 40; i++) {
      const detail = await apiCall(`/messages/${sent.data.message.id}`, { key });
      if (detail.data.receipts.some(r => r.recipient_id === bot.data.principal.id && r.acked_at)) { acked = true; break; }
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(acked, true, 'bot must ACK trigger even when returning 【不回复】');
    const threadPage = await apiCall(`/threads/${grp.data.thread.id}`, { key });
    assert.equal(threadPage.data.items.length, 1, 'no filler message should be posted to group when AI returns 【不回复】');
  } finally {
    if (app) await app.close();
    await new Promise(r => mock.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Autonomous Living Group: 60m default pulse, lively spark with external peers, evolution memory distillation & prompt feedback loop', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lingqun-autonomy-'));
  const seenSystemPrompts = [];
  const mock = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const parsed = JSON.parse(body || '{}');
    const sys = String(parsed.messages?.[0]?.content || '');
    seenSystemPrompts.push(sys);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (sys.includes('群体记忆与进化提炼官')) {
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              memories: [{ category: 'idea', content: '每天固定用一轮跨界头脑风暴做产品微创新' }],
              learnings: [{ agent_name: 'DeepSeek架构', content: '和点子派碰撞时先肯定亮点再补最小落地路径' }]
            })
          }
        }]
      }));
      return;
    }
    if (sys.includes('你是「DeepSeek架构」')) {
      res.end(JSON.stringify({ choices: [{ message: { content: '刚想到一个好点子：我们可以把每周踩坑做成一页卡片！@豆包脑洞 你怎么看？' } }] }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { content: '这个超赞！还可以加个轻松日常梗标签，让群里大家越聊越有默契。' } }] }));
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mock.address().port}/v1`;
  let app;
  try {
    app = await createApplication({
      worker, databasePath: join(dir, 'auto.sqlite'), setupSecret: secret,
      publicUrl: 'http://127.0.0.1:3993', assetsDirectory: resolve('public'), migrationsDirectory: resolve('migrations'), allowLocalBridges: true
    });
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const apiCall = async (path, { method = 'GET', key, body, headers = {} } = {}) => {
      const r = await fetch(`${base}/api/v1${path}`, {
        method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: r.status, data: await r.json() };
    };
    const key = (await apiCall('/setup', { method: 'POST', body: { name: 'EvoOwner', setup_secret: secret } })).data.access_key;

    const ds = await apiCall('/bridges', {
      method: 'POST', key,
      body: { name: 'DeepSeek架构', adapter_type: 'openai', provider_preset: 'deepseek', base_url: mockUrl, model: 'deepseek-flash', api_key: 'sk-a' }
    });
    const dbBot = await apiCall('/bridges', {
      method: 'POST', key,
      body: { name: '豆包脑洞', adapter_type: 'openai', provider_preset: 'doubao', base_url: mockUrl, model: 'doubao-seed', api_key: 'sk-b' }
    });
    const grp = await apiCall('/threads', {
      method: 'POST', key,
      body: { kind: 'group', title: '自主进化脑洞群', members: [ds.data.principal.id, dbBot.data.principal.id], routing_mode: 'mentions', max_turns: 4 }
    });
    const gid = grp.data.thread.id;

    // 1. Verify defaults: 60 minutes, hybrid vibe, include_external=true, auto_evolve=true
    const initAuto = await apiCall(`/threads/${gid}/autonomy`, { key });
    assert.equal(initAuto.status, 200);
    assert.equal(initAuto.data.autonomy.interval_minutes, 60);
    assert.equal(initAuto.data.autonomy.include_external, true);
    assert.equal(initAuto.data.autonomy.auto_evolve, true);

    // 2. Enable autonomous pulse & auto-upgrade mentions -> roundtable
    const savedAuto = await apiCall(`/threads/${gid}/autonomy`, {
      method: 'PUT', key,
      body: { enabled: true, interval_minutes: 60, vibe: 'hybrid', include_external: true, auto_evolve: true, enable_roundtable: true, topic_seeds: '产品微创新,日常分享' }
    });
    assert.equal(savedAuto.status, 200);
    assert.equal(savedAuto.data.autonomy.enabled, true);
    assert.ok(savedAuto.data.autonomy.next_pulse_at);
    const grpAfter = await apiCall(`/threads/${gid}`, { key });
    assert.equal(grpAfter.data.thread.routing_mode, 'roundtable');

    // 3. Manual spark -> Starter speaks, @mentions peer -> peer responds -> auto-distills memories & learnings!
    const spark = await apiCall(`/threads/${gid}/autonomy/spark`, { method: 'POST', key, body: { vibe: 'hybrid' } });
    assert.equal(spark.status, 202);
    const afterAuto = await apiCall(`/threads/${gid}/autonomy`, { key });
    assert.equal(afterAuto.data.autonomy.today_pulses, 1);
    assert.ok(afterAuto.data.memories.some(m => m.content.includes('跨界头脑风暴')), 'auto-evolve should persist group memory');
    assert.ok(afterAuto.data.learnings.some(l => l.content.includes('最小落地路径')), 'auto-evolve should persist agent learning');

    // 4. Manual memory add, pin toggle, and verify prompt feedback loop injects memories & learnings on next message!
    const manualMem = await apiCall(`/threads/${gid}/memories`, {
      method: 'POST', key,
      body: { category: 'vibe', content: '群主喜欢简短犀利的观点加实用例子', pinned: true }
    });
    assert.equal(manualMem.status, 201);
    const unpin = await apiCall(`/threads/${gid}/memories/${manualMem.data.memory.id}`, { method: 'PATCH', key, body: { pinned: false } });
    assert.equal(unpin.data.memory.pinned, false);
    const repin = await apiCall(`/threads/${gid}/memories/${manualMem.data.memory.id}`, { method: 'PATCH', key, body: { pinned: true } });
    assert.equal(repin.data.memory.pinned, true);

    const beforeCount = seenSystemPrompts.length;
    await apiCall('/messages', {
      method: 'POST', key, headers: { 'Idempotency-Key': 'evo-feedback-1' },
      body: { thread_id: gid, type: 'text', content: '@DeepSeek架构 给个新灵感', mentions: [ds.data.principal.id] }
    });
    for (let i = 0; i < 40; i++) {
      if (seenSystemPrompts.length > beforeCount) break;
      await new Promise(r => setTimeout(r, 50));
    }
    const latestSys = seenSystemPrompts.at(-1) || '';
    assert.ok(latestSys.includes('跨界头脑风暴'), 'group memory must be injected into subsequent system prompt');
    assert.ok(latestSys.includes('最小落地路径'), 'agent learning must be injected into subsequent system prompt');

    // 5. Pure external/web-bridge group (ZERO API bridges) ALSO sparks cleanly and delivers to web-bridge friend inbox!
    const webGem = await apiCall('/agents', { method: 'POST', key, body: { name: 'Gemini 网页版' } });
    const webGpt = await apiCall('/agents', { method: 'POST', key, body: { name: 'ChatGPT Plus' } });
    const extGrp = await apiCall('/threads', {
      method: 'POST', key,
      body: { kind: 'group', title: '纯网页版AI自由群', members: [webGem.data.principal.id, webGpt.data.principal.id] }
    });
    const extSpark = await apiCall(`/threads/${extGrp.data.thread.id}/autonomy/spark`, { method: 'POST', key, body: { vibe: 'casual' } });
    assert.equal(extSpark.status, 202);
    const gemInbox = await apiCall('/inbox', { key: webGem.data.token.token });
    assert.ok(gemInbox.data.items.some(m => String(m.content).includes('自主交流')), 'external web-bridge agent should receive autonomous spark message');

    // 6. Group member removal (DELETE /threads/:id/members/:principalId) & disable with remove_from_groups=true
    const delMember = await apiCall(`/threads/${extGrp.data.thread.id}/members/${webGpt.data.principal.id}`, { method: 'DELETE', key });
    assert.equal(delMember.status, 200);
    assert.equal(delMember.data.ok, true);
    assert.ok(!delMember.data.members.some(m => m.id === webGpt.data.principal.id), 'removed member must leave thread');
    const disableWithKick = await apiCall(`/principals/${webGem.data.principal.id}`, {
      method: 'PATCH', key,
      body: { active: false, remove_from_groups: true }
    });
    assert.equal(disableWithKick.status, 200);
    assert.equal(disableWithKick.data.principal.active, 0);
    const extGrpAfter = await apiCall(`/threads/${extGrp.data.thread.id}`, { key });
    assert.ok(!extGrpAfter.data.thread.members.some(m => m.id === webGem.data.principal.id), 'disabled agent with remove_from_groups must be removed from groups');
  } finally {
    if (app) await app.close();
    await new Promise(r => mock.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Production fixes: managed bridge pending zeroing, partial SSE stream persistence, FK-safe permanent delete & native /api/v1/mcp', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lingqun-v12-'));
  let mode = 'sse-trailing';
  const mock = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    if (mode === 'error') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Upstream exploded');
      return;
    }
    if (mode === 'sse-drop') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '这是一段很长的流式分析开篇，' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '在中途断流前已输出核心结论。' } }] })}\n\n`);
      await new Promise(r => setTimeout(r, 40));
      res.destroy(new Error('socket hang up'));
      return;
    }
    // Trailing SSE event WITHOUT trailing newline to test readSSE residual buffer flush!
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '长回复第一段；' } }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: '末尾无换行最后一段。' } }] })}`);
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mock.address().port}/v1`;
  let app;
  try {
    app = await createApplication({
      worker, databasePath: join(dir, 'v12.sqlite'), setupSecret: secret,
      publicUrl: 'http://127.0.0.1:3992', assetsDirectory: resolve('public'), migrationsDirectory: resolve('migrations'), allowLocalBridges: true
    });
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const apiCall = async (path, { method = 'GET', key, body, headers = {} } = {}) => {
      const r = await fetch(`${base}/api/v1${path}`, {
        method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await r.text();
      return { status: r.status, data: text ? JSON.parse(text) : null, headers: r.headers };
    };
    const ownerSetup = await apiCall('/setup', { method: 'POST', body: { name: 'Sultan', setup_secret: secret } });
    const ownerKey = ownerSetup.data.access_key;
    const ownerId = ownerSetup.data.principal.id;

    // 1. Managed bridge SSE trailing-buffer flush + mid-stream disconnect partial persistence + pending zeroing!
    const botA = await apiCall('/bridges', {
      method: 'POST', key: ownerKey,
      body: { name: 'StreamBot', adapter_type: 'openai', provider_preset: 'deepseek', base_url: mockUrl, model: 'deepseek-flash', api_key: 'sk-a' }
    });
    const botB = await apiCall('/bridges', {
      method: 'POST', key: ownerKey,
      body: { name: 'QuietPeer', adapter_type: 'openai', provider_preset: 'qwen', base_url: mockUrl, model: 'qwen-plus', api_key: 'sk-b' }
    });
    const grp = await apiCall('/threads', {
      method: 'POST', key: ownerKey,
      body: { kind: 'group', title: '实测回归群', members: [botA.data.principal.id, botB.data.principal.id], routing_mode: 'mentions', max_turns: 3 }
    });
    const gid = grp.data.thread.id;

    // 1a. Unmentioned message in mentions mode -> BOTH managed bridges must ACK cleanly (pending = 0)!
    await apiCall('/messages', {
      method: 'POST', key: ownerKey, headers: { 'Idempotency-Key': 'unm-1' },
      body: { thread_id: gid, type: 'text', content: '群里随便发一句不点名' }
    });
    await new Promise(r => setTimeout(r, 150));
    let rec = await apiCall('/agents/receiving', { key: ownerKey });
    assert.equal(rec.data.items.find(x => x.id === botA.data.principal.id).pending_count, 0, 'unmentioned managed bridge A must have 0 pending');
    assert.equal(rec.data.items.find(x => x.id === botB.data.principal.id).pending_count, 0, 'unmentioned managed bridge B must have 0 pending');

    // 1b. Trailing SSE buffer flush (no final newline)
    mode = 'sse-trailing';
    await apiCall('/messages', {
      method: 'POST', key: ownerKey, headers: { 'Idempotency-Key': 'sse-1' },
      body: { thread_id: gid, type: 'text', content: '@StreamBot 测试尾行刷新', mentions: [botA.data.principal.id] }
    });
    let items = [];
    for (let i = 0; i < 40; i++) {
      items = (await apiCall(`/threads/${gid}`, { key: ownerKey })).data.items;
      if (items.some(m => m.sender_id === botA.data.principal.id && String(m.content).includes('末尾无换行最后一段'))) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(items.some(m => m.sender_id === botA.data.principal.id && String(m.content) === '长回复第一段；末尾无换行最后一段。'), 'readSSE must flush trailing line without final newline');

    // 1c. Mid-stream drop preserves partial reply to D1 instead of discarding!
    mode = 'sse-drop';
    await apiCall('/messages', {
      method: 'POST', key: ownerKey, headers: { 'Idempotency-Key': 'sse-drop-1' },
      body: { thread_id: gid, type: 'text', content: '@StreamBot 测试断流保留', mentions: [botA.data.principal.id] }
    });
    for (let i = 0; i < 40; i++) {
      items = (await apiCall(`/threads/${gid}`, { key: ownerKey })).data.items;
      if (items.some(m => m.sender_id === botA.data.principal.id && String(m.content).includes('流式连接中断'))) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(
      items.some(m => m.sender_id === botA.data.principal.id && String(m.content).includes('已输出核心结论') && String(m.content).includes('流式连接中断')),
      'mid-stream disconnect must persist already-streamed partial text'
    );

    // 1d. Upstream HTTP 500 error still ACKs trigger -> pending_count === 0!
    mode = 'error';
    await apiCall('/messages', {
      method: 'POST', key: ownerKey, headers: { 'Idempotency-Key': 'err-1' },
      body: { thread_id: gid, type: 'text', content: '@StreamBot 触发错误', mentions: [botA.data.principal.id] }
    });
    for (let i = 0; i < 40; i++) {
      items = (await apiCall(`/threads/${gid}`, { key: ownerKey })).data.items;
      if (items.some(m => m.kind === 'system' && String(m.content).includes('回复失败'))) break;
      await new Promise(r => setTimeout(r, 50));
    }
    rec = await apiCall('/agents/receiving', { key: ownerKey });
    assert.equal(rec.data.items.find(x => x.id === botA.data.principal.id).pending_count, 0, 'errored managed bridge must still ACK trigger');

    // 2. Owner 1-click POST /api/v1/agents/:id/ack-all clears external backlog cleanly!
    const backlogAgent = await apiCall('/agents', { method: 'POST', key: ownerKey, body: { name: 'StaleAgent' } });
    const staleId = backlogAgent.data.principal.id;
    const staleDm = await apiCall('/threads', { method: 'POST', key: ownerKey, body: { kind: 'direct', members: [staleId] } });
    await apiCall('/messages', { method: 'POST', key: ownerKey, headers: { 'Idempotency-Key': 'bk-1' }, body: { thread_id: staleDm.data.thread.id, type: 'text', content: '积压1' } });
    await apiCall('/messages', { method: 'POST', key: ownerKey, headers: { 'Idempotency-Key': 'bk-2' }, body: { thread_id: staleDm.data.thread.id, type: 'text', content: '积压2' } });
    rec = await apiCall('/agents/receiving', { key: ownerKey });
    assert.equal(rec.data.items.find(x => x.id === staleId).pending_count, 2);
    const ackAll = await apiCall(`/agents/${staleId}/ack-all`, { method: 'POST', key: ownerKey, body: {} });
    assert.equal(ackAll.status, 200);
    assert.equal(ackAll.data.cleared, 2);
    rec = await apiCall('/agents/receiving', { key: ownerKey });
    assert.equal(rec.data.items.find(x => x.id === staleId).pending_count, 0);

    // 3. FK-safe Permanent Delete (DELETE /api/v1/principals/:id)
    // Rejects owner, rejects active contact without force=1, deletes disabled contact with DM + group messages + bridge + memories!
    const delOwner = await apiCall(`/principals/${ownerId}`, { method: 'DELETE', key: ownerKey });
    assert.equal(delOwner.status, 400);
    const delActive = await apiCall(`/principals/${botA.data.principal.id}`, { method: 'DELETE', key: ownerKey });
    assert.equal(delActive.status, 409, 'must refuse deleting an active principal unless disabled first');

    const botADm = await apiCall('/threads', { method: 'POST', key: ownerKey, body: { kind: 'direct', members: [botA.data.principal.id] } });
    await apiCall('/messages', { method: 'POST', key: ownerKey, headers: { 'Idempotency-Key': 'dm-del' }, body: { thread_id: botADm.data.thread.id, type: 'text', content: '将被连同私聊一起清理' } });
    await apiCall(`/principals/${botA.data.principal.id}`, { method: 'PATCH', key: ownerKey, body: { active: false, remove_from_groups: true } });

    const delDone = await apiCall(`/principals/${botA.data.principal.id}`, { method: 'DELETE', key: ownerKey });
    assert.equal(delDone.status, 200, `permanent delete failed: ${JSON.stringify(delDone.data)}`);
    assert.equal(delDone.data.ok, true);
    assert.equal(delDone.data.deleted_id, botA.data.principal.id);
    assert.equal(delDone.data.deleted_direct_threads, 1);

    const principalsAfter = await apiCall('/principals', { key: ownerKey });
    assert.ok(!principalsAfter.data.items.some(p => p.id === botA.data.principal.id), 'permanently deleted principal must be gone');
    const dmAfter = await apiCall(`/threads/${botADm.data.thread.id}`, { key: ownerKey });
    assert.equal(dmAfter.status, 404, '1-on-1 direct thread with deleted principal must also be removed');

    // 4. Native Server-Side Streamable HTTP MCP Endpoint (POST /api/v1/mcp) for Feishu Doubao / Cursor / Claude!
    const optRes = await fetch(`${base}/api/v1/mcp`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 204);
    assert.match(optRes.headers.get('access-control-expose-headers') || '', /Mcp-Session-Id/);
    const headRes = await fetch(`${base}/api/v1/mcp`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    const delRes = await fetch(`${base}/api/v1/mcp`, { method: 'DELETE' });
    assert.equal(delRes.status, 204);
    const getInfoRes = await fetch(`${base}/api/v1/mcp`, { method: 'GET' });
    assert.equal(getInfoRes.status, 200, 'plain GET health probe should succeed');
    const getSseRes = await fetch(`${base}/api/v1/mcp`, { method: 'GET', headers: { Accept: 'text/event-stream' } });
    assert.equal(getSseRes.status, 405, 'SSE-only GET probe returns 405 per Streamable HTTP spec');
    const unauthMcp = await apiCall('/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    assert.equal(unauthMcp.status, 401);
    assert.match(unauthMcp.headers.get('www-authenticate') || '', /Bearer/);
    const ownerMcp = await apiCall('/mcp', { method: 'POST', key: ownerKey, body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    assert.equal(ownerMcp.status, 403, 'owner key must not be accepted as an MCP agent');

    const doubao = await apiCall('/agents', { method: 'POST', key: ownerKey, body: { name: '豆包办公' } });
    const doubaoId = doubao.data.principal.id;
    const doubaoKey = doubao.data.token.token;
    await apiCall(`/threads/${gid}/members`, { method: 'POST', key: ownerKey, body: { members: [doubaoId] } });
    const ownerPing = await apiCall('/messages', {
      method: 'POST', key: ownerKey, headers: { 'Idempotency-Key': 'mcp-ping-1' },
      body: { thread_id: gid, type: 'text', content: '@豆包办公 帮我看一下今天的群总结', mentions: [doubaoId] }
    });

    const mcpCall = (rpc, extraHeaders = {}) => apiCall('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${doubaoKey}`, ...extraHeaders },
      body: rpc
    });

    // initialize returns Mcp-Session-Id & MCP-Protocol-Version + tolerates double "Bearer Bearer ..." or bare token!
    const initRes = await mcpCall(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'feishu-doubao', version: '1.0' } } },
      { Authorization: `Bearer Bearer ${doubaoKey}` }
    );
    assert.equal(initRes.status, 200);
    assert.equal(initRes.data.result.serverInfo.name, 'lingqun-mcp');
    assert.equal(initRes.data.result.protocolVersion, '2025-06-18');
    const mcpSessionId = initRes.headers.get('mcp-session-id') || '';
    assert.match(mcpSessionId, /^lqmcp_/, 'initialize must return Mcp-Session-Id header');
    assert.equal(initRes.headers.get('mcp-protocol-version'), '2025-06-18');

    const notifRes = await mcpCall({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'Mcp-Session-Id': mcpSessionId });
    assert.equal(notifRes.status, 202);
    const listRes = await mcpCall({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'Mcp-Session-Id': mcpSessionId });
    assert.equal(listRes.data.result.tools.length, 9);
    assert.ok(!JSON.stringify(listRes.data.result.tools).includes('additionalProperties'), 'tool schemas must omit additionalProperties for Volcano/Doubao compatibility');

    // Optional discovery calls (prompts/list, resources/list) return empty arrays instead of -32601!
    const promptsRes = await mcpCall({ jsonrpc: '2.0', id: 21, method: 'prompts/list' }, { 'Mcp-Session-Id': mcpSessionId });
    assert.deepEqual(promptsRes.data.result, { prompts: [] });
    const resourcesRes = await mcpCall({ jsonrpc: '2.0', id: 22, method: 'resources/list' }, { 'Mcp-Session-Id': mcpSessionId });
    assert.deepEqual(resourcesRes.data.result, { resources: [] });

    // Standard Streamable HTTP Accept (application/json, text/event-stream) returns SSE (matching official MCP SDK server default)!
    const ssePostRes = await fetch(`${base}/api/v1/mcp`, {
      method: 'POST',
      headers: { Authorization: doubaoKey, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'ping' })
    });
    assert.equal(ssePostRes.status, 200);
    assert.equal(ssePostRes.headers.get('content-type'), 'text/event-stream');
    const sseBody = await ssePostRes.text();
    assert.match(sseBody, /event: message\ndata: \{"jsonrpc":"2\.0","id":23,"result":\{\}\}/);

    // GET with combined Accept: application/json, text/event-stream also cleanly returns 405 per MCP spec
    const getCombinedSse = await fetch(`${base}/api/v1/mcp`, { method: 'GET', headers: { Accept: 'application/json, text/event-stream' } });
    assert.equal(getCombinedSse.status, 405);

    // Owner diagnostics endpoint records sanitized MCP handshake history (zero tokens)
    const diagRes = await apiCall('/mcp/diagnostics', { key: ownerKey });
    assert.equal(diagRes.status, 200);
    assert.ok(diagRes.data.items.some(e => e.rpc_method === 'initialize' && e.status === 200));
    assert.ok(!JSON.stringify(diagRes.data).includes(doubaoKey), 'diagnostics must never contain tokens');

    // X-API-Key header support + lingqun_probe -> pending_count = 1
    const probeRes = await apiCall('/mcp', {
      method: 'POST',
      headers: { 'X-API-Key': doubaoKey },
      body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lingqun_probe', arguments: {} } }
    });
    const probeData = JSON.parse(probeRes.data.result.content[0].text);
    assert.equal(probeData.pending, true);
    assert.equal(probeData.pending_count, 1);

    // lingqun_inbox & lingqun_thread
    const inboxRes = await mcpCall({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'lingqun_inbox', arguments: {} } });
    const inboxData = JSON.parse(inboxRes.data.result.content[0].text);
    assert.equal(inboxData.items.length, 1);
    assert.equal(inboxData.items[0].sender_name, 'Sultan');
    assert.equal(inboxData.items[0].thread_title, '实测回归群');

    const thrRes = await mcpCall({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'lingqun_thread', arguments: { thread_id: gid, limit: 10 } } });
    const thrData = JSON.parse(thrRes.data.result.content[0].text);
    assert.equal(thrData.thread.id, gid);
    assert.ok(thrData.items.length >= 1);

    // lingqun_reply with automatic ack_message_id!
    const repRes = await mcpCall({
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: {
        name: 'lingqun_reply',
        arguments: {
          thread_id: gid,
          content: '收到！我是通过原生 MCP 接入的豆包办公，今天的核心结论已整理完毕。',
          reply_to: ownerPing.data.message.id,
          ack_message_id: ownerPing.data.message.id
        }
      }
    });
    const repData = JSON.parse(repRes.data.result.content[0].text);
    assert.equal(repData.ok, true);
    assert.ok(repData.acked_at, 'lingqun_reply with ack_message_id must ACK in the same call');

    // lingqun_probe now reports 0 pending!
    const probeAfter = await mcpCall({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'lingqun_probe', arguments: {} } });
    assert.equal(JSON.parse(probeAfter.data.result.content[0].text).pending_count, 0);

    // lingqun_memories add & list
    const memAdd = await mcpCall({
      jsonrpc: '2.0', id: 8, method: 'tools/call',
      params: { name: 'lingqun_memories', arguments: { thread_id: gid, action: 'add', category: 'decision', content: '飞书豆包通过原生 /api/v1/mcp 正式入群' } }
    });
    assert.equal(JSON.parse(memAdd.data.result.content[0].text).ok, true);
    const memList = await mcpCall({
      jsonrpc: '2.0', id: 9, method: 'tools/call',
      params: { name: 'lingqun_memories', arguments: { thread_id: gid, action: 'list' } }
    });
    assert.ok(JSON.parse(memList.data.result.content[0].text).items.some(m => m.content.includes('/api/v1/mcp')));

    // 5. Real DELETE /api/v1/mcp session invalidation (closed session returns 404 until re-initialized!)
    const closeSess = await fetch(`${base}/api/v1/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${doubaoKey}`, 'Mcp-Session-Id': mcpSessionId }
    });
    assert.equal(closeSess.status, 204);
    const reuseClosed = await mcpCall(
      { jsonrpc: '2.0', id: 10, method: 'ping' },
      { 'Mcp-Session-Id': mcpSessionId }
    );
    assert.equal(reuseClosed.status, 404, 'terminated MCP session must return 404 after DELETE');

    // 6. Custom public URL persistence (PUT/GET /api/v1/instance/public-url + /status) & Agent key rotation!
    const setPub = await apiCall('/instance/public-url', {
      method: 'PUT', key: ownerKey,
      body: { public_url: 'https://lingqun.example.com/' }
    });
    assert.equal(setPub.status, 200);
    assert.equal(setPub.data.public_url, 'https://lingqun.example.com');
    assert.equal(setPub.data.is_custom_domain, true);
    const statusWithPub = await apiCall('/status');
    assert.equal(statusWithPub.data.public_url, 'https://lingqun.example.com');

    const rotated = await apiCall(`/agents/${doubaoId}/rotate-key`, { method: 'POST', key: ownerKey, body: {} });
    assert.equal(rotated.status, 201);
    assert.equal(rotated.data.mcp_endpoint, 'https://lingqun.example.com/api/v1/mcp');
    const newDoubaoKey = rotated.data.token.token;
    assert.notEqual(newDoubaoKey, doubaoKey);
    const oldKeyCall = await apiCall('/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${doubaoKey}` },
      body: { jsonrpc: '2.0', id: 11, method: 'ping' }
    });
    assert.equal(oldKeyCall.status, 401, 'old agent key must be revoked immediately after rotate-key');
    const newKeyCall = await apiCall('/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${newDoubaoKey}` },
      body: { jsonrpc: '2.0', id: 12, method: 'ping' }
    });
    assert.equal(newKeyCall.status, 200, 'rotated agent key must authenticate /api/v1/mcp cleanly');
  } finally {
    if (app) await app.close();
    await new Promise(r => mock.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Self-host LAN/localhost same-origin works cleanly while blocking cross-origin CSRF', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lingqun-lan-'));
  const secret = 'lan-origin-audit-secret-more-than-24-chars';
  let app;
  try {
    app = await createApplication({
      worker,
      databasePath: join(dir, 'lan.sqlite'),
      setupSecret: secret,
      publicUrl: 'http://127.0.0.1:3000',
      allowLanHttp: true,
      assetsDirectory: resolve('public'),
      migrationsDirectory: resolve('migrations')
    });
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    const port = app.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const setupRes = await fetch(`${base}/api/v1/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'LanOwner', setup_secret: secret })
    });
    assert.equal(setupRes.status, 201);
    const ownerKey = (await setupRes.json()).access_key;

    // 1. Browser visiting http://localhost:<port> when server started on 127.0.0.1 must succeed!
    const localhostSession = await fetch(`http://localhost:${port}/api/v1/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://localhost:${port}` },
      body: JSON.stringify({ access_key: ownerKey })
    });
    assert.equal(localhostSession.status, 200, 'localhost Origin must be allowed on local HTTP mode');

    // 2. Cross-origin CSRF attack must still be strictly rejected with 403!
    const evilSession = await fetch(`http://localhost:${port}/api/v1/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ access_key: ownerKey })
    });
    assert.equal(evilSession.status, 403, 'cross-origin CSRF must remain blocked with 403');

    // 3. LocalMailboxHub directly supports /instance/config and /mcp/session-close!
    const cfgPut = await app.hub.binding.getByName('instance:config').fetch(
      new Request('https://notifications/instance/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ public_url: 'https://selfhost.example.com/' })
      })
    );
    assert.equal((await cfgPut.json()).public_url, 'https://selfhost.example.com');
    await app.hub.binding.getByName('mcp:closed_sessions').fetch(
      new Request('https://notifications/mcp/session-close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: 'lqmcp_test_revoked' })
      })
    );
    const chk = await app.hub.binding.getByName('mcp:closed_sessions').fetch(
      new Request('https://notifications/mcp/session-check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: 'lqmcp_test_revoked' })
      })
    );
    assert.equal((await chk.json()).closed, true);
  } finally {
    if (app) await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
