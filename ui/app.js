// modelhub/ui/app.js —— 本地可视化管理界面逻辑（零依赖原生 ESM）

const state = {
  health: null,
  vault: null,
  auth: { enabled: false, authenticated: true },
  providers: [],
  aliases: [],
  settings: null,
  catalog: null,
  quickStats: null,
  probeCache: {}, // providerId -> probeResult
  aliasTestCache: {}, // aliasId -> testResult
  editingProviderId: null,
  editingAliasId: null,
  aliasDraftTargets: [],
  dshScan: null,
  dshSelected: new Set(),
  bindings: { clients: [] },
  selectedClientId: '',
  selectedWorkspaceKey: '',
  dshSyncStatus: null,
  qqBridgeStatus: null,
  autostartStatus: null,
  bindingsAutoSynced: false,
};

const TEMPLATES = {
  deepseek: {
    id: 'deepseek-official',
    name: 'DeepSeek 官方',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    note: '官方 OpenAI 兼容端点',
  },
  glm: {
    id: 'glm-compat',
    name: 'GLM 智谱（OpenAI 兼容）',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: ['glm-4-flash', 'glm-4-plus', 'glm-4.5'],
    note: '智谱开放平台 OpenAI 兼容接口',
  },
  gemini: {
    id: 'gemini-compat',
    name: 'Gemini（OpenAI 兼容）',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    models: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    note: 'Gemini OpenAI 兼容端点或中转',
  },
  ollama: {
    id: 'ollama-local',
    name: '本机 Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKey: 'ollama',
    models: ['qwen2.5:7b'],
    note: '本地模型服务，无需真实 Key',
  },
};

const $ = (sel) => document.querySelector(sel);

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('zh-CN');
}

function fmtMs(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '-';
  const v = Number(ms);
  return v >= 1000 ? `${(v / 1000).toFixed(2)}s` : `${Math.round(v)}ms`;
}

