import { PLATFORM_ORDER } from './adapters.js';

const slotsEl = document.getElementById('slots');
const logsEl = document.getElementById('logsList');
const syncBtn = document.getElementById('syncBtn');
const clearLogsBtn = document.getElementById('clearLogsBtn');
const groupMentionOnlyEl = document.getElementById('groupMentionOnly');
const activateTabOnMessageEl = document.getElementById('activateTabOnMessage');

const inspectCache = {};
const expandedAdvanced = {};
const inlineFeedback = {};
const draftInvites = {};
const confirmUnpair = {};

function sendRpc(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, res => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!res?.ok) return reject(new Error(res?.error || '操作失败'));
      resolve(res.data);
    });
  });
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function statusPill(entry) {
  const { slot, runtime } = entry;
  if (!slot) return { cls: 'pill-idle', text: '未绑定' };
  if (slot.status === 'pending_approval') return { cls: 'pill-warn', text: `待审批 ${slot.verificationCode || ''}` };
  if (!slot.enabled) return { cls: 'pill-idle', text: '已暂停' };
  if (runtime.busy) return { cls: 'pill-warn', text: '对话中…' };
  if (runtime.state === 'connected') return { cls: 'pill-ok', text: '在线 · 实时' };
  if (runtime.state === 'polling') return { cls: 'pill-ok', text: '在线 · 轮询' };
  if (runtime.state === 'revoked') return { cls: 'pill-err', text: '密钥失效' };
  return { cls: 'pill-warn', text: '连接中…' };
}

function render(snapshot) {
  groupMentionOnlyEl.checked = snapshot.settings.groupMentionOnly !== false;
  activateTabOnMessageEl.checked = snapshot.settings.activateTabOnMessage === true;

  slotsEl.innerHTML = '';
  for (const id of PLATFORM_ORDER) {
    const entry = snapshot.slots[id];
    const { platform, slot, runtime } = entry;
    const pill = statusPill(entry);
    const card = document.createElement('div');
    card.className = 'card';

    const fb = inlineFeedback[id];
    const inspect = inspectCache[id];

    if (!slot || slot.status === 'pending_approval') {
      card.innerHTML = `
        <div class="card-head">
          <div class="card-left">
            <div class="avatar" style="background:${platform.gradient}">${escapeHtml(platform.shortBadge)}</div>
            <div style="min-width:0">
              <div class="card-title">${escapeHtml(platform.label)}</div>
              <div class="card-sub">${escapeHtml(platform.url)}</div>
            </div>
          </div>
          <span class="pill ${pill.cls}">${escapeHtml(pill.text)}</span>
        </div>
        ${slot?.status === 'pending_approval' ? `
          <div class="status-line warn">请在灵群网页输入审批码 <strong>${escapeHtml(slot.verificationCode)}</strong> 通过连接…</div>
        ` : ''}
        <div class="pair-form">
          <input class="input" type="text" data-invite="${id}" value="${escapeHtml(draftInvites[id] || '')}" placeholder="粘贴灵群邀请链接（#agent-invite=...）">
          <button class="btn-primary" data-pair="${id}">绑定上线</button>
        </div>
        <div class="actions">
          <button class="btn-sm" data-open="${id}">打开网页登录</button>
          <button class="btn-sm" data-inspect="${id}">检测登录态</button>
          ${slot ? `<button class="btn-sm btn-sm-danger" data-unpair="${id}">取消</button>` : ''}
        </div>
        ${fb ? `<div class="status-line ${fb.cls}">${escapeHtml(fb.text)}</div>` : ''}
        ${inspect ? `<div class="status-line ${inspect.ready ? 'ok' : inspect.needsHuman ? 'warn' : ''}">${escapeHtml(inspect.summary)}</div>` : ''}
      `;
    } else {
      const advOpen = Boolean(expandedAdvanced[id]);
      const ov = slot.overrides || {};
      card.innerHTML = `
        <div class="card-head">
          <div class="card-left">
            <div class="avatar" style="background:${platform.gradient}">${escapeHtml(platform.shortBadge)}</div>
            <div style="min-width:0">
              <div class="card-title">${escapeHtml(slot.principalName || platform.label)}</div>
              <div class="card-sub" title="${escapeHtml(slot.base)}">${escapeHtml(slot.base.replace(/^https?:\/\//, ''))} · ${escapeHtml(slot.principalId.slice(0, 12))}</div>
            </div>
          </div>
          <span class="pill ${pill.cls}">${escapeHtml(pill.text)}</span>
        </div>
        <div class="actions">
          <button class="btn-sm" data-open="${id}">打开/切到网页</button>
          <button class="btn-sm" data-inspect="${id}">检测页面</button>
          <button class="btn-sm" data-toggle="${id}" data-next="${slot.enabled ? '0' : '1'}">${slot.enabled ? '暂停' : '恢复'}</button>
          <button class="btn-sm" data-adv="${id}">${advOpen ? '收起选择器' : '高级选择器'}</button>
          <button class="btn-sm btn-sm-danger" data-unpair="${id}">${confirmUnpair[id] ? '确认解绑？' : '解绑'}</button>
        </div>
        ${runtime.lastError ? `<div class="status-line err">${escapeHtml(runtime.lastError)}</div>` : ''}
        ${fb ? `<div class="status-line ${fb.cls}">${escapeHtml(fb.text)}</div>` : ''}
        ${inspect ? `<div class="status-line ${inspect.ready ? 'ok' : inspect.needsHuman ? 'warn' : ''}">${escapeHtml(inspect.summary)}</div>` : ''}
        ${advOpen ? `
          <div class="advanced-box">
            <div style="font-size:10.5px;color:var(--muted)">官网改版时可临时覆盖 CSS 选择器（留空使用内置规则）：</div>
            <input class="input" data-ov-input="${id}" value="${escapeHtml(ov.inputSelector || '')}" placeholder="输入框选择器（可选）">
            <input class="input" data-ov-send="${id}" value="${escapeHtml(ov.sendSelector || '')}" placeholder="发送按钮选择器（可选）">
            <input class="input" data-ov-resp="${id}" value="${escapeHtml(ov.responseSelector || '')}" placeholder="回复容器选择器（可选）">
            <button class="btn-primary" style="align-self:flex-end" data-save-ov="${id}">保存选择器</button>
          </div>
        ` : ''}
      `;
    }

    slotsEl.appendChild(card);
  }

  // Render logs
  const logs = snapshot.logs || [];
  if (!logs.length) {
    logsEl.innerHTML = '<div class="log-row">暂无运行日志。先在上方粘贴灵群邀请链接绑定好友即可上线。</div>';
  } else {
    logsEl.innerHTML = logs.slice(0, 20).map(item => {
      const hhmmss = new Date(item.at).toLocaleTimeString('zh-CN', { hour12: false });
      return `<div class="log-row ${escapeHtml(item.level)}">[${hhmmss}][${escapeHtml(item.platformId)}] ${escapeHtml(item.text)}</div>`;
    }).join('');
  }
}

