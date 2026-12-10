// Client script for the orch control plane (Direction B: Sidebar Console + Operations Table).
// Uses DOM constructors and textContent only (CSP forbids inline scripts).

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...children) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'className') n.className = v;
    else if (k === 'dataset') Object.assign(n.dataset, v);
    else if (k === 'hidden') n.hidden = !!v;
    else if (k.startsWith('on')) n[k] = v;
    else if (k === 'checked' || k === 'disabled' || k === 'value') n[k] = v;
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === undefined || c === null || c === false) continue;
    n.append(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
  return n;
};

const ACTION_STATES = new Set([
  'needs-review',
  'awaiting-validation',
  'reviewing',
  'parked',
  'blocked',
  'integration-pending',
]);
const QUEUE_LIVE_STATES = new Set([...ACTION_STATES, 'ready', 'running', 'verifying']);
const CLAIMANTS = ['owner', 'claude-code', 'codex', 'opencode', 'vibe', 'copilot', 'muse', 'foreman'];

const state = {
  screen: 'overview',
  route: null, // { type: 'item'|'plan'|'run', id: string } | null
  csrf: '',
  overview: null,
  items: null,
  overviewTab: 'action', // 'action' | 'goals' | 'projects'
  projectFilter: '',
  queueFilter: 'live',
  queueFormOpen: false,
  activityTab: 'events',
  wtScope: 'active',
  selectedProjectLearnings: null,
  activeJobId: null,
};

let deliveryDraft = null;
let navAbort = null;
let pollTimer = null;
let wtRetryTimer = null;
let wtRefreshAfterCleanupTimer = null;

// ---- Helpers --------------------------------------------------------------------------------