function toast(msg, type = 'info') {
  const wrap = $('#toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type === 'ok' ? 'ok' : type === 'err' ? 'err' : ''}`;
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

async function copyText(text, label = '已复制') {
  try {
    await navigator.clipboard.writeText(text);
    toast(label, 'ok');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast(label, 'ok');
  }
}

function showAuthGate(errMsg = '') {
  const gate = $('#auth-gate');
  if (!gate) return;
  gate.classList.remove('hidden');
  const errEl = $('#auth-login-error');
  if (errEl) {
    if (errMsg) {
      errEl.textContent = errMsg;
      errEl.classList.remove('hidden');
    } else {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
  }
  setTimeout(() => $('#auth-login-password')?.focus(), 40);
}

function hideAuthGate() {
  $('#auth-gate')?.classList.add('hidden');
  const pw = $('#auth-login-password');
  if (pw) pw.value = '';
  const errEl = $('#auth-login-error');
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
}

function updateLockButton() {
  const btn = $('#admin-lock-btn');
  if (!btn) return;
  const enabled = Boolean(state.settings?.adminAuth?.enabled || state.auth?.enabled);
  btn.classList.toggle('hidden', !enabled);
}

async function api(path, opts = {}) {
  const init = {
    method: opts.method || 'GET',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
  };
  if (opts.body !== undefined) {
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (res.status === 401 && data.authRequired) {
    state.auth = { enabled: true, authenticated: false };
    showAuthGate();
    throw new Error(data.error || '请先输入主密码解锁管理台');
  }
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

// ==================== 全局状态加载 ====================
async function refreshAll() {
  try {
    const data = await api('/api/state');
    state.health = data.health;
    state.vault = data.vault || null;
    state.providers = data.providers || [];
    state.aliases = data.aliases || [];
    state.settings = data.settings || {};
    state.auth = {
      enabled: Boolean(state.settings?.adminAuth?.enabled),
      authenticated: true,
    };
    state.catalog = data.catalog || {};
    state.bindings = data.bindings || { clients: [] };
    state.quickStats = data.quickStats || {};

    $('#gateway-url').textContent = state.health.gatewayUrl;
    $('#health-badge').textContent = `● 运行中 · v${state.health.version}`;
    $('#health-badge').className = 'badge badge-ok';
    $('#stat-ready-aliases').textContent = `${state.catalog.readyAliasCount ?? 0} / ${state.aliases.length}`;
    $('#stat-today-req').textContent = fmtNum(state.quickStats?.today?.requests ?? 0);
    $('#stat-today-tok').textContent = fmtNum(state.quickStats?.today?.totalTokens ?? 0);
    updateLockButton();

    renderProviders();
    renderAliases();
    renderBindings();
    renderDshSyncBar();
    renderQqBridgeBar();
    renderConnect();
    renderSettings();
    populateLedgerFilters();
    maybeShowOnboarding();
  } catch (err) {
    if (state.auth?.enabled && !state.auth?.authenticated) return;
    $('#health-badge').textContent = '● 离线';
    $('#health-badge').className = 'badge badge-danger';
    toast(`加载状态失败：${err.message}`, 'err');
  }
}

// ==================== TAB 1: 供应商渲染与操作 ====================
function renderProviders() {
  const grid = $('#providers-grid');
  if (!state.providers.length) {
    grid.innerHTML = '<div class="card empty-state">还没有任何供应商，点击右上角「+ 新增供应商」开始配置。</div>';
    return;
  }

  grid.innerHTML = state.providers.map((p) => {
    const probe = state.probeCache[p.id];
    const probeHtml = probe
      ? `<div class="probe-result ${probe.ok ? 'ok' : 'err'}">
          ${probe.ok
            ? `✓ 连通正常（${escapeHtml(probe.mode)} · ${fmtMs(probe.latencyMs)}${probe.models?.length ? ` · 发现 ${probe.models.length} 个模型` : ''}）`
            : `✕ 测速失败（${fmtMs(probe.latencyMs)}）：${escapeHtml(probe.error)}`}
        </div>`
      : '';

    const modelsHtml = p.models?.length
      ? p.models.slice(0, 8).map((m) => `<span class="model-tag">${escapeHtml(m)}</span>`).join('')
        + (p.models.length > 8 ? `<span class="model-tag">+${p.models.length - 8}</span>` : '')
      : '<span class="muted small">暂未登记模型，可点「同步模型」自动拉取</span>';

    return `
      <div class="card provider-card ${p.enabled ? '' : 'disabled'}" data-id="${escapeHtml(p.id)}">
        <div class="card-title-row">
          <div>
            <h3>${escapeHtml(p.name)}</h3>
            <div class="muted small"><code>${escapeHtml(p.id)}</code></div>
          </div>
          <label class="check-inline" title="启用或停用该供应商">
            <input type="checkbox" class="prov-toggle" data-id="${escapeHtml(p.id)}" ${p.enabled ? 'checked' : ''} />
            <span class="badge ${p.enabled ? 'badge-ok' : 'badge-muted'}">${p.enabled ? '已启用' : '已停用'}</span>
          </label>
        </div>

        <div class="provider-meta">
          <div class="meta-line">
            <span class="meta-k">Base URL</span>
            <span class="mono-inline">${escapeHtml(p.baseUrl)}</span>
          </div>
          <div class="meta-line">
            <span class="meta-k">API Key</span>
            ${p.hasKey
              ? `<span class="badge badge-primary">已配置 · ${escapeHtml(p.apiKeyMasked)}</span>`
              : `<span class="badge badge-warn">未填写密钥</span>`}
          </div>
          ${p.note ? `<div class="meta-line"><span class="meta-k">备注</span><span class="muted">${escapeHtml(p.note)}</span></div>` : ''}
        </div>

        <div class="model-tags">${modelsHtml}</div>
        ${probeHtml}

        <div class="card-footer">
          <button class="btn btn-secondary btn-sm prov-probe-btn" data-id="${escapeHtml(p.id)}" type="button">⚡ 测速</button>
          <button class="btn btn-secondary btn-sm prov-sync-btn" data-id="${escapeHtml(p.id)}" type="button">🔄 同步模型</button>
          <button class="btn btn-secondary btn-sm prov-edit-btn" data-id="${escapeHtml(p.id)}" type="button">✏️ 编辑</button>
          <div class="spacer"></div>
          <button class="btn btn-danger-outline btn-sm prov-del-btn" data-id="${escapeHtml(p.id)}" type="button">删除</button>
        </div>
      </div>
    `;
  }).join('');

  grid.querySelectorAll('.prov-toggle').forEach((el) => {
    el.addEventListener('change', async (e) => {
      const id = e.target.dataset.id;
      const prov = state.providers.find((x) => x.id === id);
      if (!prov) return;
      try {
        await api('/api/providers', {
          method: 'POST',
          body: { id: prov.id, baseUrl: prov.baseUrl, enabled: e.target.checked },
        });
        toast(`${prov.name} 已${e.target.checked ? '启用' : '停用'}`, 'ok');
        await refreshAll();
      } catch (err) {
        toast(err.message, 'err');
        await refreshAll();
      }
    });
  });

  grid.querySelectorAll('.prov-probe-btn').forEach((btn) => {
    btn.addEventListener('click', () => runProviderProbe(btn.dataset.id, false, btn));
  });

  grid.querySelectorAll('.prov-sync-btn').forEach((btn) => {
    btn.addEventListener('click', () => runProviderProbe(btn.dataset.id, true, btn));
  });

  grid.querySelectorAll('.prov-edit-btn').forEach((btn) => {
    btn.addEventListener('click', () => openProviderModal(btn.dataset.id));
  });

  grid.querySelectorAll('.prov-del-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      if (!confirm(`确定删除供应商 "${id}" 吗？（已保存的本地密钥也将一并移除）`)) return;
      try {
        await api(`/api/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast(`已删除供应商 ${id}`, 'ok');
        await refreshAll();
      } catch (err) {
        toast(err.message, 'err');
      }
    });
  });
}

async function runProviderProbe(id, saveModels, btn) {
  const oldText = btn?.textContent;
  if (btn) {
    btn.disabled = true;
    btn.textContent = '测速中...';
  }
  try {
    const res = await api(`/api/providers/${encodeURIComponent(id)}/probe`, {
      method: 'POST',
      body: { mode: saveModels ? 'models' : 'auto', saveModels },
    });
    state.probeCache[id] = res.probe;
    if (res.probe.ok) {
      toast(
        saveModels
          ? `已同步 ${res.probe.models?.length || 0} 个模型（${fmtMs(res.probe.latencyMs)}）`
          : `测速连通成功（${fmtMs(res.probe.latencyMs)}）`,
        'ok',
      );
    } else {
      toast(`测速失败：${res.probe.error}`, 'err');
    }
    await refreshAll();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }
}

function openProviderModal(id = null) {
  const existing = id ? state.providers.find((x) => x.id === id) : null;
  state.editingProviderId = existing ? existing.id : null;

  $('#provider-modal-title').textContent = existing ? `编辑供应商 · ${existing.name}` : '新增供应商';
  $('#provider-templates').classList.toggle('hidden', Boolean(existing));
  $('#pf-id').value = existing?.id || '';
  $('#pf-id').readOnly = Boolean(existing);
  $('#pf-name').value = existing?.name || '';
  $('#pf-baseUrl').value = existing?.baseUrl || '';
  $('#pf-apiKey').value = '';
  $('#pf-clearKey').checked = false;
  $('#pf-clear-key-wrap').classList.toggle('hidden', !existing?.hasKey);
  $('#pf-key-hint').textContent = existing?.hasKey
    ? `（当前已保存：${existing.apiKeyMasked}，留空不覆盖）`
    : '（输入后仅本地落盘，永不明文回显）';
  $('#pf-models').value = (existing?.models || []).join('\n');
  $('#pf-timeoutMs').value = existing?.timeoutMs || 90000;
  $('#pf-note').value = existing?.note || '';
  $('#pf-extraHeaders').value = existing?.extraHeaders && Object.keys(existing.extraHeaders).length
    ? JSON.stringify(existing.extraHeaders)
    : '{}';
  $('#pf-enabled').checked = existing ? existing.enabled : true;
  $('#pf-includeUsage').checked = existing ? existing.includeUsageOnStream !== false : true;
  $('#pf-probe-output').classList.add('hidden');
  $('#pf-probe-output').textContent = '';

  syncAgyPanelVisibility(existing);
  $('#provider-modal').classList.remove('hidden');
}

function isAgyDraftProvider(existing = null) {
  const baseUrl = ($('#pf-baseUrl')?.value || existing?.baseUrl || '').trim().toLowerCase();
  const proto = String(existing?.protocol || '').trim().toLowerCase();
  return baseUrl.startsWith('agy://') || proto === 'agy-cli' || proto === 'agy';
}

let agyPanelState = { models: [], slots: {}, providerId: '' };

function syncAgyPanelVisibility(existing = null) {
  const panel = $('#pf-agy-panel');
  if (!panel) return;
  const show = isAgyDraftProvider(existing);
  panel.classList.toggle('hidden', !show);
  if (!show) return;

  const eh = safeParseExtraHeaders();
  $('#pf-agy-cwd').value = eh['x-agy-cwd'] || '';
  $('#pf-agy-mode').value = eh['x-agy-mode'] || '';
  const skipVal = String(eh['x-agy-skip-permissions'] || '').trim().toLowerCase();
  $('#pf-agy-skipPermissions').checked = skipVal === '1' || skipVal === 'true';
  loadAgyPanelData(existing?.id || $('#pf-id').value.trim(), false, eh['x-agy-model'] || '');
}

function safeParseExtraHeaders() {
  try {
    const raw = ($('#pf-extraHeaders')?.value || '').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function applyAgyFieldsToExtraHeaders() {
  if (!isAgyDraftProvider()) return;
  const eh = safeParseExtraHeaders();
  const m = ($('#pf-agy-model')?.value || '').trim();
  const mode = ($('#pf-agy-mode')?.value || '').trim();
  const cwd = ($('#pf-agy-cwd')?.value || '').trim();
  const skip = Boolean($('#pf-agy-skipPermissions')?.checked);
  if (m) eh['x-agy-model'] = m;
  else delete eh['x-agy-model'];
  if (mode) eh['x-agy-mode'] = mode;
  else delete eh['x-agy-mode'];
  if (cwd) eh['x-agy-cwd'] = cwd;
  else delete eh['x-agy-cwd'];
  if (skip) eh['x-agy-skip-permissions'] = 'true';
  else delete eh['x-agy-skip-permissions'];
  $('#pf-extraHeaders').value = Object.keys(eh).length ? JSON.stringify(eh) : '{}';
}

function buildAgyModelOptionsHtml(models, selectedValue, emptyLabel) {
  const opts = [`<option value="">${escapeHtml(emptyLabel)}</option>`];
  const seen = new Set();
  for (const m of models || []) {
    seen.add(m.id);
    const sel = m.id === selectedValue ? ' selected' : '';
    const text = m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id;
    opts.push(`<option value="${escapeHtml(m.id)}"${sel}>${escapeHtml(text)}</option>`);
  }
  if (selectedValue && !seen.has(selectedValue)) {
    opts.push(`<option value="${escapeHtml(selectedValue)}" selected>${escapeHtml(selectedValue)}（自定义）</option>`);
  }
  return opts.join('');
}

async function loadAgyPanelData(providerId, forceRefresh = false, selectedHeaderModel = null) {
  const hint = $('#pf-agy-hint');
  const slotsEl = $('#pf-agy-slots');
  if (hint) hint.textContent = '正在加载本机 agy 可用模型与会话槽位...';
  try {
    const q = new URLSearchParams();
    if (providerId) q.set('providerId', providerId);
    if (forceRefresh) q.set('refresh', '1');
    const res = await api(`/api/agy/status?${q.toString()}`);
    agyPanelState = {
      models: Array.isArray(res.models) ? res.models : [],
      slots: res.slots && typeof res.slots === 'object' ? res.slots : {},
      providerId: providerId || $('#pf-id').value.trim() || 'agy-local',
    };
    const curHeaderModel = selectedHeaderModel !== null
      ? selectedHeaderModel
      : (safeParseExtraHeaders()['x-agy-model'] || '');
    $('#pf-agy-model').innerHTML = buildAgyModelOptionsHtml(
      agyPanelState.models,
      curHeaderModel,
      '跟随 agy CLI 全局默认',
    );
    if (hint) {
      hint.textContent = res.modelsOk
        ? `已检测到 ${agyPanelState.models.length} 个本机 agy 模型；槽位切换实时生效`
        : `模型拉取失败：${res.modelsError || '请确认本机已安装 agy CLI'}`;
    }
    renderAgySlots();
  } catch (err) {
    if (hint) hint.textContent = `加载失败：${err.message}`;
    if (slotsEl) slotsEl.innerHTML = '';
  }
}

function renderAgySlots() {
  const slotsEl = $('#pf-agy-slots');
  if (!slotsEl) return;
  const provId = ($('#pf-id')?.value || agyPanelState.providerId || 'agy-local').trim();
  const modelNames = ($('#pf-models')?.value || '')
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const slotKeys = [...new Set([
    ...modelNames.map((m) => `${provId}/${m}`),
    ...Object.keys(agyPanelState.slots || {}).filter((k) => k.startsWith(`${provId}/`)),
  ])];

  if (!slotKeys.length) {
    slotsEl.innerHTML = '<div class="muted">请先在上方「可用模型列表」填写至少一个槽位名（如 c-maomao）。</div>';
    return;
  }

  slotsEl.innerHTML = slotKeys.map((slotKey) => {
    const rec = agyPanelState.slots?.[slotKey] || {};
    const shortName = slotKey.slice(provId.length + 1) || slotKey;
    const cidText = rec.conversationId
      ? `会话 ${rec.conversationId.slice(0, 8)}… · ${rec.turnCount || 0} 轮`
      : '尚未创建会话';
    const selHtml = buildAgyModelOptionsHtml(
      agyPanelState.models,
      rec.agyModel || '',
      '跟随供应商默认 / CLI 默认',
    );
    return `
      <div class="agy-slot-row" data-slot="${escapeHtml(slotKey)}">
        <div class="agy-slot-meta">
          <span class="agy-slot-name mono-inline">${escapeHtml(shortName)}</span>
          <span class="agy-slot-sub" title="${escapeHtml(rec.conversationId || '')}">${escapeHtml(cidText)}</span>
        </div>
        <select class="input agy-slot-model-select" data-slot="${escapeHtml(slotKey)}">${selHtml}</select>
        <button class="btn btn-secondary btn-sm agy-slot-reset-btn" type="button" data-slot="${escapeHtml(slotKey)}" ${rec.conversationId ? '' : 'disabled'}>重置会话</button>
      </div>
    `;
  }).join('');

  slotsEl.querySelectorAll('.agy-slot-model-select').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const slot = sel.dataset.slot;
      const agyModel = sel.value;
      sel.disabled = true;
      try {
        const res = await api('/api/agy/slot', {
          method: 'POST',
          body: { slot, agyModel },
        });
        agyPanelState.slots = res.slots || agyPanelState.slots;
        toast(agyModel ? `槽位 ${slot} 后台模型已切为 ${agyModel}` : `槽位 ${slot} 已恢复跟随默认模型`, 'ok');
      } catch (err) {
        toast(`切换失败：${err.message}`, 'err');
      } finally {
        sel.disabled = false;
      }
    });
  });

  slotsEl.querySelectorAll('.agy-slot-reset-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const slot = btn.dataset.slot;
      btn.disabled = true;
      try {
        const res = await api('/api/agy/slot', {
          method: 'POST',
          body: { slot, conversationId: '' },
        });
        agyPanelState.slots = res.slots || agyPanelState.slots;
        toast(`已重置槽位 ${slot} 会话，下条消息将开启新会话`, 'ok');
        renderAgySlots();
      } catch (err) {
        toast(`重置失败：${err.message}`, 'err');
        btn.disabled = false;
      }
    });
  });
}

function closeProviderModal() {
  $('#provider-modal').classList.add('hidden');
}

// ==================== 从 DSH 一键扫描与导入 ====================
function updateDshSelectedHint() {
  const count = state.dshSelected.size;
  $('#dsh-selected-hint').textContent = `已选 ${count} 项`;
  const btn = $('#dsh-apply-btn');
  btn.disabled = count === 0;
  btn.textContent = count > 0 ? `一键导入所选（${count} 项）` : '一键导入所选';
}

function renderDshScanItems() {
  const listEl = $('#dsh-items-list');
  const items = state.dshScan?.items || [];
  if (!items.length) {
    listEl.innerHTML = '<div class="empty-state">未在所选 Profile 中扫描到模型供应商配置。</div>';
    updateDshSelectedHint();
    return;
  }

  listEl.innerHTML = items.map((it) => {
    const checked = state.dshSelected.has(it.id);
    const profilesBadge = (it.fromProfiles || []).map((p) => `<span class="badge badge-muted">${escapeHtml(p)}</span>`).join('');
    const keyBadge = it.hasKey
      ? `<span class="badge badge-ok">已匹配密钥 · ${escapeHtml(it.apiKeyMasked)}</span>`
      : `<span class="badge badge-warn">未找到密钥${it.apiKeyEnv ? ` (${escapeHtml(it.apiKeyEnv)})` : ''}</span>`;
    const existBadge = it.existsInModelHub
      ? '<span class="badge badge-primary">本地已存在</span>'
      : '<span class="badge badge-muted">新增</span>';
    const preview = (it.modelsPreview || []).join(', ')
      + (it.modelsCount > (it.modelsPreview || []).length ? ` 等共 ${it.modelsCount} 个` : '');

    return `
      <label class="dsh-item">
        <input type="checkbox" class="dsh-item-chk" data-id="${escapeHtml(it.id)}" ${checked ? 'checked' : ''} />
        <div class="dsh-item-body">
          <div class="dsh-item-head">
            <strong>${escapeHtml(it.name)}</strong>
            <code>${escapeHtml(it.id)}</code>
            ${existBadge}
            ${keyBadge}
            ${profilesBadge}
          </div>
          <div class="dsh-item-sub">
            <span class="mono-inline">${escapeHtml(it.baseUrl)}</span>
            ${it.modelsCount ? ` · 模型 (${it.modelsCount})：${escapeHtml(preview)}` : ' · 未登记模型'}
          </div>
        </div>
      </label>
    `;
  }).join('');

  listEl.querySelectorAll('.dsh-item-chk').forEach((chk) => {
    chk.addEventListener('change', () => {
      const id = chk.dataset.id;
      if (chk.checked) state.dshSelected.add(id);
      else state.dshSelected.delete(id);
      updateDshSelectedHint();
    });
  });
  updateDshSelectedHint();
}

async function runDshScan(preserveProfile = true) {
  const listEl = $('#dsh-items-list');
  const sumEl = $('#dsh-summary');
  listEl.innerHTML = '<div class="empty-state">正在扫描本机 DSH 配置...</div>';
  sumEl.classList.add('hidden');
  try {
    const dshDir = $('#dsh-dir-input').value.trim();
    const profile = preserveProfile ? ($('#dsh-profile-select').value || '__all__') : '__all__';
    const data = await api('/api/import/dsh/scan', {
      method: 'POST',
      body: { dshDir: dshDir || undefined, profile },
    });
    state.dshScan = data;
    if (!$('#dsh-dir-input').value.trim() && data.dshDir) {
      $('#dsh-dir-input').value = data.dshDir;
    }

    const sel = $('#dsh-profile-select');
    const curVal = data.selectedProfile || '__all__';
    sel.innerHTML = '<option value="__all__">合并全部 Profile</option>'
      + (data.profiles || []).map((p) => `<option value="${escapeHtml(p)}">仅 Profile: ${escapeHtml(p)}</option>`).join('');
    sel.value = curVal;

    const withKey = (data.items || []).filter((x) => x.hasKey);
    // 默认勾选所有已匹配密钥的项
    state.dshSelected = new Set(withKey.map((x) => x.id));

    sumEl.classList.remove('hidden');
    sumEl.innerHTML = `扫描目录：<code>${escapeHtml(data.dshDir)}</code> · 凭据库：<strong>${data.credentialsFound ? `已读取 (${data.credentialsCount} 条 refs)` : '未找到 .credentials.yaml'}</strong> · 发现 <strong>${data.items.length}</strong> 个供应商（其中 <strong>${withKey.length}</strong> 个已自动匹配密钥）`;
    renderDshScanItems();
  } catch (err) {
    state.dshScan = null;
    state.dshSelected = new Set();
    listEl.innerHTML = `<div class="empty-state" style="color:var(--danger)">扫描失败：${escapeHtml(err.message)}</div>`;
    updateDshSelectedHint();
  }
}

function openDshModal() {
  $('#dsh-modal').classList.remove('hidden');
  runDshScan(false);
}

function closeDshModal() {
  $('#dsh-modal').classList.add('hidden');
}

// ==================== TAB 2: 逻辑别名与主备 ====================
function renderAliases() {
  const wrap = $('#aliases-list');
  if (!state.aliases.length) {
    wrap.innerHTML = '<div class="card empty-state">还没有配置逻辑别名，点击「+ 新增逻辑别名」创建。</div>';
    return;
  }

  const provMap = new Map(state.providers.map((p) => [p.id, p]));
  const catMap = new Map((state.catalog?.aliases || []).map((a) => [a.id, a]));

  wrap.innerHTML = state.aliases.map((a) => {
    const cat = catMap.get(a.id);
    const testRes = state.aliasTestCache[a.id];

    const nodesHtml = (a.targets || []).map((t, idx) => {
      const p = provMap.get(t.providerId);
      const ready = Boolean(t.enabled !== false && p && p.enabled !== false && p.baseUrl);
      const roleLabel = idx === 0 ? '主' : `备${idx}`;
      const reason = !t.enabled ? '节点停用' : !p ? '供应商不存在' : !p.enabled ? '供应商未启用' : '';
      return `
        ${idx > 0 ? '<span class="chain-arrow">→</span>' : ''}
        <div class="chain-node ${ready ? 'ready' : 'unready'}" title="${escapeHtml(reason || '就绪')}">
          <span class="badge ${idx === 0 ? 'badge-primary' : 'badge-muted'}">${roleLabel}</span>
          <strong>${escapeHtml(p?.name || t.providerId)}</strong>
          <code>${escapeHtml(t.model)}</code>
          ${reason ? `<span class="muted small">(${escapeHtml(reason)})</span>` : ''}
        </div>
      `;
    }).join('');

    const testHtml = testRes
      ? `<div class="probe-result ${testRes.ok ? 'ok' : 'err'}">
          ${testRes.ok
            ? `✓ 路由实测通过：命中 <strong>${escapeHtml(testRes.usedProvider)}/${escapeHtml(testRes.usedModel)}</strong>${testRes.fallbackUsed ? '（已触发主备切换）' : ''} · ${fmtMs(testRes.latencyMs)}${testRes.replyPreview ? ` · 回复: "${escapeHtml(testRes.replyPreview)}"` : ''}`
            : `✕ 实测失败：${escapeHtml(testRes.error)}`}
        </div>`
      : '';

    return `
      <div class="card">
        <div class="card-title-row">
          <div>
            <h3><code>${escapeHtml(a.id)}</code> · ${escapeHtml(a.name)}</h3>
            <div class="muted small">${escapeHtml(a.description || '无描述')}</div>
          </div>
          <div class="panel-actions">
            ${cat?.ready
              ? `<span class="badge badge-ok">● 就绪（${cat.activeTargets.length} 条可用路线）</span>`
              : `<span class="badge badge-warn">▲ 暂无可用上游</span>`}
            <button class="btn btn-secondary btn-sm alias-test-btn" data-id="${escapeHtml(a.id)}" type="button">🧪 实测链路</button>
            <button class="btn btn-secondary btn-sm alias-edit-btn" data-id="${escapeHtml(a.id)}" type="button">✏️ 编辑主备</button>
            <button class="btn btn-danger-outline btn-sm alias-del-btn" data-id="${escapeHtml(a.id)}" type="button">删除</button>
          </div>
        </div>
        <div class="chain-flow">${nodesHtml || '<span class="muted small">未配置目标</span>'}</div>
        ${testHtml}
      </div>
    `;
  }).join('');

  wrap.querySelectorAll('.alias-edit-btn').forEach((btn) => {
    btn.addEventListener('click', () => openAliasModal(btn.dataset.id));
  });

  wrap.querySelectorAll('.alias-del-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      if (!confirm(`确定删除逻辑别名 "${id}" 吗？`)) return;
      try {
        await api(`/api/aliases/${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast(`已删除别名 ${id}`, 'ok');
        await refreshAll();
      } catch (err) {
        toast(err.message, 'err');
      }
    });
  });

  wrap.querySelectorAll('.alias-test-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const old = btn.textContent;
      btn.disabled = true;
      btn.textContent = '实测中...';
      try {
        const res = await fetch(`/api/aliases/${encodeURIComponent(id)}/test`, { method: 'POST' });
        const data = await res.json();
        state.aliasTestCache[id] = data;
        toast(data.ok ? `别名 ${id} 实测成功` : `别名 ${id} 实测失败：${data.error}`, data.ok ? 'ok' : 'err');
        await refreshAll();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = old;
      }
    });
  });
}

function openAliasModal(id = null) {
  const existing = id ? state.aliases.find((x) => x.id === id) : null;
  state.editingAliasId = existing ? existing.id : null;
  $('#alias-modal-title').textContent = existing ? `编辑逻辑别名 · ${existing.id}` : '新增逻辑别名';
  $('#af-id').value = existing?.id || '';
  $('#af-id').readOnly = Boolean(existing);
  $('#af-name').value = existing?.name || '';
  $('#af-description').value = existing?.description || '';
  $('#af-enabled').checked = existing ? existing.enabled !== false : true;

  const firstProv = state.providers[0];
  state.aliasDraftTargets = existing?.targets?.length
    ? existing.targets.map((t) => ({ ...t }))
    : [{ providerId: firstProv?.id || '', model: firstProv?.models?.[0] || '', enabled: true }];

  renderAliasTargetsEditor();
  $('#alias-modal').classList.remove('hidden');
}

function renderAliasTargetsEditor() {
  const container = $('#af-targets-list');
  const provOptions = state.providers
    .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.id)})</option>`)
    .join('');

  container.innerHTML = state.aliasDraftTargets.map((t, idx) => {
    const prov = state.providers.find((p) => p.id === t.providerId);
    const listId = `model-datalist-${idx}`;
    const datalistOpts = (prov?.models || []).map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
    return `
      <div class="target-row" data-idx="${idx}">
        <span class="badge ${idx === 0 ? 'badge-primary' : 'badge-muted'}">${idx === 0 ? '主路线' : `备选 ${idx}`}</span>
        <select class="input t-prov" data-idx="${idx}">${provOptions}</select>
        <div>
          <input type="text" class="input t-model" data-idx="${idx}" list="${listId}" value="${escapeHtml(t.model)}" placeholder="真实模型名，如 deepseek-chat" />
          <datalist id="${listId}">${datalistOpts}</datalist>
        </div>
        <div class="target-row-ops">
          <label class="check-inline" title="启用该节点"><input type="checkbox" class="t-enabled" data-idx="${idx}" ${t.enabled !== false ? 'checked' : ''} /></label>
          <button type="button" class="icon-btn t-up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''} title="上移提高优先级">↑</button>
          <button type="button" class="icon-btn t-down" data-idx="${idx}" ${idx === state.aliasDraftTargets.length - 1 ? 'disabled' : ''} title="下移">↓</button>
          <button type="button" class="icon-btn t-del" data-idx="${idx}" title="移除">✕</button>
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('.t-prov').forEach((sel) => {
    const idx = Number(sel.dataset.idx);
    sel.value = state.aliasDraftTargets[idx].providerId;
    sel.addEventListener('change', () => {
      state.aliasDraftTargets[idx].providerId = sel.value;
      const p = state.providers.find((x) => x.id === sel.value);
      if (p?.models?.length && !p.models.includes(state.aliasDraftTargets[idx].model)) {
        state.aliasDraftTargets[idx].model = p.models[0];
      }
      renderAliasTargetsEditor();
    });
  });

  container.querySelectorAll('.t-model').forEach((inp) => {
    inp.addEventListener('input', () => {
      state.aliasDraftTargets[Number(inp.dataset.idx)].model = inp.value;
    });
  });

  container.querySelectorAll('.t-enabled').forEach((chk) => {
    chk.addEventListener('change', () => {
      state.aliasDraftTargets[Number(chk.dataset.idx)].enabled = chk.checked;
    });
  });

  container.querySelectorAll('.t-up').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      if (idx <= 0) return;
      [state.aliasDraftTargets[idx - 1], state.aliasDraftTargets[idx]] = [state.aliasDraftTargets[idx], state.aliasDraftTargets[idx - 1]];
      renderAliasTargetsEditor();
    });
  });

  container.querySelectorAll('.t-down').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      if (idx >= state.aliasDraftTargets.length - 1) return;
      [state.aliasDraftTargets[idx + 1], state.aliasDraftTargets[idx]] = [state.aliasDraftTargets[idx], state.aliasDraftTargets[idx + 1]];
      renderAliasTargetsEditor();
    });
  });

  container.querySelectorAll('.t-del').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.aliasDraftTargets.splice(Number(btn.dataset.idx), 1);
      renderAliasTargetsEditor();
    });
  });
}