let refreshPending = false;
async function refresh() {
  if (refreshPending) return;
  refreshPending = true;
  try {
    const activeEl = document.activeElement;
    const focusKey = activeEl?.dataset?.invite
      ? `invite:${activeEl.dataset.invite}`
      : activeEl?.dataset?.ovInput
        ? `ov-input:${activeEl.dataset.ovInput}`
        : activeEl?.dataset?.ovSend
          ? `ov-send:${activeEl.dataset.ovSend}`
          : activeEl?.dataset?.ovResp
            ? `ov-resp:${activeEl.dataset.ovResp}`
            : null;
    const selStart = activeEl && 'selectionStart' in activeEl ? activeEl.selectionStart : null;
    const snap = await sendRpc({ type: 'GET_SNAPSHOT' });
    render(snap);
    if (focusKey) {
      const [kind, id] = focusKey.split(':');
      const target = slotsEl.querySelector(`input[data-${kind}="${id}"]`);
      if (target) {
        target.focus();
        if (typeof selStart === 'number') target.setSelectionRange(selStart, selStart);
      }
    }
  } finally {
    refreshPending = false;
  }
}

chrome.runtime.onMessage.addListener(msg => {
  if (msg?.type === 'STATE_CHANGED') void refresh();
});

slotsEl.addEventListener('input', ev => {
  const input = ev.target.closest('input[data-invite]');
  if (input) draftInvites[input.dataset.invite] = input.value;
});