function ago(iso) {
  if (!iso) return '—';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return String(iso).slice(0, 16);
  const s = Math.floor(ms / 1000);
  if (s < 60) return 'under 1m ago';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function shortSha(sha) {
  return sha ? String(sha).slice(0, 8) : '—';
}

function stateBadgeClass(kind) {
  if (!kind) return 'badge';
  if (['done', 'completed', 'approved', 'integrated', 'ok', 'met', 'validated', 'clean'].includes(kind)) return `badge ok ${kind}`;
  if (['parked', 'blocked', 'needs-input', 'paused', 'warn', 'retired'].includes(kind)) return `badge warn ${kind}`;
  if (['needs-review', 'awaiting-validation', 'reviewing', 'running', 'integration-pending', 'queued', 'integrating', 'plan-review', 'pr-open', 'info'].includes(kind)) return `badge info ${kind}`;
  if (['failed', 'cancelled', 'abandoned', 'rejected', 'error', 'record-unreadable', 'missing'].includes(kind)) return `badge danger ${kind}`;
  return `badge ${kind}`;
}

function notice(text, kind = 'ok') {
  const box = $('notice');
  if (!text) {
    box.hidden = true;
    box.textContent = '';
    box.className = '';
    return;
  }
  box.textContent = text;
  box.className = kind;
  box.hidden = false;
}

function fieldWrap(labelText, control, { span2 = false } = {}) {
  const wrap = el('label', { className: span2 ? 'field span-2' : 'field' }, el('span', {}, labelText), control);
  return { wrap, control };
}

function checkWrap(labelText, checked) {
  const control = el('input', { type: 'checkbox', checked: !!checked });
  const wrap = el('label', { className: 'check-field' }, control, el('span', {}, labelText));
  return { wrap, control };
}

function renderTable(headers, rows, emptyText = 'Nothing to show.') {
  const thead = el('thead', {}, el('tr', {}, headers.map((h) => el('th', typeof h === 'object' ? h.attrs || {} : {}, typeof h === 'object' ? h.label : h))));
  const tbody = el('tbody', {}, rows.length ? rows : [el('tr', {}, el('td', { colSpan: headers.length, className: 'empty-cell' }, emptyText))]);
  return el('div', { className: 'table-wrap' }, el('table', {}, thead, tbody));
}

function mount(nodes) {
  const s = $('screen');
  s.replaceChildren(...(Array.isArray(nodes) ? nodes : [nodes]).filter(Boolean));
}

// ---- API & Confirmation ---------------------------------------------------------------------

async function api(url, { method = 'GET', body, signal } = {}) {
  const headers = {};
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  if (method !== 'GET' && state.csrf) headers['X-CSRF-Token'] = state.csrf;
  const res = await fetch(url, { method, headers, body: payload, credentials: 'same-origin', signal });
  if (res.status === 401 && url !== '/api/auth/login') {
    showLogin('Session expired. Sign in again.');
    throw new Error('Sign in required');
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = (data && typeof data === 'object' && (data.error || data.message)) || `${res.status} ${res.statusText}`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function ask({ title, text, detail = null, reasonRequired = false, confirmLabel = 'Continue', danger = true }) {
  return new Promise((resolve) => {
    const dlg = $('confirm');
    $('confirm-title').textContent = title;
    $('confirm-text').textContent = text;
    const pre = $('confirm-detail');
    if (detail) {
      pre.textContent = typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2);
      pre.hidden = false;
    } else {
      pre.textContent = '';
      pre.hidden = true;
    }
    const reasonField = $('confirm-reason-field');
    const reasonInput = $('confirm-reason');
    reasonInput.value = '';
    reasonField.hidden = !reasonRequired;
    const accept = $('confirm-accept');
    accept.textContent = confirmLabel;
    accept.className = danger ? 'danger' : 'primary';

    const cleanup = () => {
      accept.onclick = null;
      $('confirm-cancel').onclick = null;
      dlg.oncancel = null;
      if (dlg.open) dlg.close();
    };
    accept.onclick = () => {
      const reason = reasonInput.value.trim();
      if (reasonRequired && !reason) {
        reasonInput.focus();
        return;
      }
      cleanup();
      resolve({ ok: true, reason });
    };
    $('confirm-cancel').onclick = () => { cleanup(); resolve({ ok: false, reason: '' }); };
    dlg.oncancel = (e) => { e.preventDefault(); cleanup(); resolve({ ok: false, reason: '' }); };
    dlg.showModal();
  });
}

async function act(label, fn) {
  try {
    const result = await fn();
    notice(typeof label === 'function' ? label(result) : label);
    await render(false);
    return result;
  } catch (e) {
    if (e.name !== 'AbortError') notice(e.message || 'Action failed', 'error');
    return null;
  }
}

// ---- Auth & Shell Sync ----------------------------------------------------------------------

function setConnection(ok, label) {
  const c = $('connection');
  c.textContent = label || (ok ? 'CONNECTED' : 'DISCONNECTED');
  c.className = ok ? 'badge ok' : 'badge danger';
}

function showLogin(errMsg = '') {
  stopPolling();
  $('app').hidden = true;
  $('login').hidden = false;
  $('login-error').textContent = errMsg;
  $('password').focus();
}

function syncSidebar(ov) {
  if (!ov) return;
  const counts = ov.counts || {};
  const attention = (counts['needs-review'] || 0)
    + (counts['awaiting-validation'] || 0)
    + (counts.reviewing || 0)
    + (counts.parked || 0)
    + (counts.blocked || 0)
    + (counts['integration-pending'] || 0);
  const queueTotal = attention + (counts.ready || 0) + (counts.running || 0) + (counts.verifying || 0);
  const badges = {
    attention,
    queue: queueTotal,
    plans: (ov.goals || []).filter((g) => g.status !== 'retired').length,
    runs: ov.resources?.active_runs ?? 0,
    claims: ov.resources?.claims ?? 0,
    worktrees: ov.resources?.worktrees_active ?? 0,
    projects: (ov.projects || []).length,
  };
  for (const node of document.querySelectorAll('[data-badge]')) {
    const key = node.dataset.badge;
    const val = badges[key];
    if (val === undefined || val === null) { node.hidden = true; continue; }
    node.textContent = String(val);
    node.hidden = val === 0 && (key === 'attention' || key === 'runs');
  }

  const running = Boolean(ov.foreman?.running);
  const paused = Boolean(ov.foreman?.paused);
  const pid = ov.foreman?.holder?.pid ? `pid ${ov.foreman.holder.pid}` : (ov.foreman?.in_process ? 'in-process' : 'not started');
  const laneText = ov.lane ? `Local lane: ${ov.lane.active ?? 0} / ${ov.lane.limit ?? 0}` : 'Local lane: —';
  let igmText = 'IGM: off';
  if (ov.settings?.igmUrl) {
    if (ov.igm?.pending) igmText = 'IGM: checking...';
    else if (ov.igm?.error) igmText = 'IGM: unreachable';
    else if (ov.igm) igmText = `IGM: ${ov.igm.active ?? ov.igm.running ?? 0} / ${ov.igm.max ?? ov.igm.slots ?? '?'} slots`;
  }

  const stateClass = paused ? 'daemon-state warn' : running ? 'daemon-state ok' : 'daemon-state stopped';
  const stateLabel = paused ? `Paused · ${pid}` : running ? `Running · ${pid}` : 'Stopped';
  const card = $('daemon-card');
  const toggleBtn = el('button', {
    className: paused ? 'primary sm' : 'secondary sm',
    type: 'button',
    onclick: () => act(paused ? 'Foreman resumed.' : 'Foreman paused.', () => api(`/api/foreman/${paused ? 'resume' : 'pause'}`, { method: 'POST', body: {} })),
  }, paused ? 'Resume' : 'Pause');
  toggleBtn.style.width = '100%';
  card.replaceChildren(
    el('div', { className: stateClass }, el('span', { className: 'led' }), el('span', {}, stateLabel)),
    el('div', { className: 'daemon-meta' }, laneText, el('br'), igmText),
    toggleBtn,
  );
  setConnection(true, paused ? 'PAUSED' : 'CONNECTED');
}

function updateActiveNav() {
  const activeScreen = state.route
    ? (state.route.type === 'item' ? 'queue' : state.route.type === 'plan' ? 'plans' : 'runs')
    : state.screen;
  for (const btn of document.querySelectorAll('#tabs .tab')) {
    btn.classList.toggle('active', btn.dataset.screen === activeScreen);
  }
}

// ---- Screens --------------------------------------------------------------------------------

async function fetchOverview(signal) {
  const ov = await api('/api/overview', { signal });
  state.overview = ov;
  syncSidebar(ov);
  return ov;
}

function projectOptions(projects) {
  return [
    el('option', { value: '' }, 'All projects'),
    ...(projects || []).map((p) => el('option', { value: p.id, selected: p.id === state.projectFilter ? 'selected' : null }, p.id)),
  ];
}

function itemSummarySub(item) {
  const parts = [];
  if (item.goal_ref) parts.push(item.goal_ref);
  if (item.park_reason) parts.push(item.park_reason);
  else if (item.park_tag) parts.push(item.park_tag);
  if (item.waiting_for) parts.push(`waiting: ${item.waiting_for}`);
  if (item.wp) parts.push(`wp: ${item.wp}`);
  return parts.join(' · ') || `${item.domain || 'code'} · ${item.size || 'S'} · ${item.priority || 'P2'}`;
}

function nextActionButton(item) {
  if (item.state === 'needs-review' || item.state === 'awaiting-validation') {
    return el('button', { className: 'primary sm', type: 'button', onclick: () => goRoute(`#item=${encodeURIComponent(item.id)}`) }, 'Inspect & Review');
  }
  if (item.state === 'parked') {
    return el('button', { className: 'sm', type: 'button', onclick: () => goRoute(`#item=${encodeURIComponent(item.id)}`) }, 'Triage');
  }
  return el('button', { className: 'secondary sm', type: 'button', onclick: () => goRoute(`#item=${encodeURIComponent(item.id)}`) }, 'Details');
}

async function renderOverview(signal) {
  const [ov, itemsRes] = await Promise.all([
    fetchOverview(signal),
    api('/api/items', { signal }),
  ]);
  state.items = itemsRes.items || [];
  const counts = ov.counts || {};
  const reviewCount = (counts['needs-review'] || 0) + (counts['awaiting-validation'] || 0) + (counts.reviewing || 0);
  const activePlans = (ov.goals || []).filter((g) => g.status === 'approved').length;

  const head = el('div', { className: 'page-head' },
    el('h2', {}, 'Operations Overview'),
    el('div', { className: 'status-line' },
      el('span', {}, `${ov.pending_checks || 0} pending verdict checks`),
      el('button', { className: 'secondary sm', type: 'button', onclick: () => render(false) }, 'Refresh'),
    ),
  );

  const chip = (label, num, cls, onClick) => el('button', { className: `schip ${cls}`, type: 'button', onclick: onClick }, `${label} `, el('b', {}, String(num)));
  const chips = el('div', { className: 'summary-chips' },
    chip('Needs review', reviewCount, reviewCount > 0 ? 'info' : '', () => { state.queueFilter = 'needs-review'; goScreen('queue'); }),
    chip('Parked', counts.parked || 0, (counts.parked || 0) > 0 ? 'warn' : '', () => { state.queueFilter = 'parked'; goScreen('queue'); }),
    chip('Blocked', counts.blocked || 0, (counts.blocked || 0) > 0 ? 'warn' : '', () => { state.queueFilter = 'blocked'; goScreen('queue'); }),
    chip('Ready / Running', (counts.ready || 0) + (counts.running || 0), 'ok', () => { state.queueFilter = 'live'; goScreen('queue'); }),
    chip('Approved goals', activePlans, '', () => goScreen('plans')),
    chip('Open worktrees', ov.resources?.worktrees_active ?? 0, 'ok', () => goScreen('worktrees')),
  );

  const attentionItems = state.items.filter((x) => ACTION_STATES.has(x.state) && (!state.projectFilter || x.project === state.projectFilter));
  const filteredGoals = (ov.goals || []).filter((g) => !state.projectFilter || g.project === state.projectFilter);
  const filteredProjects = (ov.projects || []).filter((p) => !state.projectFilter || p.id === state.projectFilter);

  const segBtn = (id, text) => el('button', {
    className: state.overviewTab === id ? 'active' : '',
    type: 'button',
    onclick: () => { state.overviewTab = id; render(false); },
  }, text);

  const projSelect = el('select', {
    'aria-label': 'Filter by project',
    onchange: (e) => { state.projectFilter = e.target.value; render(false); },
  }, ...projectOptions(ov.projects));
  projSelect.value = state.projectFilter;

  const toolbar = el('div', { className: 'toolbar' },
    el('div', { className: 'seg', role: 'tablist' },
      segBtn('action', `Action queue (${attentionItems.length})`),
      segBtn('goals', `Goals (${filteredGoals.length})`),
      segBtn('projects', `Projects (${filteredProjects.length})`),
    ),
    projSelect,
  );

  let table;
  if (state.overviewTab === 'goals') {
    table = renderTable(
      ['Status', 'Goal', 'Project', 'Progress', { label: 'Action', attrs: { className: 'right' } }],
      filteredGoals.map((g) => el('tr', {},
        el('td', {}, el('span', { className: stateBadgeClass(g.status) }, g.status)),
        el('td', {}, el('div', { className: 'title-cell' }, g.id), el('div', { className: 'sub-cell' }, g.text || '—')),
        el('td', {}, g.project),
        el('td', {}, `${g.progress?.done ?? 0} / ${g.progress?.total ?? 0} done`),
        el('td', { className: 'right' }, el('button', { className: 'secondary sm', type: 'button', onclick: () => goScreen('plans') }, 'Open goals')),
      )),
      'No goals registered.',
    );
  } else if (state.overviewTab === 'projects') {
    table = renderTable(
      ['Status', 'Project', 'Repository', 'Default branch', { label: 'Action', attrs: { className: 'right' } }],
      filteredProjects.map((p) => el('tr', {},
        el('td', {}, el('span', { className: stateBadgeClass(p.paused ? 'paused' : 'ok') }, p.paused ? 'paused' : 'active')),
        el('td', {}, el('div', { className: 'title-cell' }, p.id)),
        el('td', { className: 'mono muted' }, p.repo),
        el('td', { className: 'mono' }, p.default_branch),
        el('td', { className: 'right' }, el('button', {
          className: 'secondary sm',
          type: 'button',
          onclick: () => act(p.paused ? `Resumed ${p.id}.` : `Paused ${p.id}.`, () => api(`/api/projects/${encodeURIComponent(p.id)}/${p.paused ? 'resume' : 'pause'}`, { method: 'POST', body: {} })),
        }, p.paused ? 'Resume' : 'Pause')),
      )),
      'No projects registered.',
    );
  } else {
    table = renderTable(
      ['State', 'Work item', { label: 'Project', attrs: { className: 'hide-sm' } }, { label: 'Attempt', attrs: { className: 'hide-sm' } }, { label: 'Next action', attrs: { className: 'right' } }],
      attentionItems.slice(0, 40).map((it) => el('tr', {},
        el('td', {}, el('span', { className: stateBadgeClass(it.park_tag ? `${it.state} parked` : it.state) }, it.park_tag ? `${it.state}:${it.park_tag}` : it.state)),
        el('td', {},
          el('div', { className: 'title-cell' }, `${it.id} · ${it.title}`),
          el('div', { className: 'sub-cell' }, itemSummarySub(it)),
        ),
        el('td', { className: 'hide-sm' }, it.project),
        el('td', { className: 'hide-sm' }, `${it.attempt ?? 0}`),
        el('td', { className: 'right' }, nextActionButton(it)),
      )),
      'No items need your attention right now.',
    );
  }

  const goalsCard = el('div', { className: 'mini-card' },
    el('div', { className: 'panel-head' },
      el('h3', {}, 'Goals progress'),
      el('button', { className: 'secondary sm', type: 'button', onclick: () => goScreen('plans') }, 'All plans & goals'),
    ),
    ...(ov.goals || []).slice(0, 5).map((g) => el('div', { className: 'mini-row' },
      el('span', {}, `${g.project} / ${g.id}`),
      el('span', {}, `${g.progress?.done ?? 0} / ${g.progress?.total ?? 0} done · ${g.status}`),
    )),
    !(ov.goals || []).length ? el('div', { className: 'muted' }, 'No goals yet.') : null,
  );

  const eventsCard = el('div', { className: 'mini-card' },
    el('div', { className: 'panel-head' },
      el('h3', {}, 'Recent activity'),
      el('button', { className: 'secondary sm', type: 'button', onclick: () => goScreen('activity') }, 'Full log'),
    ),
    ...(ov.events || []).slice(0, 5).map((ev) => el('div', { className: 'mini-row' },
      el('span', {}, `${ev.kind}${ev.item ? ` · ${ev.item}` : ''}${ev.run ? ` · ${ev.run}` : ''}`),
      el('span', {}, ago(ev.at)),
    )),
    !(ov.events || []).length ? el('div', { className: 'muted' }, 'No recent events.') : null,
  );

  mount([head, chips, toolbar, table, el('div', { className: 'footer-grid' }, goalsCard, eventsCard)]);
}

async function renderActivity(signal) {
  const [ov, auditRes] = await Promise.all([
    fetchOverview(signal),
    state.activityTab === 'audit' ? api('/api/audit?limit=100', { signal }) : Promise.resolve({ actions: [] }),
  ]);
  const head = el('div', { className: 'page-head' },
    el('h2', {}, 'Activity & Audit'),
    el('div', { className: 'status-line' }, el('button', { className: 'secondary sm', type: 'button', onclick: () => render(false) }, 'Refresh')),
  );
  const seg = el('div', { className: 'toolbar' },
    el('div', { className: 'seg' },
      el('button', { className: state.activityTab === 'events' ? 'active' : '', type: 'button', onclick: () => { state.activityTab = 'events'; render(false); } }, 'Foreman events'),
      el('button', { className: state.activityTab === 'audit' ? 'active' : '', type: 'button', onclick: () => { state.activityTab = 'audit'; render(false); } }, 'GUI audit actions'),
    ),
  );
  const rows = state.activityTab === 'audit' ? (auditRes.actions || []) : (ov.events || []);
  const table = renderTable(
    ['Time', 'Kind', 'Item / Run', 'Actor', 'Detail'],
    rows.map((ev) => el('tr', {},
      el('td', { className: 'muted' }, ago(ev.at)),
      el('td', {}, el('span', { className: 'badge' }, ev.kind)),
      el('td', { className: 'mono' }, [ev.item, ev.run].filter(Boolean).join(' · ') || '—'),
      el('td', { className: 'muted' }, ev.actor || '—'),
      el('td', { className: 'sub-cell' }, ev.data ? JSON.stringify(ev.data) : '—'),
    )),
    'No activity recorded.',
  );
  mount([head, seg, table]);
}

function enqueuePanel(projects) {
  const proj = fieldWrap('Project', el('select', {}, ...(projects || []).map((p) => el('option', { value: p.id }, p.id))));
  const priority = fieldWrap('Priority', el('select', {}, ['P0', 'P1', 'P2', 'P3'].map((v) => el('option', { value: v, selected: v === 'P2' ? 'selected' : null }, v))));
  const domain = fieldWrap('Domain', el('select', {}, ['code', 'academic', 'work'].map((v) => el('option', { value: v }, v))));
  const size = fieldWrap('Size', el('select', {}, ['XS', 'S', 'M'].map((v) => el('option', { value: v, selected: v === 'S' ? 'selected' : null }, v))));
  const latency = fieldWrap('Latency', el('select', {}, ['whenever', 'today', 'blocking'].map((v) => el('option', { value: v }, v))));
  const review = fieldWrap('Review mode', el('select', {}, ['full', 'light'].map((v) => el('option', { value: v }, v))));
  const title = fieldWrap('Title', el('input', { type: 'text', placeholder: 'Short description of the change', maxLength: 200 }), { span2: true });
  const goalRef = fieldWrap('Goal ID (optional)', el('input', { type: 'text', placeholder: 'g-example' }));
  const allowlist = fieldWrap('Allowlist paths (comma-separated relative paths)', el('input', { type: 'text', placeholder: 'src/feature.mjs, test/feature.test.mjs' }));
  const accKind = fieldWrap('Acceptance kind', el('select', {}, ['command', 'rubric'].map((v) => el('option', { value: v }, v))));
  const accValue = fieldWrap('Acceptance command or rubric', el('input', { type: 'text', placeholder: 'npm test' }));
  const handoff = fieldWrap('Handoff instructions', el('textarea', { rows: 3, placeholder: 'Context, constraints, and expected verification.' }), { span2: true });

  const form = el('form', {
    className: 'panel',
    onsubmit: async (e) => {
      e.preventDefault();
      const paths = allowlist.control.value.split(',').map((s) => s.trim()).filter(Boolean);
      const rawAcc = accValue.control.value.trim();
      const acceptance = accKind.control.value === 'rubric'
        ? [{ kind: 'rubric', rubric: rawAcc }]
        : [{ kind: 'command', argv: rawAcc.split(/\s+/).filter(Boolean) }];
      const created = await act('Enqueued new work item.', () => api('/api/items', {
        method: 'POST',
        body: {
          project: proj.control.value,
          priority: priority.control.value,
          domain: domain.control.value,
          size: size.control.value,
          latency: latency.control.value,
          review: review.control.value,
          title: title.control.value.trim(),
          ...(goalRef.control.value.trim() ? { goal_ref: goalRef.control.value.trim() } : {}),
          allowlist: paths,
          acceptance,
          handoff: handoff.control.value.trim(),
        },
      }));
      if (created) state.queueFormOpen = false;
    },
  },
    el('div', { className: 'panel-head' },
      el('h3', {}, 'Enqueue work item'),
      el('button', { className: 'secondary sm', type: 'button', onclick: () => { state.queueFormOpen = false; render(false); } }, 'Close'),
    ),
    el('div', { className: 'form-grid' },
      proj.wrap, priority.wrap, domain.wrap, size.wrap, latency.wrap, review.wrap,
      title.wrap, goalRef.wrap, allowlist.wrap, accKind.wrap, accValue.wrap, handoff.wrap,
    ),
    el('div', { className: 'btn-row', style: 'margin-top:14px;' },
      el('button', { className: 'primary', type: 'submit' }, 'Enqueue item'),
    ),
  );
  return form;
}

async function renderQueue(signal) {
  const [ov, itemsRes, checksRes] = await Promise.all([
    fetchOverview(signal),
    api('/api/items', { signal }),
    api('/api/checks?status=pending', { signal }),
  ]);
  const allItems = itemsRes.items || [];
  state.items = allItems;
  const pendingChecks = checksRes.checks || [];

  const filtered = allItems.filter((it) => {
    if (state.projectFilter && it.project !== state.projectFilter) return false;
    if (state.queueFilter === 'live') return QUEUE_LIVE_STATES.has(it.state);
    if (state.queueFilter === 'attention') return ACTION_STATES.has(it.state);
    if (state.queueFilter === 'all') return true;
    return it.state === state.queueFilter;
  });

  const stateOpts = [
    ['live', 'Live & active'],
    ['attention', 'Needs attention'],
    ['all', 'All states'],
    ['ready', 'ready'],
    ['running', 'running'],
    ['needs-review', 'needs-review'],
    ['awaiting-validation', 'awaiting-validation'],
    ['parked', 'parked'],
    ['blocked', 'blocked'],
    ['integration-pending', 'integration-pending'],
    ['done', 'done'],
    ['archived', 'archived'],
  ];

  const stateSelect = el('select', {
    'aria-label': 'Filter by state',
    onchange: (e) => { state.queueFilter = e.target.value; render(false); },
  }, stateOpts.map(([val, lbl]) => el('option', { value: val }, lbl)));
  stateSelect.value = state.queueFilter;

  const projSelect = el('select', {
    'aria-label': 'Filter by project',
    onchange: (e) => { state.projectFilter = e.target.value; render(false); },
  }, projectOptions(ov.projects));
  projSelect.value = state.projectFilter;

  const head = el('div', { className: 'page-head' },
    el('h2', {}, 'Work Queue'),
    el('div', { className: 'btn-row' },
      el('button', { className: 'primary sm', type: 'button', onclick: () => { state.queueFormOpen = !state.queueFormOpen; render(false); } }, state.queueFormOpen ? 'Hide form' : '+ New work item'),
      el('button', { className: 'secondary sm', type: 'button', onclick: () => render(false) }, 'Refresh'),
    ),
  );

  const checksPanel = pendingChecks.length ? el('div', { className: 'panel' },
    el('div', { className: 'panel-head' }, el('h3', {}, `Pending verdict checks (${pendingChecks.length})`)),
    renderTable(
      ['Item', 'Tier', 'Run', 'Created', { label: 'Verdict', attrs: { className: 'right' } }],
      pendingChecks.map((c) => {
        const vSel = el('select', {}, ['pass', 'fail', 'uncertain'].map((v) => el('option', { value: v }, v)));
        const reasonIn = el('input', { type: 'text', placeholder: 'Reason (required for fail/uncertain)', style: 'min-width:200px;' });
        return el('tr', {},
          el('td', { className: 'mono' }, el('a', { href: `#item=${encodeURIComponent(c.item)}` }, c.item)),
          el('td', {}, `Tier ${c.tier}`),
          el('td', { className: 'mono' }, c.run),
          el('td', { className: 'muted' }, ago(c.at)),
          el('td', { className: 'right' }, el('div', { className: 'btn-row', style: 'justify-content:flex-end;' },
            vSel, reasonIn,
            el('button', {
              className: 'primary sm',
              type: 'button',
              onclick: () => act(`Recorded verdict for ${c.item}.`, () => api(`/api/checks/${c.id}/verdict`, { method: 'POST', body: { verdict: vSel.value, reason: reasonIn.value.trim() || 'verified in GUI' } })),
            }, 'Submit'),
          )),
        );
      }),
    ),
  ) : null;

  const toolbar = el('div', { className: 'toolbar' },
    el('div', { className: 'btn-row' }, stateSelect, projSelect, el('span', { className: 'muted' }, `${filtered.length} shown of ${allItems.length}`)),
  );

  const table = renderTable(
    ['State', 'Work item', 'Project', 'Priority', 'Attempt', { label: 'Actions', attrs: { className: 'right' } }],
    filtered.map((it) => el('tr', {},
      el('td', {}, el('span', { className: stateBadgeClass(it.park_tag ? `${it.state} parked` : it.state) }, it.park_tag ? `${it.state}:${it.park_tag}` : it.state)),
      el('td', {},
        el('div', { className: 'title-cell' }, el('a', { href: `#item=${encodeURIComponent(it.id)}` }, `${it.id} · ${it.title}`)),
        el('div', { className: 'sub-cell' }, itemSummarySub(it)),
      ),
      el('td', {}, it.project),
      el('td', { className: 'mono' }, `${it.priority} · ${it.size}`),
      el('td', {}, String(it.attempt ?? 0)),
      el('td', { className: 'right' }, nextActionButton(it)),
    )),
    'No work items match this filter.',
  );

  mount([head, state.queueFormOpen ? enqueuePanel(ov.projects) : null, checksPanel, el('div', {}, toolbar, table)].filter(Boolean));
}

async function renderPlans(signal) {
  const [ov, plansRes] = await Promise.all([
    fetchOverview(signal),
    api(state.projectFilter ? `/api/plans?project=${encodeURIComponent(state.projectFilter)}` : '/api/plans', { signal }),
  ]);
  const goals = (ov.goals || []).filter((g) => !state.projectFilter || g.project === state.projectFilter);
  const plans = plansRes.plans || [];

  const projSelect = el('select', {
    'aria-label': 'Filter by project',
    onchange: (e) => { state.projectFilter = e.target.value; render(false); },
  }, projectOptions(ov.projects));
  projSelect.value = state.projectFilter;

  const head = el('div', { className: 'page-head' },
    el('h2', {}, 'Plans & Goals'),
    el('div', { className: 'btn-row' }, projSelect, el('button', { className: 'secondary sm', type: 'button', onclick: () => render(false) }, 'Refresh')),
  );

  const goalsSection = el('div', { className: 'panel' },
    el('div', { className: 'panel-head' }, el('h3', {}, `Goals (${goals.length})`)),
    renderTable(
      ['Status', 'Goal', 'Project', 'Progress', { label: 'Actions', attrs: { className: 'right' } }],
      goals.map((g) => el('tr', {},
        el('td', {}, el('span', { className: stateBadgeClass(g.status) }, g.status)),
        el('td', {}, el('div', { className: 'title-cell' }, g.id), el('div', { className: 'sub-cell' }, g.text || '—')),
        el('td', {}, g.project),
        el('td', {}, `${g.progress?.done ?? 0} / ${g.progress?.total ?? 0}`),
        el('td', { className: 'right' }, el('div', { className: 'btn-row', style: 'justify-content:flex-end;' },
          g.status === 'proposed' ? el('button', { className: 'primary sm', type: 'button', onclick: () => act(`Approved goal ${g.id}.`, () => api(`/api/goals/${encodeURIComponent(g.project)}/${encodeURIComponent(g.id)}/approve`, { method: 'POST', body: {} })) }, 'Approve') : null,
          g.status === 'approved' ? el('button', { className: 'secondary sm', type: 'button', onclick: () => act(`Closed goal ${g.id}.`, () => api(`/api/goals/${encodeURIComponent(g.project)}/${encodeURIComponent(g.id)}/close`, { method: 'POST', body: {} })) }, 'Close') : null,
          g.status !== 'retired' ? el('button', { className: 'danger sm', type: 'button', onclick: async () => {
            const c = await ask({ title: `Retire goal ${g.id}?`, text: 'New items referencing this goal will be rejected.' });
            if (c.ok) await act(`Retired goal ${g.id}.`, () => api(`/api/goals/${encodeURIComponent(g.project)}/${encodeURIComponent(g.id)}/retire`, { method: 'POST', body: {} }));
          } }, 'Retire') : null,
        )),
      )),
      'No goals defined.',
    ),
  );

  const plansSection = el('div', { className: 'panel' },
    el('div', { className: 'panel-head' }, el('h3', {}, `Plan batches (${plans.length})`)),
    renderTable(
      ['State', 'Plan', 'Project', 'Goal', 'SHA', { label: 'Action', attrs: { className: 'right' } }],
      plans.map((p) => el('tr', {},
        el('td', {}, el('span', { className: stateBadgeClass(p.state) }, p.state)),
        el('td', { className: 'mono' }, el('a', { href: `#plan=${encodeURIComponent(p.id)}` }, p.id)),
        el('td', {}, p.project),
        el('td', {}, p.goal),
        el('td', { className: 'mono muted' }, shortSha(p.sha256)),
        el('td', { className: 'right' }, el('button', { className: 'secondary sm', type: 'button', onclick: () => goRoute(`#plan=${encodeURIComponent(p.id)}`) }, 'Open plan')),
      )),
      'No plans recorded yet.',
    ),
  );

  mount([head, el('div', { className: 'stack' }, goalsSection, plansSection)]);
}

async function renderRuns(signal) {
  const [ov, res] = await Promise.all([
    fetchOverview(signal),
    api('/api/runs?limit=60', { signal }),
  ]);
  const runs = res.runs || [];
  const totalText = res.total !== undefined ? `Showing ${runs.length} of ${res.total} runs` : `${runs.length} runs`;
  const activeRunStates = new Set(['queued', 'running', 'running_quiet', 'suspected_stall']);

  const head = el('div', { className: 'page-head' },
    el('h2', {}, 'Runs'),
    el('div', { className: 'status-line' },
      el('span', {}, totalText),
      el('button', { className: 'secondary sm', type: 'button', onclick: () => render(false) }, 'Refresh'),
    ),
  );

  const table = renderTable(
    ['Status', 'Run ID', 'Item', 'CLI / Lane', 'Model', { label: 'Actions', attrs: { className: 'right' } }],
    runs.map((r) => el('tr', {},
      el('td', {}, el('span', { className: stateBadgeClass(r.status) }, r.status)),
      el('td', { className: 'mono' }, el('a', { href: `#run=${encodeURIComponent(r.id)}` }, r.id)),
      el('td', { className: 'mono' }, r.item ? el('a', { href: `#item=${encodeURIComponent(r.item)}` }, r.item) : '—'),
      el('td', { className: 'muted' }, `${r.cli || '—'} · ${r.lane || '—'}`),
      el('td', { className: 'mono muted' }, r.model_canonical || '—'),
      el('td', { className: 'right' }, el('div', { className: 'btn-row', style: 'justify-content:flex-end;' },
        el('button', { className: 'secondary sm', type: 'button', onclick: () => goRoute(`#run=${encodeURIComponent(r.id)}`) }, 'Logs & Details'),
        activeRunStates.has(r.status) ? el('button', {
          className: 'danger sm',
          type: 'button',
          onclick: async () => {
            const c = await ask({ title: `Cancel run ${r.id}?`, text: 'Stops the active run and records your reason.', reasonRequired: true, confirmLabel: 'Cancel run' });
            if (c.ok) await act(`Cancelled run ${r.id}.`, () => api(`/api/runs/${encodeURIComponent(r.id)}/cancel`, { method: 'POST', body: { confirm: true, reason: c.reason } }));
          },
        }, 'Cancel') : null,
      )),
    )),
    'No runs found.',
  );

  void ov;
  mount([head, table]);
}

async function loadJobBanner(signal) {
  if (!state.activeJobId) return null;
  const job = await api(`/api/jobs/${encodeURIComponent(state.activeJobId)}`, { signal }).catch(() => null);
  if (!job) return null;
  return el('div', { className: `banner ${job.state === 'failed' ? 'warn' : 'info'}` },
    el('div', { className: 'btn-row', style: 'justify-content:space-between;' },
      el('span', {}, `Job ${job.id} (${job.name}): ${job.state}${job.outcome ? ` · ${JSON.stringify(job.outcome)}` : ''}`),
      el('button', { className: 'secondary sm', type: 'button', onclick: () => { state.activeJobId = null; render(false); } }, 'Dismiss'),
    ),
  );
}

async function renderClaims(signal) {
  const [ov, res, jobBanner] = await Promise.all([
    fetchOverview(signal),
    api('/api/claims', { signal }),
    loadJobBanner(signal),
  ]);
  const claims = res.claims || [];
  const wpIn = fieldWrap('Work package (WP)', el('input', { type: 'text', placeholder: 'WP-123' }));
  const byIn = fieldWrap('Claimant', el('select', {}, CLAIMANTS.map((c) => el('option', { value: c }, c))));

  const claimPanel = el('form', {
    className: 'panel',
    onsubmit: async (e) => {
      e.preventDefault();
      await act(`Claimed ${wpIn.control.value.trim()}.`, () => api('/api/claims', {
        method: 'POST',
        body: { wp: wpIn.control.value.trim(), by: byIn.control.value },
      }));
    },
  },
    el('div', { className: 'panel-head' }, el('h3', {}, 'Acquire new claim')),
    el('div', { className: 'form-grid' }, wpIn.wrap, byIn.wrap),
    el('div', { className: 'btn-row', style: 'margin-top:12px;' }, el('button', { className: 'primary sm', type: 'submit' }, 'Claim WP')),
  );

  const table = renderTable(
    ['WP', 'Holder', 'Age', 'Since', 'Note', { label: 'Actions', attrs: { className: 'right' } }],
    claims.map((c) => el('tr', {},
      el('td', { className: 'mono title-cell' }, c.wp),
      el('td', {}, c.by ? `${c.by}${c.session ? ` (${c.session})` : ''}` : el('span', { className: 'badge danger' }, c.state || 'unreadable')),
      el('td', { className: 'muted' }, c.age || '—'),
      el('td', { className: 'muted' }, c.claimed_at ? String(c.claimed_at).slice(0, 19).replace('T', ' ') : '—'),
      el('td', { className: 'sub-cell' }, c.note || c.error || '—'),
      el('td', { className: 'right' }, el('div', { className: 'btn-row', style: 'justify-content:flex-end;' },
        el('button', {
          className: 'secondary sm',
          type: 'button',
          onclick: () => act(`Released ${c.wp}.`, () => api(`/api/claims/${encodeURIComponent(c.wp)}/release`, { method: 'POST', body: { by: c.by || 'owner' } })),
        }, 'Release'),
        el('button', {
          className: 'danger sm',
          type: 'button',
          onclick: async () => {
            const d = await ask({ title: `Force release ${c.wp}?`, text: 'Removes claim regardless of holder and writes to claims-log.', reasonRequired: true, confirmLabel: 'Force release' });
            if (d.ok) await act(`Force-released ${c.wp}.`, () => api(`/api/claims/${encodeURIComponent(c.wp)}/release`, { method: 'POST', body: { by: 'owner', force: true, reason: d.reason } }));
          },
        }, 'Force release'),
        el('button', {
          className: 'secondary sm',
          type: 'button',
          onclick: async () => {
            const d = await ask({ title: `Finish ${c.wp}?`, text: 'Runs orch finish (verifies clean/merged status and cleans up).' });
            if (d.ok) {
              const job = await act(`Started finish job for ${c.wp}.`, () => api(`/api/claims/${encodeURIComponent(c.wp)}/finish`, { method: 'POST', body: { by: c.by || 'owner', confirm: true } }));
              if (job?.id) { state.activeJobId = job.id; render(false).catch(() => {}); }
            }
          },
        }, 'Finish'),
      )),
    )),
    'No active claims.',
  );

  void ov;
  const head = el('div', { className: 'page-head' },
    el('h2', {}, 'Claims'),
    el('div', { className: 'status-line' }, el('span', {}, `${claims.length} active claims`), el('button', { className: 'secondary sm', type: 'button', onclick: () => render(false) }, 'Refresh')),
  );
  mount([head, el('div', { className: 'stack' }, jobBanner, claimPanel, table)]);
}

async function renderWorktrees(signal, { refreshGit = false } = {}) {
  const qs = `?scope=${state.wtScope}${refreshGit ? '&refresh=1' : ''}`;
  const [ov, res, jobBanner] = await Promise.all([
    fetchOverview(signal),
    api(`/api/worktrees${qs}`, { signal }),
    loadJobBanner(signal),
  ]);
  const wts = res.worktrees || [];
  const counts = res.counts || { active: wts.length, total: wts.length };

  if (wtRetryTimer) { clearTimeout(wtRetryTimer); wtRetryTimer = null; }
  if (res.status_pending && state.screen === 'worktrees' && !state.route) {
    wtRetryTimer = setTimeout(() => {
      if (state.screen === 'worktrees' && !state.route && document.visibilityState === 'visible') {
        render(false).catch(() => {});
      }
    }, 1500);
  }

  const head = el('div', { className: 'page-head' },
    el('h2', {}, 'Worktrees'),
    el('div', { className: 'status-line' },
      res.status_pending ? el('span', { className: 'muted' }, 'Checking git status in background...') : el('span', {}, `${counts.active} active · ${counts.total} total recorded`),
      el('button', { className: 'secondary sm', type: 'button', onclick: () => renderWorktrees(navAbort?.signal, { refreshGit: true }).catch(() => {}) }, 'Refresh git status'),
    ),
  );

  const previewHost = el('div', {});

  async function runCleanupPreview(wp) {
    const r = await api('/api/cleanup/preview', { method: 'POST', body: { wp }, signal: navAbort?.signal });
    const d = await ask({
      title: `Cleanup preview for ${wp}`,
      text: 'Apply cleanup only after reviewing every item below.',
      detail: r.preview,
      confirmLabel: 'Apply cleanup',
    });
    if (!d.ok) return;
    const job = await act(`Started cleanup job for ${wp}.`, () => api('/api/cleanup/apply', { method: 'POST', body: { wp, by: 'owner', confirm: true } }));
    if (job) {
      if (job.id) state.activeJobId = job.id;
      previewHost.replaceChildren(el('div', { className: 'banner info' }, `Cleanup job ${job.id} started for ${wp}. Refreshing in 2s...`));
      clearTimeout(wtRefreshAfterCleanupTimer);
      wtRefreshAfterCleanupTimer = setTimeout(() => render(false).catch(() => {}), 2000);
    }
  }

  const toolbar = el('div', { className: 'toolbar' },
    el('div', { className: 'seg' },
      el('button', { className: state.wtScope === 'active' ? 'active' : '', type: 'button', onclick: () => { state.wtScope = 'active'; render(false); } }, `Active on disk (${counts.active})`),
      el('button', { className: state.wtScope === 'all' ? 'active' : '', type: 'button', onclick: () => { state.wtScope = 'all'; render(false); } }, `All records (${counts.total})`),
    ),
    el('span', { className: 'muted' }, `${wts.length} shown`),
  );

  const statusCell = (w) => {
    if (w.removed_at) return el('span', { className: 'badge' }, 'removed');
    if (!w.exists) return el('span', { className: 'badge warn' }, 'missing on disk');
    if (w.dirty_entries === null || w.dirty_entries === undefined) {
      return el('span', { className: 'badge' }, res.status_pending ? 'checking...' : 'status unknown');
    }
    return el('span', { className: w.dirty_entries === 0 ? 'badge ok' : 'badge warn' }, w.dirty_entries === 0 ? 'clean' : `${w.dirty_entries} uncommitted`);
  };

  const table = renderTable(
    ['Status', 'WP / Slice', 'Branch', 'Path', 'Created', { label: 'Action', attrs: { className: 'right' } }],
    wts.map((w) => el('tr', {},
      el('td', {}, statusCell(w)),
      el('td', {}, el('div', { className: 'title-cell mono' }, `${w.wp} / ${w.slice}`), el('div', { className: 'sub-cell mono' }, w.id)),
      el('td', { className: 'mono muted' }, w.branch || '—'),
      el('td', { className: 'sub-cell mono' }, w.path || '—'),
      el('td', { className: 'muted' }, ago(w.created_at)),
      el('td', { className: 'right' }, !w.removed_at ? el('button', { className: 'secondary sm', type: 'button', onclick: () => runCleanupPreview(w.wp).catch((e) => notice(e.message, 'error')) }, 'Preview cleanup') : el('span', { className: 'muted' }, '—')),
    )),
    state.wtScope === 'active' ? 'No active worktrees on disk.' : 'No worktrees recorded.',
  );

  void ov;
  mount([head, jobBanner, previewHost, el('div', {}, toolbar, table)].filter(Boolean));
}

async function renderProjects(signal) {
  const ov = await fetchOverview(signal);
  const projects = ov.projects || [];
  if (!state.selectedProjectLearnings && projects.length) state.selectedProjectLearnings = projects[0].id;

  const learningsRes = state.selectedProjectLearnings
    ? await api(`/api/projects/${encodeURIComponent(state.selectedProjectLearnings)}/learnings`, { signal })
    : { learnings: [] };
  const learnings = learningsRes.learnings || [];

  const head = el('div', { className: 'page-head' },
    el('h2', {}, 'Projects & Learnings'),
    el('div', { className: 'status-line' }, el('button', { className: 'secondary sm', type: 'button', onclick: () => render(false) }, 'Refresh')),
  );

  const projPanel = el('div', { className: 'panel' },
    el('div', { className: 'panel-head' }, el('h3', {}, `Registered projects (${projects.length})`)),
    renderTable(
      ['Status', 'Project', 'Repo', 'Default branch', { label: 'Actions', attrs: { className: 'right' } }],
      projects.map((p) => el('tr', {},
        el('td', {}, el('span', { className: stateBadgeClass(p.paused ? 'paused' : 'ok') }, p.paused ? 'paused' : 'active')),
        el('td', { className: 'title-cell' }, p.id),
        el('td', { className: 'mono sub-cell' }, p.repo),
        el('td', { className: 'mono' }, p.default_branch),
        el('td', { className: 'right' }, el('div', { className: 'btn-row', style: 'justify-content:flex-end;' },
          el('button', {
            className: state.selectedProjectLearnings === p.id ? 'primary sm' : 'secondary sm',
            type: 'button',
            onclick: () => { state.selectedProjectLearnings = p.id; render(false); },
          }, 'Learnings'),
          el('button', {
            className: 'secondary sm',
            type: 'button',
            onclick: () => act(p.paused ? `Resumed ${p.id}.` : `Paused ${p.id}.`, () => api(`/api/projects/${encodeURIComponent(p.id)}/${p.paused ? 'resume' : 'pause'}`, { method: 'POST', body: {} })),
          }, p.paused ? 'Resume' : 'Pause'),
        )),
      )),
      'No projects registered.',
    ),
  );

  const learnPanel = el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('h3', {}, `Project learnings${state.selectedProjectLearnings ? ` — ${state.selectedProjectLearnings}` : ''}`),
    ),
    renderTable(
      ['Trigger', 'Lesson', 'Guard', 'Source', 'Promoted', { label: 'Action', attrs: { className: 'right' } }],
      learnings.map((l) => el('tr', {},
        el('td', { className: 'title-cell' }, l.trigger),
        el('td', { className: 'sub-cell' }, l.lesson),
        el('td', { className: 'sub-cell mono' }, l.guard || '—'),
        el('td', { className: 'mono' }, el('a', { href: `#item=${encodeURIComponent(l.source_item)}` }, l.source_item)),
        el('td', {}, el('span', { className: l.promoted ? 'badge ok' : 'badge' }, l.promoted ? 'promoted' : 'pending')),
        el('td', { className: 'right' }, !l.promoted ? el('button', {
          className: 'secondary sm',
          type: 'button',
          onclick: async () => {
            const d = await ask({ title: 'Promote learning?', text: 'Marks this lesson as promoted in project policy.', confirmLabel: 'Promote', danger: false });
            if (d.ok) await act('Promoted learning.', () => api(`/api/projects/${encodeURIComponent(state.selectedProjectLearnings)}/learnings/promote`, { method: 'POST', body: { id: l.id, guard: l.guard } }));
          },
        }, 'Promote') : el('span', { className: 'muted' }, '—')),
      )),
      'No learnings recorded for this project.',
    ),
  );

  mount([head, el('div', { className: 'stack' }, projPanel, learnPanel)]);
}