// ==================== TAB 2.5: 客户端 → 工作区 → 会话 三级默认模型 ====================
function buildModelSelectOptions(selectedVal, emptyLabel) {
  const aliases = (state.aliases || []).filter((a) => a.enabled !== false);
  const enabledProviders = (state.providers || []).filter((p) => p.enabled !== false);
  const allValues = new Set();

  let html = `<option value="">${escapeHtml(emptyLabel)}</option>`;
  if (aliases.length) {
    html += '<optgroup label="逻辑别名（推荐，支持主备切换）">';
    for (const a of aliases) {
      allValues.add(a.id);
      html += `<option value="${escapeHtml(a.id)}" ${selectedVal === a.id ? 'selected' : ''}>${escapeHtml(a.id)} · ${escapeHtml(a.name)}</option>`;
    }
    html += '</optgroup>';
  }
  for (const p of enabledProviders) {
    if (!p.models?.length) continue;
    html += `<optgroup label="${escapeHtml(p.name)} (${escapeHtml(p.id)})">`;
    for (const m of p.models) {
      const val = `${p.id}/${m}`;
      allValues.add(val);
      html += `<option value="${escapeHtml(val)}" ${selectedVal === val ? 'selected' : ''}>${escapeHtml(val)}</option>`;
    }
    html += '</optgroup>';
  }
  if (selectedVal && !allValues.has(selectedVal)) {
    html += `<optgroup label="当前已绑定"><option value="${escapeHtml(selectedVal)}" selected>${escapeHtml(selectedVal)}</option></optgroup>`;
  }
  return html;
}

function inheritBadgeHtml(inheritedFrom, effectiveModel) {
  if (!effectiveModel) return '<span class="badge badge-muted">沿用请求原模型</span>';
  if (inheritedFrom === 'session') return `<span class="badge badge-primary">会话指定 · ${escapeHtml(effectiveModel)}</span>`;
  if (inheritedFrom === 'workspace') return `<span class="badge badge-ok">继承工作区 · ${escapeHtml(effectiveModel)}</span>`;
  if (inheritedFrom === 'client') return `<span class="badge badge-warn">继承客户端 · ${escapeHtml(effectiveModel)}</span>`;
  return `<span class="badge badge-muted">${escapeHtml(effectiveModel)}</span>`;
}

function renderDshSyncBar() {
  const bar = $('#dsh-sync-bar');
  const st = state.dshSyncStatus;
  if (!st || !st.dshFound) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  const llmProfiles = (st.profiles || []).filter((p) => p.hasLlm);
  const badges = llmProfiles.map((p) => (
    `<span class="badge ${p.hasModelHub ? 'badge-ok' : 'badge-warn'}">${escapeHtml(p.name)}: ${p.hasModelHub ? '已接入 modelhub' : '未接入'}</span>`
  )).join(' ');
  bar.innerHTML = `
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
      <strong>DSH 安全只读观测模式（绝不改写 DSH 会话原文件）：</strong>
      ${badges || '<span class="muted">未发现含 llm-pi-ai 的 Profile</span>'}
      <span class="badge ${st.hasModelHubKey ? 'badge-ok' : 'badge-muted'}">凭据 ${st.hasModelHubKey ? '已就绪' : '待写入'}</span>
    </div>
    <span class="muted">QQ 活跃会话在发消息时由 <code>qq-bridge</code> 通过 DSH 官方接口自动热切换；普通 DSH 会话请在 DSH 内选择 <code>modelhub/别名</code></span>
  `;
}

function renderQqBridgeBar() {
  const bar = $('#qq-bridge-bar');
  const q = state.qqBridgeStatus;
  if (!q || !q.found) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  bar.className = 'card qq-bar-wrap';

  const chainPreview = (q.dsh?.channelChain || [])
    .map((c) => `${c.provider}/${c.model}`)
    .join(' → ');
  const bridgeTarget = q.dsh?.provider && q.dsh?.model
    ? `${q.dsh.provider}/${q.dsh.model}`
    : '';
  const activeSessions = q.activeSessions || [];

  const sessionsHtml = activeSessions.length
    ? `<div class="qq-active-list">
        ${activeSessions.map((s) => {
          const isChat = s.kind === 'private' || s.kind === 'group';
          const matchesBridge = Boolean(bridgeTarget && s.currentModel && s.currentModel === bridgeTarget);
          const cls = isChat ? (matchesBridge ? 'synced' : 'mismatch') : '';
          const statusBadge = isChat
            ? (matchesBridge
              ? '<span class="badge badge-ok">✓ 与桥接配置对应</span>'
              : '<span class="badge badge-warn">≠ 与桥接配置不一致</span>')
            : '<span class="badge badge-muted">辅助 Agent</span>';
          const shortSid = s.sessionId.length > 22 ? `${s.sessionId.slice(0, 18)}…` : s.sessionId;
          const upstreamHint = s.resolvedUpstream
            ? ` → 主路线 <code>${escapeHtml(s.resolvedUpstream)}</code>`
            : '';
          return `
            <div class="qq-active-item ${cls}">
              <div class="qq-active-top">
                <strong>💬 ${escapeHtml(s.label)}</strong>
                ${statusBadge}
              </div>
              <div class="muted" style="font-size:11px;font-family:var(--mono)">
                DSH 会话：${escapeHtml(shortSid)}
              </div>
              <div style="font-size:12px;">
                当前使用模型：<code>${escapeHtml(s.currentModel || '未记录')}</code>${upstreamHint}
              </div>
              <div style="display:flex;gap:6px;margin-top:2px;flex-wrap:wrap;">
                ${s.workspaceKey
                  ? `<button type="button" class="btn-chip qq-locate-btn" data-ws="${escapeHtml(s.workspaceKey)}" data-sid="${escapeHtml(s.sessionId)}">定位到三栏</button>`
                  : ''}
                ${isChat && !matchesBridge && q.managedByHub && s.workspaceKey
                  ? `<button type="button" class="btn-chip qq-align-sess-btn" data-ws="${escapeHtml(s.workspaceKey)}" data-sid="${escapeHtml(s.sessionId)}">在 ModelHub 绑定为 ${escapeHtml(q.activeAlias || 'qq-chat')}</button>`
                  : ''}
              </div>
            </div>
          `;
        }).join('')}
      </div>`
    : '';

  bar.innerHTML = `
    <div class="qq-bar-head">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <strong>💬 QQ-Bridge 模型线路托管：</strong>
        ${q.managedByHub
          ? `<span class="badge badge-ok">✓ 桥接已托管 · modelhub/${escapeHtml(q.activeAlias || 'qq-chat')}</span>`
          : `<span class="badge badge-warn">未托管（桥接当前：${escapeHtml(bridgeTarget || '-')}）</span>`}
        <span class="muted">线路链：<code>${escapeHtml(chainPreview || '空')}</code></span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <button type="button" class="btn-chip" id="qq-refresh-btn">↻ 刷新活跃会话</button>
        ${q.aliasExists
          ? `<button type="button" class="btn-chip" id="qq-edit-alias-btn">✏️ 编辑 ${escapeHtml(q.activeAlias || 'qq-chat')} 主备链</button>`
          : ''}
        <button type="button" class="btn btn-primary btn-sm" id="qq-takeover-btn">${q.managedByHub ? '🔄 刷新托管配置' : '🚀 一键托管到 ModelHub'}</button>
        ${q.hasBackup
          ? `<button type="button" class="btn btn-secondary btn-sm" id="qq-restore-btn">↩️ 一键还原原配置</button>`
          : ''}
      </div>
    </div>
    ${sessionsHtml}
  `;

  $('#qq-refresh-btn')?.addEventListener('click', async () => {
    try {
      state.qqBridgeStatus = await api('/api/qq-bridge/status');
      renderQqBridgeBar();
      renderBindings();
      toast('已刷新 QQ 活跃会话当前模型', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });

  bar.querySelectorAll('.qq-locate-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedClientId = 'dsh';
      state.selectedWorkspaceKey = btn.dataset.ws;
      $('#bind-sess-search').value = btn.dataset.sid;
      renderBindings();
      toast(`已定位到 DSH 会话 ${btn.dataset.sid.slice(0, 18)}…`, 'ok');
    });
  });

  bar.querySelectorAll('.qq-align-sess-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ws = btn.dataset.ws;
      const sid = btn.dataset.sid;
      const alias = q.activeAlias || 'qq-chat';
      btn.disabled = true;
      btn.textContent = '对齐中...';
      try {
        const res = await api('/api/bindings/sessions', {
          method: 'POST',
          body: { clientId: 'dsh', workspaceKey: ws, sessionKey: sid, defaultModel: alias },
        });
        state.bindings = res.bindings;
        state.qqBridgeStatus = await api('/api/qq-bridge/status');
        renderQqBridgeBar();
        renderBindings();
        toast(`已在 ModelHub 将该 QQ 会话绑定为 ${alias}（下条 QQ 消息将由 qq-bridge 通过 DSH 官方接口自动热切换，不改动任何原文件）`, 'ok');
      } catch (err) {
        toast(`保存失败：${err.message}`, 'err');
      } finally {
        btn.disabled = false;
      }
    });
  });

  const editBtn = $('#qq-edit-alias-btn');
  if (editBtn) {
    editBtn.addEventListener('click', () => openAliasModal(q.activeAlias || 'qq-chat'));
  }

  const takeBtn = $('#qq-takeover-btn');
  if (takeBtn) {
    takeBtn.addEventListener('click', async () => {
      if (!confirm('将把 qq-bridge 的模型线路托管到 ModelHub 逻辑别名「qq-chat」（保留 deepseek-account 终极兜底，写前自动备份 config.json.bak-before-modelhub，并同步注册 DSH 的 modelhub 供应商）。确定执行？')) return;
      takeBtn.disabled = true;
      takeBtn.textContent = '托管中...';
      try {
        const res = await api('/api/qq-bridge/takeover', {
          method: 'POST',
          body: { aliasId: q.activeAlias || 'qq-chat' },
        });
        state.qqBridgeStatus = res.status;
        await refreshAll();
        const warn = res.missingProviders?.length
          ? `（提示：请确保以下供应商已在 ModelHub 启用：${res.missingProviders.join(', ')}）`
          : '';
        toast(`QQ-Bridge 已托管至 modelhub/${res.alias?.id || 'qq-chat'}！重启一次 DSH 与 qq-bridge 后以后即可在页面热切换${warn}`, 'ok');
      } catch (err) {
        toast(`托管失败：${err.message}`, 'err');
      } finally {
        takeBtn.disabled = false;
        takeBtn.textContent = q.managedByHub ? '🔄 刷新托管配置' : '🚀 一键托管到 ModelHub';
      }
    });
  }

  const restoreBtn = $('#qq-restore-btn');
  if (restoreBtn) {
    restoreBtn.addEventListener('click', async () => {
      if (!confirm('确定将 qq-bridge/config.json 还原回托管前的原始备份吗？')) return;
      try {
        const res = await api('/api/qq-bridge/restore', { method: 'POST', body: {} });
        state.qqBridgeStatus = res.status;
        renderQqBridgeBar();
        toast('已无损还原 qq-bridge/config.json，重启 qq-bridge 后恢复原配置', 'ok');
      } catch (err) {
        toast(`还原失败：${err.message}`, 'err');
      }
    });
  }
}

async function autoSyncBindingsOnOpen(silent = true) {
  try {
    const [disc, st, qq] = await Promise.all([
      api('/api/bindings/discover', {
        method: 'POST',
        body: { includeTemp: $('#bind-include-temp')?.checked || false },
      }),
      api('/api/dsh/sync/status').catch(() => null),
      api('/api/qq-bridge/status').catch(() => null),
    ]);
    state.bindings = { clients: disc.clients || [] };
    if (st) state.dshSyncStatus = st;
    if (qq) state.qqBridgeStatus = qq;
    state.bindingsAutoSynced = true;
    renderBindings();
    renderDshSyncBar();
    renderQqBridgeBar();
    if (!silent) {
      toast(`已同步本机最新会话（新增 ${disc.discoveredWorkspaces} 工作区 / ${disc.discoveredSessions} 会话）`, 'ok');
    }
  } catch (err) {
    if (!silent) toast(`同步失败：${err.message}`, 'err');
  }
}