slotsEl.addEventListener('click', async ev => {
  const btn = ev.target.closest('button');
  if (!btn) return;

  const pairId = btn.dataset.pair;
  if (pairId) {
    const input = slotsEl.querySelector(`input[data-invite="${pairId}"]`);
    const inviteUrl = input?.value?.trim() || '';
    btn.disabled = true;
    inlineFeedback[pairId] = { cls: '', text: '正在配对连接灵群…' };
    await refresh();
    try {
      const res = await sendRpc({ type: 'PAIR_SLOT', platformId: pairId, inviteUrl });
      delete draftInvites[pairId];
      inlineFeedback[pairId] = res.status === 'approved'
        ? { cls: 'ok', text: `绑定成功！${res.principalName} 已上线，去灵群通讯录即可开聊` }
        : { cls: 'warn', text: `等待审批：${res.verificationCode}` };
    } catch (err) {
      inlineFeedback[pairId] = { cls: 'err', text: err.message };
    }
    await refresh();
    return;
  }

  if (btn.dataset.open) {
    await sendRpc({ type: 'OPEN_TAB', platformId: btn.dataset.open });
    return;
  }

  if (btn.dataset.inspect) {
    const id = btn.dataset.inspect;
    inspectCache[id] = { ready: false, needsHuman: false, summary: '正在检测当前浏览器标签页…' };
    await refresh();
    try {
      const res = await sendRpc({ type: 'INSPECT_TAB', platformId: id });
      const shortPath = (() => {
        try { const u = new URL(res.url || ''); return u.host + (u.pathname.length > 22 ? u.pathname.slice(0, 22) + '…' : u.pathname); } catch { return ''; }
      })();
      const extraInfo = res.matchedSelector
        ? ` · ${res.matchedSelector}`
        : (res.domHint ? ` · ${res.domHint}` : '');
      const multiTabNote = (res.tabCount || 0) > 1 ? ` · 共 ${res.tabCount} 个同类标签页` : '';
      inspectCache[id] = {
        ready: Boolean(res.ready),
        needsHuman: Boolean(res.needsHuman),
        summary: res.ready
          ? `✅ 网页已就绪（${shortPath || '已连接'} · 已有 ${res.responseCount} 条回复${extraInfo}${multiTabNote}）`
          : res.needsHuman
            ? `⚠️ ${res.detail || '请先在浏览器标签页手动登录或完成验证'}`
            : `ℹ️ ${res.detail || '尚未打开该网页标签页，点「打开网页登录」即可'}`
      };
    } catch (err) {
      inspectCache[id] = { ready: false, needsHuman: false, summary: `检测失败：${err.message}` };
    }
    await refresh();
    return;
  }

  if (btn.dataset.toggle) {
    await sendRpc({ type: 'TOGGLE_SLOT', platformId: btn.dataset.toggle, enabled: btn.dataset.next === '1' });
    await refresh();
    return;
  }

  if (btn.dataset.adv) {
    expandedAdvanced[btn.dataset.adv] = !expandedAdvanced[btn.dataset.adv];
    await refresh();
    return;
  }

  if (btn.dataset.saveOv) {
    const id = btn.dataset.saveOv;
    const overrides = {
      inputSelector: slotsEl.querySelector(`input[data-ov-input="${id}"]`)?.value || '',
      sendSelector: slotsEl.querySelector(`input[data-ov-send="${id}"]`)?.value || '',
      responseSelector: slotsEl.querySelector(`input[data-ov-resp="${id}"]`)?.value || ''
    };
    await sendRpc({ type: 'SAVE_OVERRIDES', platformId: id, overrides });
    inlineFeedback[id] = { cls: 'ok', text: '自定义选择器已保存' };
    await refresh();
    return;
  }

  if (btn.dataset.unpair) {
    const id = btn.dataset.unpair;
    if (!confirmUnpair[id]) {
      confirmUnpair[id] = true;
      await refresh();
      return;
    }
    delete confirmUnpair[id];
    await sendRpc({ type: 'UNPAIR_SLOT', platformId: id });
    delete inlineFeedback[id];
    delete inspectCache[id];
    await refresh();
  }
});

syncBtn.addEventListener('click', async () => {
  syncBtn.disabled = true;
  syncBtn.textContent = '同步中…';
  try {
    const snap = await sendRpc({ type: 'SYNC_NOW' });
    render(snap);
  } finally {
    syncBtn.disabled = false;
    syncBtn.textContent = '立即同步';
  }
});

clearLogsBtn.addEventListener('click', async () => {
  await sendRpc({ type: 'CLEAR_LOGS' });
  await refresh();
});

groupMentionOnlyEl.addEventListener('change', async () => {
  await sendRpc({ type: 'UPDATE_SETTINGS', settings: { groupMentionOnly: groupMentionOnlyEl.checked } });
});

activateTabOnMessageEl.addEventListener('change', async () => {
  await sendRpc({ type: 'UPDATE_SETTINGS', settings: { activateTabOnMessage: activateTabOnMessageEl.checked } });
});

void refresh();