async function renderSettings(signal) {
  const [ov, revData, integration] = await Promise.all([
    fetchOverview(signal),
    api('/api/foreman/review-settings', { signal }),
    api('/api/foreman/integration', { signal }),
  ]);

  const head = el('div', { className: 'page-head' },
    el('h2', {}, 'Review Policy & Delivery'),
    el('div', { className: 'status-line' },
      el('span', {}, `Foreman tick: ${ov.settings?.tickSeconds ?? 60}s · max concurrent: ${ov.settings?.maxConcurrent ?? 1}`),
    ),
  );

  // ---- Review Policy Panel ----
  const r = revData.review || {};
  const revEnabled = checkWrap('Enable adversarial review gate', r.enabled);
  const revEscalate = checkWrap('Escalate failed improvement rounds', r.improvementEscalation);
  const revSendBack = checkWrap('Send back on acceptance failure', r.acceptanceFailuresSendBack);
  const revMaxConc = fieldWrap('Max concurrent reviews', el('input', { type: 'number', min: 1, max: 1000, value: r.maxConcurrent ?? 2 }));
  const revMaxFail = fieldWrap('Max failed attempts', el('input', { type: 'number', min: 1, max: 1000, value: r.maxFailedAttempts ?? 3 }));
  const revImpRounds = fieldWrap('Improvement rounds', el('input', { type: 'number', min: 1, max: 1000, value: r.improvementRounds ?? 1 }));
  const revImpFollow = fieldWrap('Improvement follow-ups', el('input', { type: 'number', min: 1, max: 1000, value: r.improvementFollowUps ?? 1 }));
  const revEscCorr = fieldWrap('Escalation corrections', el('input', { type: 'number', min: 1, max: 1000, value: r.escalationCorrections ?? 1 }));
  const revCap = fieldWrap('Reviewer capability (optional)', el('input', { type: 'text', value: r.capability || '' }));
  const revProjects = fieldWrap('Enabled project IDs (comma-separated)', el('input', { type: 'text', value: (r.projects || []).join(', ') }), { span2: true });
  const revTiers = fieldWrap('Tier reviewer/implementer JSON', el('textarea', { rows: 4, value: JSON.stringify(r.tiers || {}, null, 2), className: 'mono' }), { span2: true });

  const advice = revData.adviceQuality || {};
  const adviceRow = el('div', { className: 'banner' }, `Advice quality counts — confirmed: ${advice.confirmed ?? 0}, refuted: ${advice.refuted ?? 0}, unverifiable: ${advice.unverifiable ?? 0}, skipped: ${advice.skipped ?? 0}`);

  const reviewPanel = el('form', {
    className: 'panel',
    onsubmit: async (e) => {
      e.preventDefault();
      let tiers;
      try { tiers = JSON.parse(revTiers.control.value || '{}'); }
      catch { notice('Tier reviewer/implementer JSON is invalid.', 'error'); return; }
      const projects = revProjects.control.value.split(',').map((s) => s.trim()).filter(Boolean);
      await act('Saved review settings.', () => api('/api/foreman/review-settings', {
        method: 'POST',
        body: {
          version: revData.version,
          review: {
            ...r,
            enabled: revEnabled.control.checked,
            improvementEscalation: revEscalate.control.checked,
            acceptanceFailuresSendBack: revSendBack.control.checked,
            maxConcurrent: Number(revMaxConc.control.value),
            maxFailedAttempts: Number(revMaxFail.control.value),
            improvementRounds: Number(revImpRounds.control.value),
            improvementFollowUps: Number(revImpFollow.control.value),
            escalationCorrections: Number(revEscCorr.control.value),
            capability: revCap.control.value.trim() || null,
            projects,
            tiers,
          },
        },
      }));
    },
  },
    el('div', { className: 'panel-head' }, el('h3', {}, 'Review policy'), el('span', { className: 'badge' }, `version ${revData.version}`)),
    adviceRow,
    el('div', { className: 'form-grid' },
      el('div', { className: 'span-2 btn-row' }, revEnabled.wrap, revEscalate.wrap, revSendBack.wrap),
      revMaxConc.wrap, revMaxFail.wrap, revImpRounds.wrap, revImpFollow.wrap, revEscCorr.wrap, revCap.wrap,
      revProjects.wrap, revTiers.wrap,
    ),
    el('div', { className: 'btn-row', style: 'margin-top:14px;' },
      el('button', { className: 'primary', type: 'submit' }, 'Save review settings'),
    ),
  );

  // ---- Plan Integration & Delivery Panel (preserves exact deliveryDraft invariants) ----
  const draft = deliveryDraft;
  const draftVersion = draft ? draft.version : integration.version;
  const d = draft ? draft.delivery : (integration.delivery || {});
  const intEnabled = draft ? draft.integratePlanItems : integration.integratePlanItems;
  const replaceUrlsVal = draft ? Boolean(draft.replaceDeliveryUrls) : false;

  const integrate = checkWrap('Integrate plan items onto plan branch', intEnabled);
  const delEnabled = checkWrap('Enable plan delivery (branch & PR)', d.enabled);
  const delDraftPr = checkWrap('Open PRs as draft', d.draft);
  const replaceUrls = checkWrap('Replace redacted delivery URLs', replaceUrlsVal);

  const delRemote = fieldWrap('Git remote', el('input', { type: 'text', value: d.remote ?? 'origin' }));
  const delUrl = fieldWrap('Override remote URL (optional)', el('input', { type: 'text', value: d.url ?? '', placeholder: 'https://... or ssh://...' }));
  const delProvider = fieldWrap('Delivery provider', el('input', { type: 'text', value: d.provider ?? 'github-gh' }));
  const delMerge = fieldWrap('Merge authority', el('select', {}, ['owner', 'auto'].map((v) => el('option', { value: v, selected: (d.merge ?? 'owner') === v ? 'selected' : null }, v))));
  const delSeniorMode = fieldWrap('Senior review mode', el('select', {}, ['auto', 'always'].map((v) => el('option', { value: v, selected: (d.seniorReviewMode ?? 'auto') === v ? 'selected' : null }, v))));
  const delSeniorFiles = fieldWrap('Senior review file threshold', el('input', { type: 'number', min: 1, max: 500, value: d.seniorReviewFiles ?? 20 }));
  const delFeedbackRounds = fieldWrap('Max PR feedback rounds', el('input', { type: 'number', min: 1, max: 10, value: d.prFeedbackRounds ?? 3 }));
  const delAgents = fieldWrap('Review agents (comma-separated logins)', el('input', { type: 'text', value: (d.reviewAgents || []).join(', ') }));
  const delOwners = fieldWrap('Owner logins (comma-separated)', el('input', { type: 'text', value: (d.ownerLogins || []).join(', ') }), { span2: true });
  const delProjects = fieldWrap('Per-project delivery overrides JSON', el('textarea', { rows: 4, value: JSON.stringify(d.projects || {}, null, 2), className: 'mono' }), { span2: true });

  const discardDeliveryBtn = el('button', {
    type: 'button',
    className: 'secondary sm',
    hidden: !draft,
    onclick: () => { deliveryDraft = null; discardDeliveryBtn.hidden = true; render(false); },
  }, 'Discard draft');

  const snapshotDraft = () => {
    let parsedProjects = d.projects || {};
    try { parsedProjects = JSON.parse(delProjects.control.value || '{}'); } catch { /* keep prior while typing */ }
    discardDeliveryBtn.hidden = false;
    deliveryDraft = {
      version: draftVersion,
      integratePlanItems: integrate.control.checked,
      replaceDeliveryUrls: replaceUrls.control.checked,
      delivery: {
        enabled: delEnabled.control.checked,
        remote: delRemote.control.value.trim(),
        url: delUrl.control.value.trim() || null,
        draft: delDraftPr.control.checked,
        provider: delProvider.control.value.trim(),
        merge: delMerge.control.value,
        seniorReviewMode: delSeniorMode.control.value,
        seniorReviewFiles: Number(delSeniorFiles.control.value),
        prFeedbackRounds: Number(delFeedbackRounds.control.value),
        reviewAgents: delAgents.control.value.split(',').map((s) => s.trim()).filter(Boolean),
        ownerLogins: delOwners.control.value.split(',').map((s) => s.trim()).filter(Boolean),
        projects: parsedProjects,
      },
    };
  };

  for (const ctrl of [
    integrate.control, delEnabled.control, delDraftPr.control, replaceUrls.control,
    delRemote.control, delUrl.control, delProvider.control, delMerge.control,
    delSeniorMode.control, delSeniorFiles.control, delFeedbackRounds.control,
    delAgents.control, delOwners.control, delProjects.control,
  ]) {
    ctrl.addEventListener('input', snapshotDraft);
    ctrl.addEventListener('change', snapshotDraft);
  }

  const deliveryPanel = el('form', {
    className: 'panel',
    onsubmit: async (e) => {
      e.preventDefault();
      let projObj;
      try { projObj = JSON.parse(delProjects.control.value || '{}'); }
      catch { notice('Per-project delivery overrides JSON is invalid.', 'error'); return; }
      const saved = await act('Saved plan integration & delivery settings.', () => api('/api/foreman/integration', {
        method: 'POST',
        body: {
          version: draftVersion,
          integratePlanItems: integrate.control.checked,
          replaceDeliveryUrls: replaceUrls.control.checked,
          delivery: {
            enabled: delEnabled.control.checked,
            remote: delRemote.control.value.trim(),
            url: delUrl.control.value.trim() || null,
            draft: delDraftPr.control.checked,
            provider: delProvider.control.value.trim(),
            merge: delMerge.control.value,
            seniorReviewMode: delSeniorMode.control.value,
            seniorReviewFiles: Number(delSeniorFiles.control.value),
            prFeedbackRounds: Number(delFeedbackRounds.control.value),
            reviewAgents: delAgents.control.value.split(',').map((s) => s.trim()).filter(Boolean),
            ownerLogins: delOwners.control.value.split(',').map((s) => s.trim()).filter(Boolean),
            projects: projObj,
          },
        },
      }));
      if (saved) deliveryDraft = null;
    },
  },
    el('div', { className: 'panel-head' },
      el('h3', {}, 'Plan integration & delivery'),
      el('div', { className: 'btn-row' }, discardDeliveryBtn, el('span', { className: 'badge' }, `version ${draftVersion}`)),
    ),
    draft ? el('div', { className: 'banner warn' }, 'Unsaved delivery draft active — background refreshes preserve your edits until saved or discarded.') : null,
    el('div', { className: 'form-grid' },
      el('div', { className: 'span-2 btn-row' }, integrate.wrap, delEnabled.wrap, delDraftPr.wrap, replaceUrls.wrap),
      delRemote.wrap, delUrl.wrap, delProvider.wrap, delMerge.wrap,
      delSeniorMode.wrap, delSeniorFiles.wrap, delFeedbackRounds.wrap, delAgents.wrap,
      delOwners.wrap, delProjects.wrap,
    ),
    el('div', { className: 'btn-row', style: 'margin-top:14px;' },
      el('button', { className: 'primary', type: 'submit' }, 'Save delivery settings'),
    ),
  );

  mount([head, el('div', { className: 'stack' }, reviewPanel, deliveryPanel)]);
}