function renderBindings() {
  const clients = state.bindings?.clients || [];
  $('#bind-client-count').textContent = `${clients.length} 个客户端`;

  if (!state.selectedClientId || !clients.some((c) => c.id === state.selectedClientId)) {
    state.selectedClientId = clients[0]?.id || '';
  }

  const cListEl = $('#bind-clients-list');
  if (!clients.length) {
    cListEl.innerHTML = '<div class="empty-state">暂无客户端，点右上角「+ 新增」或点击「扫描本机 DSH / MemoryCore 会话」。</div>';
  } else {
    cListEl.innerHTML = clients.map((c) => {
      const selected = c.id === state.selectedClientId;
      return `
        <div class="cascade-item ${selected ? 'selected' : ''}" data-client-id="${escapeHtml(c.id)}">
          <div class="cascade-item-top">
            <span class="cascade-item-title">${escapeHtml(c.name)}</span>
            <span class="badge badge-muted">${c.workspaceCount} 工作区 · ${c.sessionCount} 会话</span>
          </div>
          <div class="cascade-item-path">id: ${escapeHtml(c.id)}</div>
          <div class="cascade-item-ctrl">
            <select class="select cascade-select bind-client-model" data-client-id="${escapeHtml(c.id)}" title="设置该客户端默认模型">
              ${buildModelSelectOptions(c.defaultModel, '不覆盖（沿用请求原模型）')}
            </select>
            <select class="select bind-client-mode" data-client-id="${escapeHtml(c.id)}" style="min-width:94px;padding:5px 6px;font-size:11px;" title="何时生效">
              <option value="when-set" ${c.overrideMode !== 'auto-only' ? 'selected' : ''}>配置即生效</option>
              <option value="auto-only" ${c.overrideMode === 'auto-only' ? 'selected' : ''}>仅 auto 生效</option>
            </select>
            <button type="button" class="icon-btn bind-del-client" data-client-id="${escapeHtml(c.id)}" title="删除客户端">✕</button>
          </div>
        </div>
      `;
    }).join('');

    cListEl.querySelectorAll('.cascade-item').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('select, button')) return;
        state.selectedClientId = el.dataset.clientId;
        state.selectedWorkspaceKey = '';
        renderBindings();
      });
    });
    cListEl.querySelectorAll('.bind-client-model').forEach((sel) => {
      sel.addEventListener('change', async () => {
        try {
          const res = await api('/api/bindings/clients', {
            method: 'POST',
            body: { id: sel.dataset.clientId, defaultModel: sel.value },
          });
          state.bindings = res.bindings;
          toast('客户端默认模型已更新', 'ok');
          renderBindings();
        } catch (err) { toast(err.message, 'err'); }
      });
    });
    cListEl.querySelectorAll('.bind-client-mode').forEach((sel) => {
      sel.addEventListener('change', async () => {
        try {
          const res = await api('/api/bindings/clients', {
            method: 'POST',
            body: { id: sel.dataset.clientId, overrideMode: sel.value },
          });
          state.bindings = res.bindings;
          toast('客户端生效策略已更新', 'ok');
          renderBindings();
        } catch (err) { toast(err.message, 'err'); }
      });
    });
    cListEl.querySelectorAll('.bind-del-client').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const cid = btn.dataset.clientId;
        if (!confirm(`确定删除客户端 "${cid}" 及其下的工作区与会话绑定吗？`)) return;
        try {
          const res = await api(`/api/bindings/clients/${encodeURIComponent(cid)}`, { method: 'DELETE' });
          state.bindings = res.bindings;
          toast(`已删除客户端 ${cid}`, 'ok');
          renderBindings();
        } catch (err) { toast(err.message, 'err'); }
      });
    });
  }

  // 第 2 栏：工作区
  const activeClient = clients.find((c) => c.id === state.selectedClientId) || null;
  const wsSearch = ($('#bind-ws-search')?.value || '').trim().toLowerCase();
  const wsAll = activeClient?.workspaces || [];
  const wsFiltered = wsSearch
    ? wsAll.filter((w) => w.name.toLowerCase().includes(wsSearch) || w.key.toLowerCase().includes(wsSearch))
    : wsAll;

  $('#bind-ws-subtitle').textContent = activeClient
    ? `${activeClient.name} · 共 ${wsAll.length} 个工作区`
    : '请先选择客户端';

  if (
    !state.selectedWorkspaceKey
    || !wsAll.some((w) => w.key.toLowerCase() === state.selectedWorkspaceKey.toLowerCase())
  ) {
    state.selectedWorkspaceKey = wsFiltered[0]?.key || wsAll[0]?.key || '';
  }

  const wsListEl = $('#bind-workspaces-list');
  if (!activeClient) {
    wsListEl.innerHTML = '<div class="empty-state">请先在左侧选择客户端</div>';
  } else if (!wsFiltered.length) {
    wsListEl.innerHTML = '<div class="empty-state">暂无工作区。点击上方「🔄 扫描本机 DSH / MemoryCore 会话」或右上角「+ 新增」。</div>';
  } else {
    const clientDefaultLabel = activeClient.defaultModel
      ? `继承客户端（${activeClient.defaultModel}）`
      : '继承客户端（未指定）';

    wsListEl.innerHTML = wsFiltered.map((w) => {
      const selected = w.key.toLowerCase() === state.selectedWorkspaceKey.toLowerCase();
      return `
        <div class="cascade-item ${selected ? 'selected' : ''}" data-ws-key="${escapeHtml(w.key)}">
          <div class="cascade-item-top">
            <span class="cascade-item-title" title="${escapeHtml(w.key)}">${escapeHtml(w.name)}</span>
            <span class="badge badge-muted">${w.sessionCount} 会话</span>
          </div>
          <div class="cascade-item-path">${escapeHtml(w.key)}</div>
          <div class="cascade-item-ctrl">
            <select class="select cascade-select bind-ws-model" data-ws-key="${escapeHtml(w.key)}" title="设置该工作区默认模型">
              ${buildModelSelectOptions(w.defaultModel, clientDefaultLabel)}
            </select>
            <button type="button" class="icon-btn bind-del-ws" data-ws-key="${escapeHtml(w.key)}" title="删除工作区">✕</button>
          </div>
        </div>
      `;
    }).join('');

    wsListEl.querySelectorAll('.cascade-item').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('select, button')) return;
        state.selectedWorkspaceKey = el.dataset.wsKey;
        renderBindings();
      });
    });
    wsListEl.querySelectorAll('.bind-ws-model').forEach((sel) => {
      sel.addEventListener('change', async () => {
        try {
          const res = await api('/api/bindings/workspaces', {
            method: 'POST',
            body: {
              clientId: activeClient.id,
              key: sel.dataset.wsKey,
              defaultModel: sel.value,
            },
          });
          state.bindings = res.bindings;
          toast(
            activeClient.id === 'dsh'
              ? '工作区默认模型已保存（未改动任何 DSH 原文件；QQ 活跃会话将在下条消息自动热切换）'
              : '工作区默认模型已更新，未单独指定的会话已自动跟随',
            'ok',
          );
          renderBindings();
        } catch (err) { toast(err.message, 'err'); }
      });
    });
    wsListEl.querySelectorAll('.bind-del-ws').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.wsKey;
        if (!confirm(`确定移除工作区 "${key}" 及其下会话绑定吗？（不会删除本地真实文件）`)) return;
        try {
          const res = await api('/api/bindings/workspaces', {
            method: 'DELETE',
            body: { clientId: activeClient.id, key },
          });
          state.bindings = res.bindings;
          toast('已移除工作区绑定', 'ok');
          renderBindings();
        } catch (err) { toast(err.message, 'err'); }
      });
    });
  }

  // 第 3 栏：会话
  const activeWs = wsAll.find((w) => w.key.toLowerCase() === state.selectedWorkspaceKey.toLowerCase()) || null;
  const sessSearch = ($('#bind-sess-search')?.value || '').trim().toLowerCase();
  const sessAll = activeWs?.sessions || [];
  const sessFiltered = sessSearch
    ? sessAll.filter((s) => s.title.toLowerCase().includes(sessSearch) || s.sessionKey.toLowerCase().includes(sessSearch))
    : sessAll;

  $('#bind-sess-subtitle').textContent = activeWs
    ? `${activeWs.name} · 共 ${sessAll.length} 个会话`
    : '请先选择工作区';

  const bannerEl = $('#bind-ws-inherit-banner');
  if (activeWs) {
    bannerEl.classList.remove('hidden');
    const wsEffText = activeWs.effectiveModel
      ? `<code>${escapeHtml(activeWs.effectiveModel)}</code>（${activeWs.inheritedFrom === 'workspace' ? '来自工作区设置' : '继承自客户端设置'}）`
      : '未指定（沿用客户端请求原模型）';
    bannerEl.innerHTML = `
      <div>当前工作区生效模型：${wsEffText}</div>
      <span class="muted small">不修改 DSH 会话原文件 · QQ 活跃会话下条消息自动通过官方接口热同步</span>
    `;
  } else {
    bannerEl.classList.add('hidden');
  }

  const sessListEl = $('#bind-sessions-list');
  if (!activeWs) {
    sessListEl.innerHTML = '<div class="empty-state">请先在中间栏选择工作区</div>';
  } else if (!sessFiltered.length) {
    sessListEl.innerHTML = '<div class="empty-state">该工作区下暂无会话记录，可点右上角「+ 新增」或先扫描本机。</div>';
  } else {
    const wsFollowLabel = activeWs.effectiveModel
      ? `跟随工作区（${activeWs.effectiveModel}）`
      : '跟随工作区（未指定）';
    const isDsh = activeClient?.id === 'dsh';
    const aliasIdSet = new Set((state.aliases || []).filter((a) => a.enabled !== false).map((a) => a.id));

    const expectedDshModelFor = (eff) => {
      if (!eff) return '';
      const clean = eff.startsWith('modelhub/') ? eff.slice('modelhub/'.length) : eff;
      return `modelhub/${clean}`;
    };

    const parseSessTs = (v) => {
      if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? v : v * 1000;
      const t = Date.parse(String(v || ''));
      return Number.isFinite(t) ? t : 0;
    };
    const fmtSessTs = (ts) => {
      if (!ts) return '—';
      const d = new Date(ts);
      return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    };

    const qqActiveMap = new Map((state.qqBridgeStatus?.activeSessions || []).map((a) => [a.sessionId, a]));
    const sessOrdered = [...sessFiltered].sort((a, b) => {
      const ca = parseSessTs(a.createdAt || a.updatedAt || a.lastSeenAt);
      const cb = parseSessTs(b.createdAt || b.updatedAt || b.lastSeenAt);
      if (cb !== ca) return cb - ca;
      const na = String(a.title || a.sessionKey || '');
      const nb = String(b.title || b.sessionKey || '');
      const nDiff = na.localeCompare(nb, 'zh-CN');
      if (nDiff !== 0) return nDiff;
      const la = parseSessTs(a.lastSeenAt || a.updatedAt || a.createdAt);
      const lb = parseSessTs(b.lastSeenAt || b.updatedAt || b.createdAt);
      return lb - la;
    });

    const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;
    const recentSess = [];
    const archivedSess = [];
    for (const s of sessOrdered) {
      const lastTs = parseSessTs(s.lastSeenAt || s.updatedAt || s.createdAt);
      if (lastTs > 0 && lastTs < threeDaysAgo) archivedSess.push(s);
      else recentSess.push(s);
    }

    const renderSessCard = (s) => {
      const cTs = parseSessTs(s.createdAt || s.updatedAt || s.lastSeenAt);
      const lTs = parseSessTs(s.lastSeenAt || s.updatedAt || s.createdAt);
      const qqTag = qqActiveMap.get(s.sessionKey);
      const expected = expectedDshModelFor(s.effectiveModel);
      const synced = Boolean(expected && s.clientModel && s.clientModel === expected);
      let clientCurBadge = '<span>DSH 当前：未记录</span>';
      if (synced) {
        clientCurBadge = `<span class="badge badge-ok">✓ 与 DSH 已一致 · ${escapeHtml(s.clientModel)}</span>`;
      } else if (expected && s.clientModel && s.clientModel !== expected) {
        clientCurBadge = `<span class="badge badge-warn">≠ DSH 当前：${escapeHtml(s.clientModel)}</span>`;
      } else if (s.clientModel) {
        clientCurBadge = `<span>DSH 当前：<code>${escapeHtml(s.clientModel)}</code></span>`;
      }

      const clientLabel = `[${String(activeClient?.name || activeClient?.id || 'CLIENT')}]`;
      const pathText = String(s.filePath || s.cwd || activeWs?.path || activeWs?.key || '').trim();
      const arrowHtml = pathText
        ? `<span style="cursor:pointer;margin-right:4px;user-select:none;" title="展开/收起会话路径" onclick="event.stopPropagation();const p=this.parentElement.nextElementSibling;if(p){const o=p.style.display==='none';p.style.display=o?'block':'none';this.textContent=o?'▾':'▸';}">▸</span>`
        : '';
      const pathHtml = pathText
        ? `<div class="cascade-item-path" style="display:none;font-size:11px;font-weight:400;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px;" title="${escapeHtml(pathText)}">${escapeHtml(pathText)}</div>`
        : '';
      return `
        <div class="cascade-item" style="cursor:default;${qqTag ? 'border-color:#60a5fa;background:#eff6ff;' : ''}">
          <div class="cascade-item-top">
            <span style="font-size:13px;font-weight:700;">建 ${fmtSessTs(cTs)} · 活 ${fmtSessTs(lTs)}</span>
            ${inheritBadgeHtml(s.inheritedFrom, s.effectiveModel)}
          </div>
          <div style="font-size:12.5px;margin-top:3px;" title="${escapeHtml(s.title)}">${qqTag ? `<span class="badge badge-primary" style="margin-right:6px;">💬 ${escapeHtml(qqTag.label)}</span>` : ''}${escapeHtml(clientLabel)} ${escapeHtml(s.title)}</div>
          <div class="cascade-item-path" style="font-size:11px;font-weight:400;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px;" title="${escapeHtml(s.sessionKey)}">${arrowHtml}${escapeHtml(s.sessionKey)}</div>
          ${pathHtml}
          <div class="client-cur-row">
            <div>${clientCurBadge}</div>
          </div>
          <div class="cascade-item-ctrl">
            <select class="select cascade-select bind-sess-model" data-sess-key="${escapeHtml(s.sessionKey)}" title="为该会话单独指定模型或跟随工作区">
              ${buildModelSelectOptions(s.defaultModel, wsFollowLabel)}
            </select>
            ${s.defaultModel
              ? `<button type="button" class="btn-chip bind-reset-sess" data-sess-key="${escapeHtml(s.sessionKey)}" title="清除单独指定，恢复按工作区默认">恢复默认</button>`
              : ''}
            <button type="button" class="icon-btn bind-del-sess" data-sess-key="${escapeHtml(s.sessionKey)}" title="移除会话记录">✕</button>
          </div>
        </div>
      `;
    };

    sessListEl.innerHTML = recentSess.map(renderSessCard).join('')
      + (archivedSess.length
        ? `<details class="archived-sessions" style="margin-top:10px;"><summary class="muted" style="cursor:pointer;font-size:12px;padding:6px 4px;user-select:none;">📦 超过 3 天的历史会话（${archivedSess.length}）</summary>${archivedSess.map(renderSessCard).join('')}</details>`
        : '');

    sessListEl.querySelectorAll('.bind-sess-model').forEach((sel) => {
      sel.addEventListener('change', async () => {
        try {
          const res = await api('/api/bindings/sessions', {
            method: 'POST',
            body: {
              clientId: activeClient.id,
              workspaceKey: activeWs.key,
              sessionKey: sel.dataset.sessKey,
              defaultModel: sel.value,
            },
          });
          state.bindings = res.bindings;
          toast(
            sel.value
              ? `会话模型已保存为 ${sel.value}（不改动 DSH 原文件；QQ 活跃会话将在下条消息自动热同步）`
              : '会话已恢复跟随工作区默认',
            'ok',
          );
          renderBindings();
        } catch (err) { toast(err.message, 'err'); }
      });
    });

    sessListEl.querySelectorAll('.bind-reset-sess').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const res = await api('/api/bindings/sessions', {
            method: 'POST',
            body: {
              clientId: activeClient.id,
              workspaceKey: activeWs.key,
              sessionKey: btn.dataset.sessKey,
              defaultModel: '',
            },
          });
          state.bindings = res.bindings;
          toast('会话已恢复按工作区默认（不改动 DSH 原文件）', 'ok');
          renderBindings();
        } catch (err) { toast(err.message, 'err'); }
      });
    });

    sessListEl.querySelectorAll('.bind-del-sess').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const res = await api('/api/bindings/sessions', {
            method: 'DELETE',
            body: {
              clientId: activeClient.id,
              workspaceKey: activeWs.key,
              sessionKey: btn.dataset.sessKey,
            },
          });
          state.bindings = res.bindings;
          toast('已移除会话记录', 'ok');
          renderBindings();
        } catch (err) { toast(err.message, 'err'); }
      });
    });
  }
}