// ---- Hash Detail Views ----------------------------------------------------------------------

async function renderItemDetail(id, signal) {
  const [ov, detail, reviewState, supRes] = await Promise.all([
    fetchOverview(signal),
    api(`/api/items/${encodeURIComponent(id)}`, { signal }),
    api(`/api/items/${encodeURIComponent(id)}/review`, { signal }).catch(() => null),
    api(`/api/items/${encodeURIComponent(id)}/superseded`, { signal }).catch(() => ({ attempts: [] })),
  ]);
  void ov;
  const it = detail.item;
  const post = (action, body = {}) => api(`/api/items/${encodeURIComponent(id)}/${action}`, { method: 'POST', body });

  const head = el('div', { className: 'page-head' },
    el('div', { className: 'btn-row' },
      el('button', { className: 'secondary sm', type: 'button', onclick: () => goScreen('queue') }, '← Queue'),
      el('h2', {}, `${it.id} · ${it.title}`),
      el('span', { className: stateBadgeClass(it.park_tag ? `${it.state} parked` : it.state) }, it.park_tag ? `${it.state}:${it.park_tag}` : it.state),
    ),
  );

  const editPri = fieldWrap('Priority', el('select', {}, ['P0', 'P1', 'P2', 'P3'].map((v) => el('option', { value: v, selected: it.priority === v ? 'selected' : null }, v))));
  const editLat = fieldWrap('Latency', el('select', {}, ['blocking', 'today', 'whenever'].map((v) => el('option', { value: v, selected: it.latency === v ? 'selected' : null }, v))));
  const editPaused = checkWrap('Paused', it.paused);

  const actions = el('div', { className: 'panel' },
    el('div', { className: 'panel-head' }, el('h3', {}, 'Item actions')),
    el('div', { className: 'btn-row' },
      el('button', {
        className: 'primary sm',
        type: 'button',
        onclick: async () => {
          const d = await ask({ title: `Accept ${it.id}?`, text: 'Marks this item done once you have verified the changes.', reasonRequired: false, confirmLabel: 'Accept', danger: false });
          if (d.ok) await act(`Accepted ${it.id}.`, () => post('accept', {}));
        },
      }, 'Accept'),
      el('button', {
        className: 'secondary sm',
        type: 'button',
        onclick: () => act((result) => result?.warning ? `Back in the queue. Warning: ${result.warning}` : 'Back in the queue.', () => post('requeue')),
      }, 'Requeue'),
      el('button', {
        className: 'secondary sm',
        type: 'button',
        onclick: async () => {
          const d = await ask({ title: `Park ${it.id}?`, text: 'Pauses automated dispatch until triaged.', reasonRequired: true, confirmLabel: 'Park' });
          if (d.ok) await act(`Parked ${it.id}.`, () => post('park', { reason: d.reason, tag: 'operator' }));
        },
      }, 'Park'),
      el('button', { className: 'secondary sm', type: 'button', onclick: () => act('Requested check-now.', () => post('check-now')) }, 'Check now'),
      el('button', {
        className: 'danger sm',
        type: 'button',
        onclick: async () => {
          const d = await ask({ title: `Archive ${it.id}?`, text: 'Moves the item to archived state.' });
          if (d.ok) await act(`Archived ${it.id}.`, () => post('archive'));
        },
      }, 'Archive'),
    ),
    el('form', {
      className: 'btn-row',
      style: 'margin-top:12px; padding-top:12px; border-top:1px solid var(--line); align-items:flex-end;',
      onsubmit: async (e) => {
        e.preventDefault();
        await act(`Updated settings for ${it.id}.`, () => post('edit', {
          priority: editPri.control.value,
          latency: editLat.control.value,
          paused: editPaused.control.checked,
        }));
      },
    },
      editPri.wrap, editLat.wrap, editPaused.wrap,
      el('button', { className: 'secondary sm', type: 'submit' }, 'Save fields'),
    ),
  );

  const metaPanel = el('div', { className: 'panel' },
    el('div', { className: 'panel-head' }, el('h3', {}, 'Specification & Status')),
    el('div', { className: 'kv-grid' },
      el('div', { className: 'kv-key' }, 'Project'), el('div', { className: 'kv-val' }, it.project),
      el('div', { className: 'kv-key' }, 'Goal'), el('div', { className: 'kv-val' }, it.goal_ref || '—'),
      el('div', { className: 'kv-key' }, 'Priority / Size'), el('div', { className: 'kv-val' }, `${it.priority} · ${it.size} · ${it.latency}`),
      el('div', { className: 'kv-key' }, 'Attempt / Failures'), el('div', { className: 'kv-val' }, `attempt ${it.attempt ?? 0} · failed reviews ${it.failed_reviews ?? 0}`),
      el('div', { className: 'kv-key' }, 'WP / Run'), el('div', { className: 'kv-val mono' }, `${it.wp || '—'} · ${it.run_id || '—'}`),
      el('div', { className: 'kv-key' }, 'Park reason'), el('div', { className: 'kv-val' }, it.park_reason || '—'),
      el('div', { className: 'kv-key' }, 'Allowlist'), el('div', { className: 'kv-val mono' }, (it.spec?.allowlist || []).join(', ') || '—'),
      el('div', { className: 'kv-key' }, 'Handoff'), el('div', { className: 'kv-val' }, it.spec?.handoff || '—'),
    ),
  );

  const diffPre = el('pre', { hidden: true });
  const findingInputs = (reviewState?.findings || []).map((finding) => {
    const status = el('select', {}, ['confirmed', 'refuted', 'unverifiable'].map((v) => el('option', { value: v }, v)));
    const note = el('input', { type: 'text', placeholder: 'Evidence / validation note' });
    return { finding, status, note };
  });
  const overrideFindingsIn = fieldWrap('Override findings (one per line, for Override changes)', el('textarea', { rows: 2, placeholder: 'Optional description of changes requested' }), { span2: true });
  const reviewPanel = reviewState ? el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('h3', {}, 'Operator Review'),
      el('div', { className: 'btn-row' },
        el('button', { className: 'secondary sm', type: 'button', onclick: () => act('Started operator review.', () => api(`/api/items/${encodeURIComponent(id)}/review/start`, { method: 'POST', body: { version: reviewState.version } })) }, 'Start review'),
        el('button', {
          className: 'secondary sm',
          type: 'button',
          onclick: async () => {
            try {
              const d = await api(`/api/items/${encodeURIComponent(id)}/review/diff`, { method: 'POST', body: { version: reviewState.version } });
              diffPre.textContent = d.diff || JSON.stringify(d, null, 2);
              diffPre.hidden = false;
            } catch (e) { notice(e.message, 'error'); }
          },
        }, 'Show diff'),
        el('button', { className: 'secondary sm', type: 'button', onclick: () => act('Skipped advice.', () => api(`/api/items/${encodeURIComponent(id)}/review/skip-advice`, { method: 'POST', body: { version: reviewState.version } })) }, 'Skip advice'),
        el('button', {
          className: 'secondary sm',
          type: 'button',
          onclick: async () => {
            const d = await ask({ title: 'Override review pass?', text: 'Records an operator override passing review.', reasonRequired: true, confirmLabel: 'Override pass', danger: false });
            if (d.ok) await act('Recorded review override pass.', () => api(`/api/items/${encodeURIComponent(id)}/review/override-pass`, { method: 'POST', body: { version: reviewState.version, reason: d.reason } }));
          },
        }, 'Override pass'),
        el('button', {
          className: 'danger sm',
          type: 'button',
          onclick: async () => {
            const d = await ask({ title: 'Request changes via override?', text: 'Sends the item back for a correction round with the noted findings.', reasonRequired: true, confirmLabel: 'Request changes' });
            const findings = overrideFindingsIn.control.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((text) => ({ severity: 'major', text }));
            if (d.ok) await act('Changes requested.', () => api(`/api/items/${encodeURIComponent(id)}/review/override-changes`, { method: 'POST', body: { version: reviewState.version, reason: d.reason, findings } }));
          },
        }, 'Override changes'),
      ),
    ),
    findingInputs.length ? el('form', {
      className: 'stack',
      style: 'margin-bottom:12px;',
      onsubmit: async (e) => {
        e.preventDefault();
        await act('Validated findings.', () => api(`/api/items/${encodeURIComponent(id)}/review/validate`, {
          method: 'POST',
          body: {
            version: reviewState.version,
            answers: findingInputs.map((x) => ({ id: x.finding.ref ?? x.finding.id, status: x.status.value, note: x.note.value.trim() })),
          },
        }));
      },
    },
      renderTable(
        ['Ref', 'Finding', 'Verdict', 'Note'],
        findingInputs.map((x) => el('tr', {},
          el('td', { className: 'mono' }, x.finding.ref ?? x.finding.id ?? '—'),
          el('td', { className: 'sub-cell' }, x.finding.title || x.finding.text || x.finding.summary || JSON.stringify(x.finding)),
          el('td', {}, x.status),
          el('td', {}, x.note),
        )),
      ),
      el('div', { className: 'btn-row' }, el('button', { className: 'primary sm', type: 'submit' }, 'Validate findings')),
    ) : null,
    el('div', { style: 'margin-bottom:12px;' }, overrideFindingsIn.wrap),
    el('pre', {}, JSON.stringify({ state: reviewState.state, findings: reviewState.findings, round: reviewState.round }, null, 2)),
    diffPre,
  ) : null;

  const supAttempts = supRes?.attempts || [];
  const supPanel = supAttempts.length ? el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('h3', {}, `Superseded attempts (${supAttempts.length})`),
      el('button', { className: 'secondary sm', type: 'button', onclick: () => act('Cleaned superseded attempt.', () => api(`/api/items/${encodeURIComponent(id)}/superseded/cleanup`, { method: 'POST', body: { by: 'owner' } })) }, 'Clean up'),
    ),
    el('pre', {}, JSON.stringify(supAttempts, null, 2)),
  ) : null;

  const runsPanel = el('div', { className: 'panel' },
    el('div', { className: 'panel-head' }, el('h3', {}, `Runs (${(detail.runs || []).length}) & Checks (${(detail.checks || []).length})`)),
    renderTable(
      ['Run', 'Attempt', 'Slice', 'State', 'Started', { label: 'Open', attrs: { className: 'right' } }],
      (detail.runs || []).map((r) => el('tr', {},
        el('td', { className: 'mono' }, r.run_id || '—'),
        el('td', {}, String(r.attempt)),
        el('td', { className: 'mono' }, r.slice),
        el('td', {}, el('span', { className: stateBadgeClass(r.state) }, r.state)),
        el('td', { className: 'muted' }, ago(r.started_at)),
        el('td', { className: 'right' }, r.run_id ? el('button', { className: 'secondary sm', type: 'button', onclick: () => goRoute(`#run=${encodeURIComponent(r.run_id)}`) }, 'Logs') : '—'),
      )),
      'No runs yet.',
    ),
  );

  const trigIn = fieldWrap('Trigger', el('input', { type: 'text', placeholder: 'When does this lesson apply?' }));
  const lessonIn = fieldWrap('Lesson', el('input', { type: 'text', placeholder: 'What went wrong or what to remember?' }));
  const guardIn = fieldWrap('Guard / Check', el('input', { type: 'text', placeholder: 'How to verify it does not recur' }), { span2: true });
  const learnPanel = el('form', {
    className: 'panel',
    onsubmit: async (e) => {
      e.preventDefault();
      await act(`Added learning for ${it.project}.`, () => api(`/api/items/${encodeURIComponent(id)}/learning`, {
        method: 'POST',
        body: { trigger: trigIn.control.value.trim(), lesson: lessonIn.control.value.trim(), guard: guardIn.control.value.trim() },
      }));
    },
  },
    el('div', { className: 'panel-head' }, el('h3', {}, 'Capture learning from this item')),
    el('div', { className: 'form-grid' }, trigIn.wrap, lessonIn.wrap, guardIn.wrap),
    el('div', { className: 'btn-row', style: 'margin-top:12px;' }, el('button', { className: 'secondary sm', type: 'submit' }, 'Save learning')),
  );

  mount([head, el('div', { className: 'stack' }, actions, metaPanel, reviewPanel, supPanel, runsPanel, learnPanel)]);
}