// ==================== TAB 3: 用量账本 ====================
function populateLedgerFilters() {
  const provSel = $('#ledger-provider');
  const curProv = provSel.value;
  provSel.innerHTML = '<option value="">全部供应商</option>'
    + state.providers.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('');
  provSel.value = curProv;
}

async function refreshLedger() {
  const params = new URLSearchParams({
    range: $('#ledger-range').value,
    source: $('#ledger-source').value,
    providerId: $('#ledger-provider').value,
    status: $('#ledger-status').value,
    limit: '100',
  });
  try {
    const data = await api(`/api/ledger?${params.toString()}`);

    // 动态补充来源下拉选项
    const srcSel = $('#ledger-source');
    const curSrc = srcSel.value;
    const sources = new Set((data.bySource || []).map((s) => s.key));
    if (curSrc) sources.add(curSrc);
    srcSel.innerHTML = '<option value="">全部来源</option>'
      + [...sources].sort().map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
    srcSel.value = curSrc;

    renderLedgerKpis(data.summary);
    renderDailyChart(data.byDay || []);
    renderRankList('#rank-source', data.bySource || []);
    renderRankList('#rank-provider', data.byProvider || []);
    renderRankList('#rank-model', data.byModel || []);
    renderLedgerTable(data.recent || [], data.totalMatched || 0);
  } catch (err) {
    toast(`加载账本失败：${err.message}`, 'err');
  }
}

// ==================== TAB 3.5: 上下文治理 (Context Governor) ====================
let govActiveClient = 'all';
let govLastData = null;
let govAutoRefresh = true;
let govAutoTimer = null;

function startGovAutoTimer() {
  if (govAutoTimer) clearInterval(govAutoTimer);
  govAutoTimer = setInterval(() => {
    if (govAutoRefresh && $('#panel-governor')?.classList.contains('active')) {
      refreshGovernor();
    }
  }, 5000);
}

async function refreshGovernor() {
  try {
    const data = await api('/api/governor/stats');
    govLastData = data;
    renderGovernorPanel(data);
  } catch (err) {
    renderGovernorPanel(null);
  }
}

function selectGovClient(src) {
  govActiveClient = src || 'all';
  if (govLastData) renderGovernorPanel(govLastData);
}

function renderGovernorPanel(g) {
  const badge = $('#gov-status-badge');
  const hint = $('#gov-summary-hint');
  const kpis = $('#gov-kpis');
  const clientCard = $('#gov-client-card');
  const clientTabs = $('#gov-client-tabs');
  const backBtn = $('#gov-back-all-btn');
  const list = $('#gov-req-list');
  if (!badge || !kpis || !list) return;

  if (!g || !g.ok) {
    badge.textContent = '未连接';
    badge.className = 'gov-badge gov-badge-off';
    kpis.innerHTML = '';
    list.innerHTML = '<div class="empty-state">无法获取 Context Governor 状态</div>';
    return;
  }

  badge.textContent = g.enabled ? '全局已开启 · 3738 进程内' : '按请求头开启';
  badge.className = `gov-badge ${g.enabled ? 'gov-badge-on' : 'gov-badge-idle'}`;

  const allRecent = g.recent || [];
  const filtered = govActiveClient === 'all'
    ? allRecent
    : allRecent.filter((r) => (r.source || 'unknown') === govActiveClient);

  const bySource = g.bySource || [];
  if (bySource.length > 0) {
    clientCard.style.display = '';
    backBtn.style.display = govActiveClient === 'all' ? 'none' : '';
    clientTabs.innerHTML = [
      `<button type="button" class="gov-client-tab ${govActiveClient === 'all' ? 'active' : ''}" data-gov-src="all">全部 (${fmtNum(allRecent.length)})</button>`,
      ...bySource.map((s) => `<button type="button" class="gov-client-tab ${govActiveClient === s.source ? 'active' : ''}" data-gov-src="${escapeHtml(s.source)}">${escapeHtml(s.source)} · ${fmtNum(s.requests)}次 · 省${s.savedPct}%</button>`),
    ].join('');
    clientTabs.querySelectorAll('[data-gov-src]').forEach((btn) => {
      btn.addEventListener('click', () => selectGovClient(btn.dataset.govSrc));
    });
  } else {
    clientCard.style.display = 'none';
  }

  const origTok = govActiveClient === 'all' ? (g.totalOriginalTokens || 0) : filtered.reduce((a, r) => a + (r.degraded ? 0 : r.originalTokens), 0);
  const govTok = govActiveClient === 'all' ? (g.totalGovernedTokens || 0) : filtered.reduce((a, r) => a + (r.degraded ? 0 : r.governedTokens), 0);
  const savedTok = govActiveClient === 'all' ? (g.totalSavedTokens || 0) : (origTok - govTok);
  const savedPct = origTok > 0 ? Number(((savedTok / origTok) * 100).toFixed(1)) : 0;
  const barPct = Math.max(0, Math.min(100, savedPct));
  const govCount = govActiveClient === 'all' ? (g.governedRequests || 0) : filtered.filter((r) => !r.degraded).length;
  const degCount = govActiveClient === 'all' ? (g.degradedRequests || 0) : filtered.filter((r) => r.degraded).length;
  const toolOps = (g.totalPrunedTools || 0) + (g.totalDedupedTools || 0) + (g.totalSanitizedTools || 0);
  const lastEv = filtered[0] || null;
  const startStr = g.startedAt ? new Date(g.startedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—';

  kpis.innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">累计节省 Token <span class="gov-pill gov-pill-ok">${savedPct}%</span></div>
      <div class="kpi-val gov-val-good">${savedTok >= 0 ? '' : '-'}${fmtNum(Math.abs(savedTok))}</div>
      <div class="gov-progress-track"><div class="gov-progress-fill" style="width:${barPct}%"></div></div>
      <div class="kpi-sub">原 ${fmtNum(origTok)} → 编排后 ${fmtNum(govTok)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">已编排请求</div>
      <div class="kpi-val">${fmtNum(govCount)}</div>
      <div class="kpi-sub">降级直通 ${fmtNum(degCount)} 次 · 启动于 ${escapeHtml(startStr)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">工具降噪 / 冗余裁剪</div>
      <div class="kpi-val">${fmtNum(toolOps)}</div>
      <div class="kpi-sub">去噪 ${fmtNum(g.totalSanitizedTools || 0)} · 去重 ${fmtNum(g.totalDedupedTools || 0)} · 裁剪 ${fmtNum(g.totalPrunedTools || 0)} · 丢弃 ${fmtNum(g.totalDropped || 0)} 条</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">最近一次压缩</div>
      <div class="kpi-val">${lastEv ? `${lastEv.savedTokens >= 0 ? '-' : '+'}${fmtNum(Math.abs(lastEv.savedTokens))}` : '—'}</div>
      <div class="kpi-sub">${lastEv ? `${escapeHtml(lastEv.source)} · ${escapeHtml(lastEv.model)} · 档位 ${escapeHtml(lastEv.budgetLevel)}` : '等待新请求进入…'}</div>
    </div>
  `;

  hint.textContent = `当前视图 ${fmtNum(filtered.length)} 条（最多保留最近 50 轮，仅内存统计，不落盘正文）`;

  if (!filtered.length) {
    list.innerHTML = '<div class="empty-state">还没有经过 3738 上下文治理的请求，在 DSH 或其他客户端发一句消息立刻可见详细对比。</div>';
    return;
  }

  list.innerHTML = filtered.map((r) => {
    const t = r.ts ? new Date(r.ts).toLocaleTimeString('zh-CN', { hour12: false }) : '—';
    const savedCls = r.savedTokens > 0 ? 'gov-saved-pos' : (r.savedTokens < 0 ? 'gov-saved-neg' : 'muted');
    const savedSign = r.savedTokens > 0 ? '省 ' : (r.savedTokens < 0 ? '增 ' : '');
    const statusHtml = r.degraded
      ? '<span class="gov-pill gov-pill-warn">降级直通</span>'
      : '<span class="gov-pill gov-pill-ok">已治理</span>';
    return `
      <div class="gov-req-item">
        <div class="gov-req-top">
          <div class="gov-req-meta">
            <span class="gov-req-time num-cell">${escapeHtml(t)}</span>
            <span class="gov-src-tag">${escapeHtml(r.source || 'unknown')}</span>
            <code class="gov-model-tag">${escapeHtml(r.model || '-')}</code>
            <span class="gov-level-tag">档位: ${escapeHtml(r.budgetLevel || 'none')}</span>
            ${statusHtml}
          </div>
          <div class="gov-req-tokens num-cell">
            <span class="muted">${fmtNum(r.originalTokens)} → ${fmtNum(r.governedTokens)} tok</span>
            <strong class="${savedCls}">${savedSign}${fmtNum(Math.abs(r.savedTokens || 0))} (${r.savedPct || 0}%)</strong>
          </div>
        </div>
        <div class="gov-req-breakdown">
          <span>静态前缀 <b>${fmtNum(r.prefixCount || 0)}</b></span>
          <span>保留消息 <b>${fmtNum(r.keptCount || 0)}</b></span>
          <span>丢弃旧消息 <b>${fmtNum(r.dropped || 0)}</b></span>
          <span>工具去噪 <b>${fmtNum(r.sanitizedTools || 0)}</b></span>
          <span>工具去重 <b>${fmtNum(r.dedupedTools || 0)}</b></span>
          <span>工具裁剪 <b>${fmtNum(r.prunedTools || 0)}</b></span>
          ${r.maxTotalTokens ? `<span>硬预算 <b>${fmtNum(r.maxTotalTokens)}</b></span>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

function renderLedgerKpis(s) {
  $('#ledger-kpis').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">总请求 / 成功率</div>
      <div class="kpi-val">${fmtNum(s.requests)}</div>
      <div class="kpi-sub">成功 ${fmtNum(s.okRequests)} · 失败 ${fmtNum(s.errorRequests)} · 成功率 ${s.successRate}%</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">总 Token 消耗</div>
      <div class="kpi-val">${fmtNum(s.totalTokens)}</div>
      <div class="kpi-sub">输入 ${fmtNum(s.promptTokens)} · 输出 ${fmtNum(s.completionTokens)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">平均延迟 / 首字 TTFT</div>
      <div class="kpi-val">${fmtMs(s.avgLatencyMs)}</div>
      <div class="kpi-sub">平均流式 TTFT：${fmtMs(s.avgTtftMs)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">自动主备切换</div>
      <div class="kpi-val">${fmtNum(s.fallbackRequests)}</div>
      <div class="kpi-sub">由主路线故障自动容灾切换的请求次数</div>
    </div>
  `;
}

function renderDailyChart(byDay) {
  const wrap = $('#daily-chart');
  if (!byDay.length) {
    $('#trend-subtitle').textContent = '暂无数据';
    wrap.innerHTML = '<div class="empty-state" style="width:100%">当前时间范围内暂无请求记录</div>';
    return;
  }
  const days = byDay.slice(-14);
  const maxVal = Math.max(1, ...days.map((d) => d.totalTokens || d.requests));
  const useTokens = days.some((d) => d.totalTokens > 0);
  $('#trend-subtitle').textContent = useTokens ? '按日 Token 总量（近 14 天）' : '按日请求次数';

  const w = 520;
  const h = 156;
  const barGap = 8;
  const barW = Math.max(14, Math.floor((w - 20) / days.length) - barGap);

  const bars = days.map((d, i) => {
    const val = useTokens ? d.totalTokens : d.requests;
    const bh = Math.max(4, Math.round((val / maxVal) * (h - 38)));
    const x = 10 + i * (barW + barGap);
    const y = h - 24 - bh;
    const label = d.key.slice(5);
    return `
      <g>
        <title>${d.key}: ${fmtNum(d.requests)} 次请求 / ${fmtNum(d.totalTokens)} tokens</title>
        <rect x="${x}" y="${y}" width="${barW}" height="${bh}" rx="4" fill="#2563eb" opacity="0.86"></rect>
        <text x="${x + barW / 2}" y="${h - 8}" text-anchor="middle" font-size="10" fill="#64748b">${escapeHtml(label)}</text>
      </g>
    `;
  }).join('');

  wrap.innerHTML = `<svg viewBox="0 0 ${Math.max(w, 20 + days.length * (barW + barGap))} ${h}" width="100%" height="${h}">${bars}</svg>`;
}

function renderRankList(sel, items) {
  const el = $(sel);
  if (!items.length) {
    el.innerHTML = '<div class="empty-state">暂无数据</div>';
    return;
  }
  const max = Math.max(1, ...items.map((x) => x.totalTokens || x.requests));
  el.innerHTML = items.slice(0, 8).map((it) => {
    const metric = it.totalTokens || it.requests;
    const pct = Math.max(4, Math.round((metric / max) * 100));
    return `
      <div>
        <div class="rank-item-head">
          <strong>${escapeHtml(it.label)}</strong>
          <span class="muted small">${fmtNum(it.requests)} 次 · ${fmtNum(it.totalTokens)} tok · ${fmtMs(it.avgLatencyMs)}</span>
        </div>
        <div class="rank-bar-bg"><div class="rank-bar-fill" style="width:${pct}%"></div></div>
      </div>
    `;
  }).join('');
}

function renderLedgerTable(rows, total) {
  $('#ledger-count-hint').textContent = `共匹配 ${fmtNum(total)} 条`;
  const tbody = $('#ledger-tbody');
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty-state">暂无请求记录，发起一次模型调用后将自动出现在这里。</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map((r) => {
    const timeShort = String(r.ts || '').replace('T', ' ').slice(5, 19);
    const usageTag = r.usageSource === 'estimated' ? ' <span class="muted small">(估)</span>' : '';
    const fbTag = r.fallbackUsed ? ' <span class="badge badge-warn">切备</span>' : '';
    const maskTag = r.maskedCount > 0 ? ` <span class="badge badge-ok" title="本地脱敏并在回包时自动还原">🛡️×${r.maskedCount}</span>` : '';
    const protoTag = r.endpoint === '/v1/messages' ? ' <span class="badge badge-muted" title="Anthropic Messages 协议桥接">Anthropic</span>' : '';
    return `
      <tr>
        <td class="mono-inline">${escapeHtml(timeShort)}</td>
        <td><span class="badge badge-primary">${escapeHtml(r.source || 'unknown')}</span>${protoTag}</td>
        <td><code>${escapeHtml(r.requestedModel || '-')}</code></td>
        <td>${escapeHtml(r.providerId || '-')}/${escapeHtml(r.upstreamModel || '-')}${fbTag}${maskTag}</td>
        <td>${r.stream ? 'SSE 流' : '非流式'}</td>
        <td class="mono-inline">${r.ttftMs != null ? `${fmtMs(r.ttftMs)} / ` : ''}${fmtMs(r.latencyMs)}</td>
        <td class="mono-inline">${fmtNum(r.promptTokens)} / ${fmtNum(r.completionTokens)} / <strong>${fmtNum(r.totalTokens)}</strong>${usageTag}</td>
        <td>
          ${r.ok
            ? `<span class="badge badge-ok">${r.status || 200}</span>`
            : `<span class="badge badge-danger" title="${escapeHtml(r.error || '')}">${r.status || 'ERR'}</span>`}
        </td>
      </tr>
    `;
  }).join('');
}

// ==================== TAB 4: 多端接入指南 ====================
function renderConnect() {
  const gw = state.health?.gatewayUrl || 'http://127.0.0.1:3738/v1';
  const anthBase = state.health?.anthropicBaseUrl || gw.replace(/\/v1\/?$/, '');
  const aliasIds = state.aliases.filter((a) => a.enabled !== false).map((a) => a.id);
  const firstAlias = aliasIds[0] || 'chat-fast';

  const cards = [
    {
      title: 'Claude Code / Anthropic SDK（/v1/messages 协议桥接）',
      desc: '直接将 Claude Code 指向 ModelHub，底层自动双向转译为 OpenAI 协议，无缝跑 DeepSeek / GLM / Gemini / Ollama 及主备容灾与隐私脱敏。',
      code: `# PowerShell\n$env:ANTHROPIC_BASE_URL="${anthBase}"\n$env:ANTHROPIC_AUTH_TOKEN="mh-claude-code"\nclaude --model ${firstAlias}\n\n# Bash / Zsh\nANTHROPIC_BASE_URL=${anthBase} ANTHROPIC_AUTH_TOKEN=mh-claude-code claude --model ${firstAlias}`,
    },
    {
      title: 'MemoryCore Studio（http://127.0.0.1:3737）',
      desc: '直接作为单个 OpenAI 兼容 Provider 接入，或点击 MemoryCore Studio 内的「一键接入 ModelHub」。',
      code: `Base URL: ${gw}\nAPI Key:  mh-memorycore-studio\n对话模型:  ${firstAlias}\n抽取模型:  extract-cheap`,
    },
    {
      title: 'Cursor / OpenAI 兼容 IDE',
      desc: '在 Models → OpenAI API Key 处填入来源标记 Key，Override OpenAI Base URL 填入本机网关。',
      code: `OpenAI Base URL: ${gw}\nAPI Key:         mh-cursor\nCustom Models:   ${aliasIds.join(', ') || 'chat-fast, chat-pro'}`,
    },
    {
      title: 'DSH / 本地代理脚本',
      desc: '统一指向本地网关，用 mh-dsh 区分来源统计，随时在 ModelHub 后台无感切换真实模型或中转。',
      code: `OPENAI_BASE_URL=${gw}\nOPENAI_API_KEY=mh-dsh\nMODEL=${firstAlias}`,
    },
    {
      title: 'curl / Python / Node 快速验证',
      desc: '支持标准 OpenAI SDK，可通过 X-ModelHub-Source 请求头或 mh-<来源> Key 精确打标。',
      code: `curl ${gw}/chat/completions \\\n  -H "Content-Type: application/json" \\\n  -H "Authorization: Bearer mh-curl-test" \\\n  -d '{"model":"${firstAlias}","messages":[{"role":"user","content":"你好"}]}'`,
    },
    {
      title: '🤖 分享给别人 · 让 AI 一键部署 ModelHub',
      desc: '把这段话发给朋友，粘贴给任意带终端权限的 AI Agent 即可自动克隆、跑测试并在本机拉起 ModelHub。',
      code: `请克隆 https://github.com/Hatsuki009/ModelHub.git 到本地（纯 Node.js >= 18 零依赖，无需 npm install），跑通 npm test 后在后台启动到 http://127.0.0.1:3738 并验证 /api/health 可用，Windows 顺手跑一下 scripts/create-shortcut.ps1 建个桌面快捷方式，完成后告诉我怎么访问和接入。`,
    },
  ];

  $('#connect-grid').innerHTML = cards.map((c, idx) => `
    <div class="card">
      <div class="card-title-row">
        <h3>${escapeHtml(c.title)}</h3>
        <button class="btn-chip copy-code-btn" data-idx="${idx}" type="button">复制配置</button>
      </div>
      <p class="muted small" style="margin:6px 0 0">${escapeHtml(c.desc)}</p>
      <pre class="code-block">${escapeHtml(c.code)}</pre>
    </div>
  `).join('');

  $('#connect-grid').querySelectorAll('.copy-code-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      copyText(cards[Number(btn.dataset.idx)].code, '配置片段已复制');
    });
  });
}