async function renderPlanDetail(id, signal) {
  const [ov, plan] = await Promise.all([
    fetchOverview(signal),
    api(`/api/plans/${encodeURIComponent(id)}`, { signal }),
  ]);
  void ov;
  const head = el('div', { className: 'page-head' },
    el('div', { className: 'btn-row' },
      el('button', { className: 'secondary sm', type: 'button', onclick: () => goScreen('plans') }, '← Plans'),
      el('h2', {}, `Plan ${plan.id}`),
      el('span', { className: stateBadgeClass(plan.state) }, plan.state),
    ),
  );

  const headShaIn = fieldWrap('Head SHA (for delivery review / PR feedback)', el('input', { type: 'text', value: plan.delivery_head_sha || '', placeholder: '40-char commit sha' }));
  const receiptIn = fieldWrap('Review receipt hash (optional)', el('input', { type: 'text', placeholder: 'sha256 receipt' }));
  const reviewReasonIn = fieldWrap('Reason / Note', el('input', { type: 'text', placeholder: 'Summary or feedback resolution note' }), { span2: true });

  const actionPanel = el('div', { className: 'panel' },
    el('div', { className: 'panel-head' }, el('h3', {}, 'Plan lifecycle & delivery review')),
    el('div', { className: 'form-grid' }, headShaIn.wrap, receiptIn.wrap, reviewReasonIn.wrap),
    el('div', { className: 'btn-row', style: 'margin-top:12px;' },
      plan.state === 'proposed' ? el('button', {
        className: 'primary sm',
        type: 'button',
        onclick: async () => {
          const d = await ask({ title: `Approve plan ${plan.id}?`, text: `Approve with SHA ${shortSha(plan.sha256)} so Foreman can dispatch its items.`, detail: `sha256: ${plan.sha256}`, confirmLabel: 'Approve plan', danger: false });
          if (d.ok) await act(`Approved plan ${plan.id}.`, () => api(`/api/plans/${encodeURIComponent(plan.id)}/approve`, { method: 'POST', body: { sha256: plan.sha256 } }));
        },
      }, 'Approve plan') : null,
      el('button', {
        className: 'primary sm',
        type: 'button',
        onclick: () => act(`Approved delivery review for ${plan.id}.`, () => api(`/api/plans/${encodeURIComponent(plan.id)}/review`, { method: 'POST', body: { decision: 'approve', headSha: headShaIn.control.value, receiptHash: receiptIn.control.value || null, reason: reviewReasonIn.control.value } })),
      }, 'Approve delivery'),
      el('button', {
        className: 'danger sm',
        type: 'button',
        onclick: () => act(`Rejected delivery review for ${plan.id}.`, () => api(`/api/plans/${encodeURIComponent(plan.id)}/review`, { method: 'POST', body: { decision: 'reject', headSha: headShaIn.control.value, reason: reviewReasonIn.control.value } })),
      }, 'Reject delivery'),
      el('button', {
        className: 'secondary sm',
        type: 'button',
        onclick: () => act(`Resolved PR feedback on ${plan.id}.`, () => api(`/api/plans/${encodeURIComponent(plan.id)}/feedback-resolve`, { method: 'POST', body: { headSha: headShaIn.control.value, note: reviewReasonIn.control.value } })),
      }, 'Resolve PR feedback'),
      el('button', {
        className: 'danger sm',
        type: 'button',
        onclick: async () => {
          const d = await ask({ title: `Abandon plan ${plan.id}?`, text: 'Stops remaining delivery for this plan.', reasonRequired: false, confirmLabel: 'Abandon plan' });
          if (d.ok) await act(`Abandoned plan ${plan.id}.`, () => api(`/api/plans/${encodeURIComponent(plan.id)}/abandon`, { method: 'POST', body: { reason: reviewReasonIn.control.value, force: false } }));
        },
      }, 'Abandon'),
    ),
  );

  const itemsTable = renderTable(
    ['State', 'Item', 'Title'],
    (plan.items || []).map((pi) => el('tr', {},
      el('td', {}, el('span', { className: stateBadgeClass(pi.state) }, pi.state || 'planned')),
      el('td', { className: 'mono' }, pi.id ? el('a', { href: `#item=${encodeURIComponent(pi.id)}` }, pi.id) : (pi.localId || '—')),
      el('td', {}, pi.title || pi.item?.title || '—'),
    )),
    'No items in plan.',
  );

  mount([head, el('div', { className: 'stack' }, actionPanel, itemsTable)]);
}

async function renderRunDetail(id, signal) {
  const [ov, runRes] = await Promise.all([
    fetchOverview(signal),
    api(`/api/runs/${encodeURIComponent(id)}`, { signal }),
  ]);
  void ov;
  const run = runRes.run;
  let stream = 'stdout';
  const logBox = el('pre', {}, 'Loading log...');

  async function loadLog(sName) {
    stream = sName;
    try {
      const d = await api(`/api/runs/${encodeURIComponent(id)}/log?stream=${stream}&tail=160`, { signal: navAbort?.signal });
      logBox.textContent = (d.lines || []).join('\n') || '(empty)';
    } catch (e) {
      if (e.name !== 'AbortError') logBox.textContent = e.message;
    }
  }
  loadLog('stdout');

  const head = el('div', { className: 'page-head' },
    el('div', { className: 'btn-row' },
      el('button', { className: 'secondary sm', type: 'button', onclick: () => goScreen('runs') }, '← Runs'),
      el('h2', {}, `Run ${run.id}`),
      el('span', { className: stateBadgeClass(run.status) }, run.status),
    ),
  );

  const summary = el('div', { className: 'panel' },
    el('div', { className: 'kv-grid' },
      el('div', { className: 'kv-key' }, 'Item'), el('div', { className: 'kv-val mono' }, runRes.item ? el('a', { href: `#item=${encodeURIComponent(runRes.item)}` }, runRes.item) : '—'),
      el('div', { className: 'kv-key' }, 'CLI / Model'), el('div', { className: 'kv-val mono' }, `${run.cli || '—'} · ${run.model_canonical || '—'}`),
      el('div', { className: 'kv-key' }, 'Lane / Reason'), el('div', { className: 'kv-val' }, `${run.lane || '—'}${run.reason ? ` · ${run.reason}` : ''}`),
      el('div', { className: 'kv-key' }, 'Work dir'), el('div', { className: 'kv-val mono' }, run.dir || '—'),
    ),
  );

  const logPanel = el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('h3', {}, 'Logs & Result'),
      el('div', { className: 'btn-row' },
        ...['stdout', 'stderr', 'keeper'].map((sName) => el('button', { className: 'secondary sm', type: 'button', onclick: () => loadLog(sName) }, sName)),
        el('button', {
          className: 'secondary sm',
          type: 'button',
          onclick: async () => {
            try {
              const res = await api(`/api/runs/${encodeURIComponent(id)}/result`, { signal: navAbort?.signal });
              logBox.textContent = typeof res.result === 'string' ? res.result : JSON.stringify(res.result, null, 2);
            } catch (e) {
              if (e.name !== 'AbortError') logBox.textContent = e.message;
            }
          },
        }, 'Result'),
      ),
    ),
    logBox,
  );

  mount([head, el('div', { className: 'stack' }, summary, logPanel)]);
}