// ==================== TAB 5: 设置 ====================
function renderSettings() {
  const s = state.settings || {};
  $('#set-enableFailover').checked = s.enableFailover !== false;
  $('#set-includeUsageOnStream').checked = s.includeUsageOnStream !== false;
  $('#set-exposeProviderModels').checked = s.exposeProviderModels !== false;
  $('#set-defaultTimeoutMs').value = s.defaultTimeoutMs || 90000;
  $('#set-probeTimeoutMs').value = s.probeTimeoutMs || 12000;
  $('#set-failoverStatuses').value = (s.failoverStatuses || [408, 429, 500, 502, 503, 504]).join(',');
  $('#set-requireLocalToken').checked = Boolean(s.requireLocalToken);

  const tokens = s.localTokens || [];
  const listEl = $('#tokens-list');
  if (!tokens.length) {
    listEl.innerHTML = '<div class="empty-state">暂未创建专用本地令牌（默认本机免鉴权，可用 mh-来源 名直接调用）。</div>';
  } else {
    listEl.innerHTML = tokens.map((t, idx) => `
      <div class="token-item">
        <div>
          <strong>${escapeHtml(t.label)}</strong>
          <code style="margin-left:8px">${escapeHtml(t.tokenMasked)}</code>
        </div>
        <button class="btn btn-danger-outline btn-sm del-token-btn" data-idx="${idx}" type="button">删除</button>
      </div>
    `).join('');

    listEl.querySelectorAll('.del-token-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/settings/tokens/${btn.dataset.idx}`, { method: 'DELETE' });
          toast('令牌已移除', 'ok');
          await refreshAll();
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    });
  }

  renderSecurityAndPrivacy();
}

function renderSecurityAndPrivacy() {
  const s = state.settings || {};
  const v = state.vault || {};
  const auth = s.adminAuth || {};

  // 1. 加密保险库状态
  const vaultBadge = $('#vault-status-badge');
  const vaultDesc = $('#vault-status-desc');
  if (vaultBadge) {
    const protLabel = v.protection === 'dpapi'
      ? 'AES-256-GCM · DPAPI'
      : (v.protection === 'env' ? 'AES-256-GCM · ENV' : 'AES-256-GCM · 0600');
    vaultBadge.textContent = `● ${protLabel}`;
    vaultBadge.className = 'badge badge-ok';
  }
  if (vaultDesc && v.protection) {
    const protExplain = v.protection === 'dpapi'
      ? '主密钥已由当前 Windows 用户 DPAPI 封存，其他用户无法读取。'
      : (v.protection === 'env'
          ? '主密钥由环境变量 MODELHUB_MASTER_KEY 提供。'
          : '主密钥与密文文件已收紧为仅当前用户可读写（0600）。');
    vaultDesc.innerHTML = `所有供应商 API Key 与本地访问令牌均使用 <strong>AES-256-GCM</strong> 静态加密落盘；${escapeHtml(protExplain)}开启本地主密码后，打开管理台与管理 API 需输入密码解锁（不影响本机 <code>/v1/*</code> 模型转发）。`;
  }

  // 2. 本地主密码管理面板
  const authBody = $('#admin-auth-body');
  if (authBody) {
    if (!auth.enabled) {
      authBody.innerHTML = `
        <div class="probe-result" style="margin:0;">当前状态：<strong>未启用主密码</strong>（本机浏览器可直接打开管理台）。设置一个易记的主密码即可锁住管理台。</div>
        <div class="form-row-2">
          <label class="field">
            <span>设置主密码 <small class="muted">（至少 4 位）</small></span>
            <input type="password" class="input" id="auth-setup-pw1" autocomplete="new-password" placeholder="输入主密码..." />
          </label>
          <label class="field">
            <span>确认主密码</span>
            <input type="password" class="input" id="auth-setup-pw2" autocomplete="new-password" placeholder="再次输入确认..." />
          </label>
        </div>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
          <button type="button" class="btn btn-primary btn-sm" id="btn-auth-setup">🔐 开启主密码保护</button>
          <span class="muted small">忘记密码时，可编辑本地 <code>data/settings.json</code> 将 <code>adminAuth.enabled</code> 改为 <code>false</code> 恢复。</span>
        </div>
      `;
      $('#btn-auth-setup')?.addEventListener('click', async () => {
        const p1 = $('#auth-setup-pw1').value;
        const p2 = $('#auth-setup-pw2').value;
        if (!p1 || p1.length < 4) return toast('主密码长度至少 4 位', 'err');
        if (p1 !== p2) return toast('两次输入的密码不一致', 'err');
        try {
          await api('/api/auth/setup', { method: 'POST', body: { password: p1 } });
          toast('本地主密码保护已开启', 'ok');
          await refreshAll();
        } catch (err) { toast(err.message, 'err'); }
      });
    } else {
      authBody.innerHTML = `
        <div class="probe-result ok" style="margin:0;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <span><strong>✓ 主密码保护已开启</strong>（HttpOnly 会话 Cookie · 连续错 5 次锁定 30 秒）</span>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-auth-lock-now">🔒 立即锁定</button>
        </div>
        <div class="form-row-2">
          <label class="field">
            <span>当前主密码</span>
            <input type="password" class="input" id="auth-cur-pw" autocomplete="current-password" placeholder="输入当前密码..." />
          </label>
          <label class="field">
            <span>新主密码 <small class="muted">（修改时填写）</small></span>
            <input type="password" class="input" id="auth-new-pw" autocomplete="new-password" placeholder="至少 4 位新密码..." />
          </label>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn btn-primary btn-sm" id="btn-auth-change">修改主密码</button>
          <button type="button" class="btn btn-danger-outline btn-sm" id="btn-auth-disable">关闭密码保护</button>
        </div>
      `;
      $('#btn-auth-lock-now')?.addEventListener('click', lockAdminNow);
      $('#btn-auth-change')?.addEventListener('click', async () => {
        const currentPassword = $('#auth-cur-pw').value;
        const newPassword = $('#auth-new-pw').value;
        if (!currentPassword) return toast('请先输入当前主密码', 'err');
        if (!newPassword || newPassword.length < 4) return toast('新密码长度至少 4 位', 'err');
        try {
          await api('/api/auth/change-password', { method: 'POST', body: { currentPassword, newPassword } });
          toast('主密码已更新', 'ok');
          await refreshAll();
        } catch (err) { toast(err.message, 'err'); }
      });
      $('#btn-auth-disable')?.addEventListener('click', async () => {
        const currentPassword = $('#auth-cur-pw').value;
        if (!currentPassword) return toast('请先在上方输入当前主密码以确认关闭', 'err');
        if (!confirm('确定关闭本地主密码登录保护吗？（静态 AES-256-GCM 加密仍会保持开启）')) return;
        try {
          await api('/api/auth/disable', { method: 'POST', body: { currentPassword } });
          toast('已关闭主密码登录保护', 'ok');
          await refreshAll();
        } catch (err) { toast(err.message, 'err'); }
      });
    }
  }

  // 3. 本地隐私脱敏与还原面板
  const pm = s.privacyMask || {};
  const pmBadge = $('#privacy-status-badge');
  if (pmBadge) {
    pmBadge.textContent = pm.enabled ? '● 已开启' : '未开启';
    pmBadge.className = `badge ${pm.enabled ? 'badge-ok' : 'badge-muted'}`;
  }
  if ($('#pm-enabled')) $('#pm-enabled').checked = Boolean(pm.enabled);
  if ($('#pm-apiKeys')) $('#pm-apiKeys').checked = pm.maskApiKeys !== false;
  if ($('#pm-privateKeys')) $('#pm-privateKeys').checked = pm.maskPrivateKeys !== false;
  if ($('#pm-credentials')) $('#pm-credentials').checked = pm.maskCredentials !== false;
  if ($('#pm-emails')) $('#pm-emails').checked = Boolean(pm.maskEmails);
  if ($('#pm-phones')) $('#pm-phones').checked = Boolean(pm.maskPhones);
}

async function lockAdminNow() {
  try {
    await api('/api/auth/logout', { method: 'POST', body: {} });
  } catch { /* ignore */ }
  state.auth = { enabled: true, authenticated: false };
  showAuthGate();
}

async function refreshAutostartStatus() {
  try {
    state.autostartStatus = await api('/api/autostart/status');
    renderAutostartCard();
  } catch (err) {
    $('#autostart-body').innerHTML = `<div class="empty-state" style="color:var(--danger)">加载失败：${escapeHtml(err.message)}</div>`;
  }
}