// ---- Navigation & Lifecycle -----------------------------------------------------------------

function parseHash() {
  const h = location.hash || '';
  if (h.startsWith('#item=')) return { type: 'item', id: decodeURIComponent(h.slice(6)) };
  if (h.startsWith('#plan=')) return { type: 'plan', id: decodeURIComponent(h.slice(6)) };
  if (h.startsWith('#run=')) return { type: 'run', id: decodeURIComponent(h.slice(5)) };
  return null;
}

function goRoute(hash) {
  location.hash = hash;
}

function goScreen(name) {
  state.screen = name;
  state.route = null;
  deliveryDraft = null;
  if (location.hash) history.replaceState(null, '', '#');
  $('tabs')?.classList.remove('open');
  $('nav-toggle')?.setAttribute('aria-expanded', 'false');
  render(true);
}

let renderGen = 0;

async function render(scrollTop = false) {
  const myGen = ++renderGen;
  if (navAbort) navAbort.abort();
  navAbort = new AbortController();
  const signal = navAbort.signal;

  state.route = parseHash();
  updateActiveNav();
  if (scrollTop) window.scrollTo({ top: 0 });

  try {
    if (state.route?.type === 'item') await renderItemDetail(state.route.id, signal);
    else if (state.route?.type === 'plan') await renderPlanDetail(state.route.id, signal);
    else if (state.route?.type === 'run') await renderRunDetail(state.route.id, signal);
    else if (state.screen === 'activity') await renderActivity(signal);
    else if (state.screen === 'queue') await renderQueue(signal);
    else if (state.screen === 'plans') await renderPlans(signal);
    else if (state.screen === 'runs') await renderRuns(signal);
    else if (state.screen === 'claims') await renderClaims(signal);
    else if (state.screen === 'worktrees') await renderWorktrees(signal);
    else if (state.screen === 'projects') await renderProjects(signal);
    else if (state.screen === 'settings') await renderSettings(signal);
    else await renderOverview(signal);
  } catch (e) {
    if (e.name === 'AbortError' || myGen !== renderGen) return;
    setConnection(false, 'ERROR');
    notice(e.message || 'Failed to load screen', 'error');
  }
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (wtRetryTimer) { clearTimeout(wtRetryTimer); wtRetryTimer = null; }
  clearTimeout(wtRefreshAfterCleanupTimer);
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if ($('confirm')?.open) return;
    if (state.screen === 'settings' || state.queueFormOpen || state.route) {
      fetchOverview().catch(() => {});
    } else if (state.screen === 'overview' || state.screen === 'queue' || state.screen === 'runs') {
      render(false);
    } else {
      fetchOverview().catch(() => {});
    }
  }, 5000);
}