function renderAutostartCard() {
  const body = $('#autostart-body');
  const st = state.autostartStatus;
  if (!st) return;

  const boot = st.boot || {};
  const comp = st.companionShell || {};
  const br = st.bridgeCompanion || {};
  const brBadges = (br.scripts || [])
    .map((s) => `<span class="badge ${s.hooked ? 'badge-ok' : 'badge-muted'}">${escapeHtml(s.name)}: ${s.hooked ? '已挂钩' : '未挂钩'}</span>`)
    .join(' ');

  body.innerHTML = `
    <div class="switch-row" style="cursor:default;">
      <div>
        <strong>1. 系统开机静默自启</strong>
        <span class="badge ${boot.enabled ? 'badge-ok' : 'badge-muted'}" style="margin-left:8px;">${boot.enabled ? '● 已开启' : '未开启'}</span>
        <div class="muted small" style="margin-top:2px;">无黑框后台常驻运行，目标文件：<code>${escapeHtml(boot.filePath || '')}</code></div>
      </div>
      <button type="button" class="btn ${boot.enabled ? 'btn-danger-outline' : 'btn-primary'} btn-sm" id="btn-toggle-boot">
        ${boot.enabled ? '关闭开机自启' : '开启开机自启'}
      </button>
    </div>

    <div class="switch-row" style="cursor:default;flex-direction:column;align-items:stretch;gap:8px;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
        <div>
          <strong>2. 终端 CLI 伴随启动（Codex / DSH / Claude 等）</strong>
          <span class="badge ${comp.enabled ? 'badge-ok' : 'badge-muted'}" style="margin-left:8px;">${comp.enabled ? '● 已安装' : '未安装'}</span>
          <div class="muted small" style="margin-top:2px;">在 PowerShell / Shell Profile 注入可无痕卸载的标记块；运行以下任一命令时自动静默确保 ModelHub 在线（新开终端生效）</div>
        </div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn btn-primary btn-sm" id="btn-install-comp">${comp.enabled ? '更新伴随命令' : '安装伴随钩子'}</button>
          ${comp.enabled ? '<button type="button" class="btn btn-danger-outline btn-sm" id="btn-uninstall-comp">卸载钩子</button>' : ''}
        </div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <span class="small muted">伴随命令（逗号分隔）：</span>
        <input type="text" class="input mono-input" id="comp-commands-input" style="max-width:340px;" value="${escapeHtml((comp.commands || ['dsh', 'codex', 'claude']).join(', '))}" placeholder="dsh, codex, claude" />
        <span class="small muted">也可手动用包装器：<code>node scripts/with-modelhub.mjs codex</code></span>
      </div>
    </div>

    ${br.found ? `
      <div class="switch-row" style="cursor:default;">
        <div>
          <strong>3. DSH / QQ-Bridge 启动脚本伴随挂钩</strong>
          <span style="margin-left:8px;">${brBadges}</span>
          <div class="muted small" style="margin-top:2px;">点击桌面 DSH / QQ-Bridge 图标启动时，0 延迟静默顺带拉起 ModelHub（写前自动备份，可一键无痕卸载）</div>
        </div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn ${br.enabled ? 'btn-secondary' : 'btn-primary'} btn-sm" id="btn-install-bridge-comp">${br.enabled ? '刷新挂钩' : '一键接入伴随'}</button>
          ${br.enabled || br.partial ? '<button type="button" class="btn btn-danger-outline btn-sm" id="btn-uninstall-bridge-comp">移除挂钩</button>' : ''}
        </div>
      </div>
    ` : ''}
  `;

  $('#btn-toggle-boot')?.addEventListener('click', async () => {
    try {
      state.autostartStatus = await api('/api/autostart/boot', {
        method: 'POST',
        body: { enabled: !boot.enabled },
      });
      renderAutostartCard();
      toast(!boot.enabled ? '已开启系统开机静默自启' : '已关闭开机自启', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });

  $('#btn-install-comp')?.addEventListener('click', async () => {
    const raw = $('#comp-commands-input').value;
    const commands = raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    try {
      state.autostartStatus = await api('/api/autostart/companion', {
        method: 'POST',
        body: { enabled: true, commands },
      });
      renderAutostartCard();
      toast(`已为 ${commands.join(', ')} 安装伴随启动钩子（新开终端即可生效）`, 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });

  $('#btn-uninstall-comp')?.addEventListener('click', async () => {
    try {
      state.autostartStatus = await api('/api/autostart/companion', {
        method: 'POST',
        body: { enabled: false },
      });
      renderAutostartCard();
      toast('已干净卸载 Shell 伴随启动钩子', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });

  $('#btn-install-bridge-comp')?.addEventListener('click', async () => {
    try {
      state.autostartStatus = await api('/api/autostart/bridge', {
        method: 'POST',
        body: { enabled: true },
      });
      renderAutostartCard();
      toast('已将 ModelHub 静默伴随启动接入 DSH / QQ-Bridge 启动脚本', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });

  $('#btn-uninstall-bridge-comp')?.addEventListener('click', async () => {
    try {
      state.autostartStatus = await api('/api/autostart/bridge', {
        method: 'POST',
        body: { enabled: false },
      });
      renderAutostartCard();
      toast('已从 DSH / QQ-Bridge 启动脚本移除伴随挂钩', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });
}

// ==================== 事件绑定 ====================
function bindEvents() {
  // 标签切换
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
      tab.classList.add('active');
      $(`#panel-${tab.dataset.tab}`).classList.add('active');
      if (tab.dataset.tab === 'ledger') refreshLedger();
      if (tab.dataset.tab === 'governor') {
        refreshGovernor();
        startGovAutoTimer();
      }
      if (tab.dataset.tab === 'bindings') autoSyncBindingsOnOpen(true);
      if (tab.dataset.tab === 'settings') refreshAutostartStatus();
    });
  });

  $('#copy-gateway-btn').addEventListener('click', () => {
    copyText(state.health?.gatewayUrl || 'http://127.0.0.1:3738/v1', '本地网关地址已复制');
  });

  $('#global-refresh-btn').addEventListener('click', async () => {
    await refreshAll();
    if ($('#panel-ledger').classList.contains('active')) await refreshLedger();
    if ($('#panel-governor')?.classList.contains('active')) await refreshGovernor();
    toast('已刷新', 'ok');
  });

  // 安全退出 / 重启前在途检测弹窗
  let powerPollTimer = null;
  function stopPowerPoll() {
    if (powerPollTimer) {
      clearInterval(powerPollTimer);
      powerPollTimer = null;
    }
  }
  function closePowerModal() {
    stopPowerPoll();
    $('#power-modal').classList.add('hidden');
  }
  async function checkPowerIdle() {
    const box = $('#power-check-box');
    const listEl = $('#power-inflight-list');
    const restartBtn = $('#power-restart-btn');
    const shutdownBtn = $('#power-shutdown-btn');
    try {
      const h = await api('/api/health');
      const count = Number(h.inFlightCount || 0);
      const items = Array.isArray(h.inFlight) ? h.inFlight : [];
      if (count === 0) {
        box.className = 'probe-result ok';
        box.innerHTML = '<strong>✓ 检测通过</strong>：当前没有任何正在进行的模型请求，可以安全重启或退出。';
        listEl.innerHTML = '';
        restartBtn.disabled = false;
        shutdownBtn.disabled = false;
      } else {
        box.className = 'probe-result err';
        box.innerHTML = `<strong>⚠️ 检测到 ${count} 个进行中的模型请求</strong>，已锁定退出/重启按钮以防打断任务（每 1.5 秒自动重新检测，空闲后自动解锁）：`;
        listEl.innerHTML = items.map((it) => {
          const sessLabel = it.sessionTitle
            ? `${it.sessionTitle} (${it.session})`
            : (it.session || '未上报会话 ID');
          const wsLabel = it.workspace ? `工作区：${it.workspace}` : '';
          return `
            <div class="token-item" style="align-items:flex-start;">
              <div>
                <div>
                  <strong>程序：</strong><span class="badge badge-primary">${escapeHtml(it.source || 'unknown')}</span>
                  <code style="margin-left:6px">${escapeHtml(it.model || '-')}</code>
                  <span class="muted small" style="margin-left:6px">${it.stream ? 'SSE流式' : '非流式'}</span>
                </div>
                <div class="muted small" style="margin-top:4px;word-break:break-all;">
                  会话：<code>${escapeHtml(sessLabel)}</code>${wsLabel ? ` · ${escapeHtml(wsLabel)}` : ''}
                </div>
              </div>
              <span class="mono-inline small">${fmtMs(it.elapsedMs)}</span>
            </div>
          `;
        }).join('');
        restartBtn.disabled = true;
        shutdownBtn.disabled = true;
      }
    } catch (err) {
      box.className = 'probe-result err';
      box.textContent = `无法连接网关检测状态：${err.message}`;
      listEl.innerHTML = '';
      restartBtn.disabled = true;
      shutdownBtn.disabled = true;
    }
  }

  $('#safe-power-btn')?.addEventListener('click', () => {
    $('#power-modal').classList.remove('hidden');
    checkPowerIdle();
    stopPowerPoll();
    powerPollTimer = setInterval(checkPowerIdle, 1500);
  });
  $('#power-close-btn')?.addEventListener('click', closePowerModal);
  $('#power-cancel-btn')?.addEventListener('click', closePowerModal);
  $('#power-recheck-btn')?.addEventListener('click', checkPowerIdle);

  $('#power-restart-btn')?.addEventListener('click', async () => {
    stopPowerPoll();
    const btn = $('#power-restart-btn');
    btn.disabled = true;
    $('#power-shutdown-btn').disabled = true;
    $('#power-check-box').className = 'probe-result';
    $('#power-check-box').textContent = '检测通过，正在安全重启 ModelHub，请稍候...';
    try {
      await api('/api/admin/restart', { method: 'POST', body: {} });
      toast('正在重启 ModelHub，稍后自动恢复连接...', 'ok');
      // 轮询等待新服务就绪后自动刷新页面
      for (let i = 0; i < 30; i += 1) {
        await new Promise((r) => setTimeout(r, 400));
        try {
          const r = await fetch('/api/health', { signal: AbortSignal.timeout(1000) });
          if (r.ok) {
            closePowerModal();
            await refreshAll();
            toast('ModelHub 已安全重启并恢复在线', 'ok');
            return;
          }
        } catch { /* 等待重启完成 */ }
      }
      $('#power-check-box').textContent = '重启耗时较长，请稍后手动刷新页面。';
    } catch (err) {
      toast(`安全重启被拦截：${err.message}`, 'err');
      checkPowerIdle();
      powerPollTimer = setInterval(checkPowerIdle, 1500);
    }
  });

  $('#power-shutdown-btn')?.addEventListener('click', async () => {
    stopPowerPoll();
    try {
      await api('/api/admin/shutdown', { method: 'POST', body: { mode: 'check' } });
      $('#power-check-box').className = 'probe-result ok';
      $('#power-check-box').textContent = '✓ ModelHub 已安全退出。你可以关闭此页面，随时可通过桌面快捷方式重新启动。';
      $('#power-restart-btn').disabled = true;
      $('#power-shutdown-btn').disabled = true;
      $('#health-badge').textContent = '● 已停止';
      $('#health-badge').className = 'badge badge-muted';
      toast('ModelHub 已安全退出', 'ok');
    } catch (err) {
      toast(`安全退出被拦截：${err.message}`, 'err');
      checkPowerIdle();
      powerPollTimer = setInterval(checkPowerIdle, 1500);
    }
  });

  // 供应商相关
  $('#import-dsh-btn').addEventListener('click', openDshModal);
  $('#dsh-modal-close').addEventListener('click', closeDshModal);
  $('#dsh-cancel-btn').addEventListener('click', closeDshModal);
  $('#dsh-rescan-btn').addEventListener('click', () => runDshScan(true));
  $('#dsh-profile-select').addEventListener('change', () => runDshScan(true));
  $('#dsh-sel-withkey').addEventListener('click', () => {
    state.dshSelected = new Set((state.dshScan?.items || []).filter((x) => x.hasKey).map((x) => x.id));
    renderDshScanItems();
  });
  $('#dsh-sel-all').addEventListener('click', () => {
    state.dshSelected = new Set((state.dshScan?.items || []).map((x) => x.id));
    renderDshScanItems();
  });
  $('#dsh-sel-none').addEventListener('click', () => {
    state.dshSelected = new Set();
    renderDshScanItems();
  });
  $('#dsh-apply-btn').addEventListener('click', async () => {
    const selectedIds = [...state.dshSelected];
    if (!selectedIds.length) return;
    const btn = $('#dsh-apply-btn');
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '导入中...';
    try {
      const res = await api('/api/import/dsh/apply', {
        method: 'POST',
        body: {
          dshDir: $('#dsh-dir-input').value.trim() || undefined,
          profile: $('#dsh-profile-select').value || '__all__',
          selectedIds,
          overwriteExisting: $('#dsh-opt-overwrite').checked,
          enableImported: $('#dsh-opt-enable').checked,
        },
      });
      closeDshModal();
      toast(`导入完成：新增 ${res.imported.length} 项、更新 ${res.updated.length} 项${res.skipped.length ? `、跳过 ${res.skipped.length} 项` : ''}`, 'ok');
      await refreshAll();
    } catch (err) {
      toast(`导入失败：${err.message}`, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });

  $('#add-provider-btn').addEventListener('click', () => openProviderModal(null));
  $('#provider-modal-close').addEventListener('click', closeProviderModal);
  $('#pf-cancel-btn').addEventListener('click', closeProviderModal);

  $('#probe-all-btn').addEventListener('click', async () => {
    const enabled = state.providers.filter((p) => p.enabled);
    if (!enabled.length) return toast('当前没有已启用的供应商', 'err');
    const btn = $('#probe-all-btn');
    btn.disabled = true;
    btn.textContent = '测速中...';
    try {
      await Promise.all(enabled.map(async (p) => {
        const res = await api(`/api/providers/${encodeURIComponent(p.id)}/probe`, {
          method: 'POST',
          body: { mode: 'auto', saveModels: false },
        });
        state.probeCache[p.id] = res.probe;
      }));
      renderProviders();
      toast(`已完成 ${enabled.length} 个供应商连通测速`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '⚡ 一键测速全部启用项';
    }
  });

  document.querySelectorAll('#provider-templates .btn-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tpl = TEMPLATES[btn.dataset.tpl];
      if (!tpl) return;
      $('#pf-id').value = tpl.id;
      $('#pf-name').value = tpl.name;
      $('#pf-baseUrl').value = tpl.baseUrl;
      $('#pf-models').value = (tpl.models || []).join('\n');
      $('#pf-note').value = tpl.note || '';
      if (tpl.apiKey) $('#pf-apiKey').value = tpl.apiKey;
    });
  });

  $('#pf-probe-btn').addEventListener('click', async () => {
    const box = $('#pf-probe-output');
    box.classList.remove('hidden');
    box.textContent = '正在探测上游连通与拉取模型...';
    try {
      let extraHeaders = {};
      const ehRaw = $('#pf-extraHeaders').value.trim();
      if (ehRaw) extraHeaders = JSON.parse(ehRaw);
      const res = await api('/api/providers/probe-draft', {
        method: 'POST',
        body: {
          id: state.editingProviderId || $('#pf-id').value.trim(),
          baseUrl: $('#pf-baseUrl').value.trim(),
          apiKey: $('#pf-apiKey').value.trim(),
          extraHeaders,
          models: $('#pf-models').value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean),
          mode: 'auto',
        },
      });
      const pr = res.probe;
      if (pr.ok) {
        if (pr.models?.length) {
          const cur = $('#pf-models').value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
          const merged = [...new Set([...cur, ...pr.models])];
          $('#pf-models').value = merged.join('\n');
        }
        box.textContent = `✓ 连通成功（${pr.mode} · ${fmtMs(pr.latencyMs)}）${pr.models?.length ? `，已自动填入 ${pr.models.length} 个模型` : ''}`;
      } else {
        box.textContent = `✕ 测速失败（${fmtMs(pr.latencyMs)}）：${pr.error}`;
      }
    } catch (err) {
      box.textContent = `✕ 错误：${err.message}`;
    }
  });

  $('#pf-baseUrl').addEventListener('change', () => syncAgyPanelVisibility());
  $('#pf-models').addEventListener('input', () => {
    if (isAgyDraftProvider()) renderAgySlots();
  });
  $('#pf-agy-model').addEventListener('change', () => applyAgyFieldsToExtraHeaders());
  $('#pf-agy-mode').addEventListener('change', () => applyAgyFieldsToExtraHeaders());
  $('#pf-agy-cwd').addEventListener('input', () => applyAgyFieldsToExtraHeaders());
  $('#pf-agy-skipPermissions').addEventListener('change', () => applyAgyFieldsToExtraHeaders());
  $('#pf-agy-refresh-btn').addEventListener('click', () => {
    loadAgyPanelData(state.editingProviderId || $('#pf-id').value.trim(), true);
  });

  $('#provider-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      applyAgyFieldsToExtraHeaders();
      let extraHeaders = {};
      const ehRaw = $('#pf-extraHeaders').value.trim();
      if (ehRaw) extraHeaders = JSON.parse(ehRaw);
      const payload = {
        id: $('#pf-id').value.trim(),
        name: $('#pf-name').value.trim(),
        baseUrl: $('#pf-baseUrl').value.trim(),
        models: $('#pf-models').value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean),
        timeoutMs: Number($('#pf-timeoutMs').value) || 90000,
        note: $('#pf-note').value.trim(),
        extraHeaders,
        enabled: $('#pf-enabled').checked,
        includeUsageOnStream: $('#pf-includeUsage').checked,
      };
      if (isAgyDraftProvider()) {
        payload.protocol = 'agy-cli';
      }
      if ($('#pf-clearKey').checked) {
        payload.clearApiKey = true;
      } else if ($('#pf-apiKey').value.trim()) {
        payload.apiKey = $('#pf-apiKey').value.trim();
      }
      await api('/api/providers', { method: 'POST', body: payload });
      closeProviderModal();
      toast('供应商配置已保存', 'ok');
      await refreshAll();
    } catch (err) {
      toast(`保存失败：${err.message}`, 'err');
    }
  });

  // 逻辑别名相关
  $('#add-alias-btn').addEventListener('click', () => openAliasModal(null));
  $('#alias-modal-close').addEventListener('click', () => $('#alias-modal').classList.add('hidden'));
  $('#af-cancel-btn').addEventListener('click', () => $('#alias-modal').classList.add('hidden'));

  $('#af-add-target-btn').addEventListener('click', () => {
    const firstProv = state.providers[0];
    state.aliasDraftTargets.push({
      providerId: firstProv?.id || '',
      model: firstProv?.models?.[0] || '',
      enabled: true,
    });
    renderAliasTargetsEditor();
  });

  $('#alias-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/aliases', {
        method: 'POST',
        body: {
          id: $('#af-id').value.trim(),
          name: $('#af-name').value.trim(),
          description: $('#af-description').value.trim(),
          enabled: $('#af-enabled').checked,
          targets: state.aliasDraftTargets,
        },
      });
      $('#alias-modal').classList.add('hidden');
      toast('逻辑别名已保存', 'ok');
      await refreshAll();
    } catch (err) {
      toast(`保存失败：${err.message}`, 'err');
    }
  });

  // 路由模拟器
  $('#sim-run-btn').addEventListener('click', async () => {
    const model = $('#sim-model-input').value.trim();
    if (!model) return toast('请先输入要模拟解析的模型名', 'err');
    const resEl = $('#sim-result');
    try {
      const r = await fetch('/api/aliases/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model }),
      });
      const data = await r.json();
      if (data.ok) {
        const chain = data.candidates
          .map((c) => `[${c.order === 1 ? '主' : `备${c.order - 1}`}] ${c.providerName}/${c.model}`)
          .join('  →  ');
        resEl.innerHTML = `<span class="badge badge-ok">命中 (${escapeHtml(data.resolvedVia)})</span> <span class="mono-inline" style="margin-left:6px">${escapeHtml(chain)}</span>`;
      } else {
        resEl.innerHTML = `<span class="badge badge-danger">未命中</span> <span class="muted" style="margin-left:6px">${escapeHtml(data.error)}</span>`;
      }
    } catch (err) {
      resEl.textContent = err.message;
    }
  });

  // 三级会话模型绑定相关
  $('#bind-discover-btn').addEventListener('click', async () => {
    const btn = $('#bind-discover-btn');
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '同步中...';
    try {
      await autoSyncBindingsOnOpen(false);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });

  $('#bind-pull-dsh-btn').addEventListener('click', async () => {
    try {
      const res = await api('/api/dsh/sync/pull-models', {
        method: 'POST',
        body: {
          clientId: state.selectedClientId || 'dsh',
          workspaceKey: state.selectedWorkspaceKey || '',
          onlyEmpty: true,
        },
      });
      state.bindings = { clients: res.clients || [] };
      renderBindings();
      toast(`已将 ${res.updated} 条未设定的会话拉齐为 DSH 当前使用模型`, 'ok');
    } catch (err) {
      toast(`拉齐失败：${err.message}`, 'err');
    }
  });

  $('#dsh-register-btn').addEventListener('click', async () => {
    if (!confirm('将在本机 DSH 的各 Profile (cordis.patch.yml) 与 .credentials.yaml 中注册/更新「modelhub」本地统一网关供应商（写前自动创建时间戳备份，绝不改动你原有其他供应商）。确定继续？')) return;
    const btn = $('#dsh-register-btn');
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '接入中...';
    try {
      const res = await api('/api/dsh/sync/register-provider', {
        method: 'POST',
        body: {},
      });
      state.dshSyncStatus = res.status;
      renderDshSyncBar();
      const changedList = (res.updated || []).filter((u) => u.changed).map((u) => u.name);
      toast(
        changedList.length
          ? `已接入 DSH Profile：${changedList.join(', ')}（暴露 ${res.modelCount} 个路由模型，重启 DSH 后即可选择 ModelHub）`
          : `所有 DSH Profile 均已最新（共 ${res.modelCount} 个路由模型）`,
        'ok',
      );
    } catch (err) {
      toast(`接入失败：${err.message}`, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });

  $('#bind-ws-search').addEventListener('input', renderBindings);
  $('#bind-sess-search').addEventListener('input', renderBindings);

  $('#bind-add-client-btn').addEventListener('click', async () => {
    const id = prompt('输入新客户端 / Harness ID（例如 claude-code、my-agent、openclaw）：');
    if (!id || !id.trim()) return;
    const name = prompt('输入显示名称（留空同 ID）：', id.trim());
    try {
      const res = await api('/api/bindings/clients', {
        method: 'POST',
        body: { id: id.trim(), name: (name || id).trim() },
      });
      state.bindings = res.bindings;
      state.selectedClientId = res.client.id;
      state.selectedWorkspaceKey = '';
      renderBindings();
      toast(`已新增客户端 ${res.client.name}`, 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });

  $('#bind-add-ws-btn').addEventListener('click', async () => {
    if (!state.selectedClientId) return toast('请先选择客户端', 'err');
    const key = prompt('输入工作区路径或标识（例如 C:\\Projects\\my-app 或 /workspace/my-app）：');
    if (!key || !key.trim()) return;
    const name = prompt('输入工作区简称（留空自动取目录名）：', '');
    try {
      const res = await api('/api/bindings/workspaces', {
        method: 'POST',
        body: { clientId: state.selectedClientId, key: key.trim(), name: (name || '').trim() || undefined },
      });
      state.bindings = res.bindings;
      state.selectedWorkspaceKey = res.workspace.key;
      renderBindings();
      toast(`已新增工作区 ${res.workspace.name}`, 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });

  $('#bind-add-sess-btn').addEventListener('click', async () => {
    if (!state.selectedClientId || !state.selectedWorkspaceKey) return toast('请先选择客户端与工作区', 'err');
    const sessionKey = prompt('输入会话 ID（例如 session-001 或 studio-xxx）：');
    if (!sessionKey || !sessionKey.trim()) return;
    const title = prompt('输入会话标题（留空同 ID）：', sessionKey.trim());
    try {
      const res = await api('/api/bindings/sessions', {
        method: 'POST',
        body: {
          clientId: state.selectedClientId,
          workspaceKey: state.selectedWorkspaceKey,
          sessionKey: sessionKey.trim(),
          title: (title || sessionKey).trim(),
        },
      });
      state.bindings = res.bindings;
      renderBindings();
      toast(`已新增会话 ${res.session.title}`, 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });

  // 账本筛选
  ['#ledger-range', '#ledger-source', '#ledger-provider', '#ledger-status'].forEach((sel) => {
    $(sel).addEventListener('change', refreshLedger);
  });
  $('#ledger-refresh-btn').addEventListener('click', refreshLedger);
  $('#gov-refresh-btn')?.addEventListener('click', refreshGovernor);
  $('#gov-back-all-btn')?.addEventListener('click', () => selectGovClient('all'));
  $('#gov-auto-btn')?.addEventListener('click', () => {
    govAutoRefresh = !govAutoRefresh;
    $('#gov-auto-btn').textContent = `自动刷新：${govAutoRefresh ? '开' : '关'}`;
    if (govAutoRefresh) refreshGovernor();
  });
  $('#ledger-clear-btn').addEventListener('click', async () => {
    if (!confirm('确定清空本地所有月份的用量账本文件吗？此操作不可撤销。')) return;
    try {
      await api('/api/ledger', { method: 'DELETE' });
      toast('账本已清空', 'ok');
      await refreshLedger();
      await refreshAll();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // 网关设置
  $('#autostart-refresh-btn')?.addEventListener('click', refreshAutostartStatus);
  $('#settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const failoverStatuses = $('#set-failoverStatuses').value
        .split(/[\s,]+/)
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 400 && n < 600);
      await api('/api/settings', {
        method: 'POST',
        body: {
          enableFailover: $('#set-enableFailover').checked,
          includeUsageOnStream: $('#set-includeUsageOnStream').checked,
          exposeProviderModels: $('#set-exposeProviderModels').checked,
          defaultTimeoutMs: Number($('#set-defaultTimeoutMs').value) || 90000,
          probeTimeoutMs: Number($('#set-probeTimeoutMs').value) || 12000,
          failoverStatuses,
          requireLocalToken: $('#set-requireLocalToken').checked,
        },
      });
      toast('网关设置已保存', 'ok');
      await refreshAll();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#create-token-btn').addEventListener('click', async () => {
    const label = $('#new-token-label').value.trim() || 'client';
    try {
      const res = await api('/api/settings/tokens', {
        method: 'POST',
        body: { label },
      });
      $('#new-token-label').value = '';
      const banner = $('#created-token-banner');
      banner.classList.remove('hidden');
      banner.innerHTML = `
        <strong>新令牌已生成（仅本次显示明文，请立即复制）：</strong><br />
        <code>${escapeHtml(res.created.token)}</code>
        <button class="btn-chip" id="copy-new-token-btn" type="button" style="margin-left:8px">复制令牌</button>
      `;
      $('#copy-new-token-btn').addEventListener('click', () => copyText(res.created.token, '新令牌已复制'));
      await refreshAll();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // 顶栏锁定与登录解锁表单
  $('#admin-lock-btn')?.addEventListener('click', lockAdminNow);
  $('#auth-login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const pw = $('#auth-login-password').value;
    const remember = $('#auth-login-remember').checked;
    const btn = $('#auth-login-submit');
    const errEl = $('#auth-login-error');
    btn.disabled = true;
    errEl.classList.add('hidden');
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: pw, remember }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        errEl.textContent = data.error || '登录失败';
        errEl.classList.remove('hidden');
        $('#auth-login-password').select();
        return;
      }
      state.auth = { enabled: true, authenticated: true };
      hideAuthGate();
      toast('已解锁 ModelHub 管理台', 'ok');
      await refreshAll();
      autoSyncBindingsOnOpen(true);
    } catch (err) {
      errEl.textContent = err.message || '网络异常';
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });

  // 本地隐私脱敏策略保存与实时预览
  const collectPrivacyConfig = () => ({
    enabled: Boolean($('#pm-enabled')?.checked),
    maskApiKeys: Boolean($('#pm-apiKeys')?.checked),
    maskPrivateKeys: Boolean($('#pm-privateKeys')?.checked),
    maskCredentials: Boolean($('#pm-credentials')?.checked),
    maskEmails: Boolean($('#pm-emails')?.checked),
    maskPhones: Boolean($('#pm-phones')?.checked),
  });

  $('#privacy-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/settings', {
        method: 'POST',
        body: { privacyMask: collectPrivacyConfig() },
      });
      toast('本地隐私脱敏策略已保存', 'ok');
      await refreshAll();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#pm-fill-sample-btn')?.addEventListener('click', () => {
    $('#pm-sample-input').value = '请帮我排查连接问题：OPENAI_API_KEY=sk-proj-demo9876543210abcdef1234567890，数据库 postgres://admin:Sup3rS3cret!@10.0.0.5/app，联系 dev@example.com。';
  });

  $('#pm-test-btn')?.addEventListener('click', async () => {
    const text = $('#pm-sample-input').value.trim();
    const outBox = $('#pm-preview-output');
    if (!text) return toast('请先输入或填入一段测试文本', 'err');
    outBox.classList.remove('hidden');
    outBox.textContent = '正在本地试测...';
    try {
      const res = await api('/api/privacy/preview', {
        method: 'POST',
        body: { text, config: collectPrivacyConfig() },
      });
      outBox.innerHTML = `
        <div><strong>命中敏感项：</strong>${res.uniqueSecrets} 个（共替换 ${res.replacements} 处） · 还原校验：${res.roundTripOk ? '<span class="badge badge-ok">✓ 100% 一致</span>' : '<span class="badge badge-danger">异常</span>'}</div>
        <div style="margin-top:6px;"><strong>发往上游（已脱敏）：</strong><br /><code>${escapeHtml(res.masked)}</code></div>
        <div style="margin-top:6px;"><strong>本地回包（已还原）：</strong><br /><code>${escapeHtml(res.restored)}</code></div>
      `;
    } catch (err) {
      outBox.textContent = `试测失败：${err.message}`;
    }
  });
}

let onboardingShownThisLoad = false;

async function maybeShowOnboarding() {
  if (onboardingShownThisLoad) return;
  if (state.settings?.onboardingDone === true) return;
  onboardingShownThisLoad = true;
  try {
    const st = await api('/api/autostart/status');
    state.autostartStatus = st;
    // 如果已经配过开机自启或伴随启动，就不再打扰
    if (st.boot?.enabled || st.companionShell?.enabled) {
      await api('/api/settings', { method: 'POST', body: { onboardingDone: true } }).catch(() => {});
      state.settings.onboardingDone = true;
      return;
    }
    $('#ob-boot-chk').checked = true;
    $('#ob-comp-chk').checked = true;
    $('#ob-comp-cmds').value = (st.companionShell?.commands || ['dsh', 'codex', 'claude']).join(', ');
    if (st.bridgeCompanion?.found) {
      $('#ob-bridge-row').classList.remove('hidden');
      $('#ob-bridge-chk').checked = true;
    } else {
      $('#ob-bridge-row').classList.add('hidden');
    }
    $('#onboarding-modal').classList.remove('hidden');
  } catch {
    // 探测失败不阻断正常使用
  }
}

async function finishOnboarding(apply) {
  const btn = $('#ob-apply-btn');
  if (apply) {
    btn.disabled = true;
    btn.textContent = '正在应用...';
  }
  try {
    const applied = [];
    if (apply) {
      if ($('#ob-boot-chk').checked) {
        await api('/api/autostart/boot', { method: 'POST', body: { enabled: true } });
        applied.push('开机自启');
      }
      if ($('#ob-comp-chk').checked) {
        const cmds = $('#ob-comp-cmds').value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
        if (cmds.length) {
          await api('/api/autostart/companion', { method: 'POST', body: { enabled: true, commands: cmds } });
          applied.push(`伴随启动(${cmds.join('/')})`);
        }
      }
      if (!$('#ob-bridge-row').classList.contains('hidden') && $('#ob-bridge-chk').checked) {
        await api('/api/autostart/bridge', { method: 'POST', body: { enabled: true } });
        applied.push('DSH启动脚本伴随');
      }
    }
    await api('/api/settings', { method: 'POST', body: { onboardingDone: true } });
    state.settings.onboardingDone = true;
    $('#onboarding-modal').classList.add('hidden');
    if (applied.length) {
      toast(`首次向导配置完成：已开启 ${applied.join('、')}`, 'ok');
    }
    refreshAutostartStatus();
  } catch (err) {
    toast(`配置失败：${err.message}`, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '✨ 应用所选并开始使用';
  }
}

async function bootApp() {
  try {
    const res = await fetch('/api/auth/status', { credentials: 'same-origin' });
    const st = await res.json().catch(() => ({ ok: false }));
    if (st.ok && st.enabled && !st.authenticated) {
      state.auth = { enabled: true, authenticated: false };
      state.vault = st.vault || null;
      showAuthGate();
      return;
    }
    state.auth = { enabled: Boolean(st.enabled), authenticated: true };
  } catch {
    // 若检查失败，交由 refreshAll 正常处理离线提示
  }
  await refreshAll();
  // 打开页面即自动后台同步本机 DSH 会话当前模型与接入状态
  autoSyncBindingsOnOpen(true);
}

bindEvents();
$('#ob-close-btn')?.addEventListener('click', () => finishOnboarding(false));
$('#ob-skip-btn')?.addEventListener('click', () => finishOnboarding(false));
$('#ob-apply-btn')?.addEventListener('click', () => finishOnboarding(true));
bootApp();