async function enterApp(csrf, passwordConfigured) {
  state.csrf = csrf;
  $('login').hidden = true;
  $('app').hidden = false;
  $('signout').hidden = !passwordConfigured;
  notice('');
  startPolling();
  await render(true);
}

async function boot() {
  for (const btn of document.querySelectorAll('#tabs .tab')) {
    btn.onclick = () => goScreen(btn.dataset.screen);
  }
  $('nav-toggle').onclick = () => {
    const open = $('tabs').classList.toggle('open');
    $('nav-toggle').setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  window.addEventListener('hashchange', () => render(true));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !$('app').hidden) {
      fetchOverview().catch(() => {});
    }
  });

  const cfg = await api('/api/auth/config');
  try {
    const sess = await api('/api/auth/session');
    if (sess?.authenticated) {
      await enterApp(sess.csrf_token || '', cfg.password);
      return;
    }
  } catch { /* show login */ }

  showLogin('');
  $('login-form').onsubmit = async (e) => {
    e.preventDefault();
    $('login-error').textContent = '';
    try {
      const res = await api('/api/auth/login', { method: 'POST', body: { password: $('password').value } });
      $('password').value = '';
      await enterApp(res.csrf_token || '', cfg.password);
    } catch (err) {
      $('login-error').textContent = err.message || 'Sign in failed';
    }
  };
  $('signout').onclick = async () => {
    try { await api('/api/auth/logout', { method: 'POST', body: {} }); } catch { /* ignore */ }
    showLogin('');
  };
}

// Re-bind signout even when auto-entered via open loopback session
document.addEventListener('DOMContentLoaded', () => {
  $('signout').onclick = async () => {
    try { await api('/api/auth/logout', { method: 'POST', body: {} }); } catch { /* ignore */ }
    showLogin('');
  };
  boot().catch((e) => showLogin(e.message));
});
