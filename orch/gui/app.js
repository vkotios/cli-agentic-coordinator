// orch control-plane GUI. Plain ES module, no build step. Everything shown from the server is
// rendered with textContent, never as markup. Destructive actions use the native <dialog>, name
// their target and consequence, focus Cancel first, and (where a reason is recorded) require one.
const $ = (id) => document.getElementById(id);
const SCREENS = ['overview', 'queue', 'claims', 'runs', 'worktrees'];
let csrf = '';
let screen = 'overview';
let epoch = 0;          // bumps on sign-in/out so a late response never repopulates a closed session
let timer = null;
let busy = false;       // a refresh is in flight (polls never overlap)
let lastHtml = '';      // the rendered screen; an unchanged poll leaves the DOM alone
let authHasPassword = false;
let deliveryFormDirty = false;
let deliveryDraft = null;
let refreshSeq = 0;
const ui = { expanded: new Set(), expandedPlans: new Set(), focusPlan: null, project: '', state: '', runDetail: null, stream: 'stdout', job: null, preview: null };

function applyHashRoute() {
  const raw = (window.location.hash || '').replace(/^#/, '');
  try {
    if (raw.startsWith('item=')) {
      const id = decodeURIComponent(raw.slice(5));
      if (id) {
        screen = 'queue';
        ui.project = '';
        ui.state = '';
        ui.expanded.add(id);
        screenChanged = true;
      }
    } else if (raw.startsWith('plan=')) {
      const id = decodeURIComponent(raw.slice(5));
      if (id) {
        screen = 'overview';
        ui.expandedPlans.add(id);
        ui.focusPlan = id;
        screenChanged = true;
      }
    }
  } catch {
    // Ignore malformed percent-encoding in hash fragments (m3).
  }
}
window.addEventListener('hashchange', () => { applyHashRoute(); if (!$('app').hidden) refresh(true); });

const safeExternalHref = (raw) => {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch { return null; }
};

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'text') node.textContent = v;
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c.nodeType ? c : document.createTextNode(String(c)));
  return node;
}
const notice = (text) => { $('notice').textContent = text || ''; };
// Coarse on purpose: a time that changes every second would change the page on every poll.
const ago = (iso) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  return s < 60 ? 'under a minute ago' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86400)} d ago`;
};

async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
  const my = epoch;
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') headers['X-CSRF-Token'] = csrf;
  const response = await fetch(path, { method, headers, credentials: 'same-origin', ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  let data;
  try { data = await response.json(); } catch { data = { error: 'The server sent an unreadable answer.' }; }
  if (my !== epoch) throw new Error('Connection changed.');
  if (!response.ok) {
    if (response.status === 401) signedOut('Session expired. Sign in again.');
    const error = new Error(data.error || `HTTP ${response.status}`);
    error.code = data.code || null;
    error.details = data.details || null;
    throw error;
  }
  return data;
}

// ---- dialog ----------------------------------------------------------------------------------

let resolveDialog = null;
function ask({ title, text, action = 'Continue', detail = null, reason = false, maxLength = 500 }) {
  if (resolveDialog) return Promise.resolve(null);
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-detail').hidden = !detail;
  $('confirm-detail').textContent = detail || '';
  $('confirm-reason-field').hidden = !reason;
  $('confirm-reason').maxLength = maxLength;
  $('confirm-reason').value = '';
  $('confirm-accept').textContent = action;
  $('confirm-accept').disabled = reason;
  return new Promise((resolve) => { resolveDialog = resolve; $('confirm').showModal(); $('confirm-cancel').focus(); });
}
function closeDialog(ok) {
  const resolve = resolveDialog; resolveDialog = null;
  const reason = $('confirm-reason').value.trim();
  $('confirm').close();
  resolve?.(ok ? { reason } : null);
}
$('confirm-cancel').onclick = () => closeDialog(false);
$('confirm-accept').onclick = () => closeDialog(true);
$('confirm-reason').addEventListener('input', () => { $('confirm-accept').disabled = !$('confirm-reason').value.trim(); });
$('confirm').addEventListener('cancel', (e) => { e.preventDefault(); closeDialog(false); });

async function act(label, fn) {
  const my = epoch;
  try {
    const result = await fn();
    if (my === epoch) { notice(typeof label === 'function' ? label(result) : label); await refresh(true); }
    return result;
  } catch (error) {
    if (my === epoch) {
      if (error.code === 'foreman-plan-delivering') {
        notice(`Cannot modify while a plan for this goal is delivering; abandon the plan first or wait for it to merge. (${error.message})`);
      } else {
        notice(error.details?.length ? `${error.message}` : error.message);
      }
    }
    return null;
  }
}

// ---- sign in ---------------------------------------------------------------------------------

function signedOut(message = '') {
  epoch += 1; csrf = ''; clearInterval(timer); timer = null;
  deliveryFormDirty = false; deliveryDraft = null;
  $('login').hidden = false; $('app').hidden = true; $('signout').hidden = true;
  $('connection').textContent = 'DISCONNECTED'; $('connection').className = 'badge';
  $('login-error').textContent = message; $('password').value = '';
  if ($('confirm').open) $('confirm').close();
}
async function signedIn(session) {
  epoch += 1; csrf = session.csrf_token;
  applyHashRoute();
  $('login').hidden = true; $('app').hidden = false; $('signout').hidden = false;
  $('connection').textContent = 'CONNECTED'; $('connection').className = 'badge';
  await refresh(true);
  clearInterval(timer);
  timer = setInterval(() => refresh(false), 3000);
}
$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const password = $('password').value; $('password').value = '';
  if (!password) { $('login-error').textContent = 'Enter the password.'; $('password').focus(); return; }
  $('login-submit').disabled = true;
  try {
    const response = await fetch('/api/auth/login', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    $('login-error').textContent = '';
    await signedIn(data);
  } catch (error) { $('login-error').textContent = error.message; $('password').focus(); }
  finally { $('login-submit').disabled = false; }
});
$('signout').onclick = async () => { try { await api('/api/auth/logout', {}); } catch { /* signing out anyway */ } signedOut('Signed out.'); };

let screenChanged = true;
for (const tab of document.querySelectorAll('.tab')) tab.addEventListener('click', () => { screen = tab.dataset.screen; ui.runDetail = null; deliveryFormDirty = false; deliveryDraft = null; screenChanged = true; refresh(true); });

// ---- screens ---------------------------------------------------------------------------------

async function refresh(force) {
  if ($('app').hidden || (busy && !force)) return;
  busy = true;
  const my = epoch;
  const seq = ++refreshSeq;
  const targetScreen = screen;
  try {
    for (const tab of document.querySelectorAll('.tab')) tab.setAttribute('aria-current', String(tab.dataset.screen === targetScreen));
    // A form the person is typing in or a dirty delivery form is never rebuilt under them on background polls.
    if (!force && ((targetScreen === 'overview' && deliveryFormDirty) || (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) && $('screen').contains(document.activeElement)))) return;
    const view = await ({ overview, queue, claims, runs, worktrees }[targetScreen])();
    if (my !== epoch || seq !== refreshSeq || screen !== targetScreen) return;
    // Replace the DOM only when something changed: a button must not be swapped between the pointer
    // going down and coming up, and a poll should not flicker.
    if (force && screenChanged || view.outerHTML !== lastHtml) { $('screen').replaceChildren(view); lastHtml = view.outerHTML; }
    if (targetScreen === 'overview' && ui.focusPlan) {
      const focusId = ui.focusPlan;
      ui.focusPlan = null;
      const target = document.getElementById(`plan-${focusId}`);
      if (target) {
        target.classList.add('highlight');
        target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } else {
        ui.expandedPlans.delete(focusId);
        notice(`Plan ${focusId} not found.`);
      }
    }
    screenChanged = false;
    $('connection').textContent = 'CONNECTED'; $('connection').className = 'badge';
  } catch (error) {
    if (my === epoch && seq === refreshSeq) { $('connection').textContent = 'UNAVAILABLE'; $('connection').className = 'badge warn'; notice(`${error.message} Retrying.`); }
  } finally {
    if (seq === refreshSeq) busy = false;
  }
}

const stateChip = (state, tag) => el('span', { class: `state ${state}`, text: tag ? `${state}:${tag}` : state });

async function overview() {
  const [o, reviewSettings, integration, plansData] = await Promise.all([api('/api/overview'), api('/api/foreman/review-settings'), api('/api/foreman/integration'), api('/api/plans')]);
  const learningSets = await Promise.all(o.projects.map(p => api(`/api/projects/${p.id}/learnings`)));
  const review = reviewSettings.review;
  const switchField = (label, value) => { const control = el('input', { type: 'checkbox', checked: value }); return { control, view: el('label', {}, control, ` ${label}`) }; };
  const enabled = switchField('Enable review', review.enabled);
  const draft = deliveryDraft;
  const draftVersion = draft ? draft.version : integration.version;
  const integrate = switchField('Integrate reviewed plan items onto plan branches', draft ? draft.integratePlanItems : integration.integratePlanItems);
  const projects = o.projects.map(p => ({ id: p.id, ...switchField(p.id, review.projects.includes(p.id)) }));
  const booleans = ['improvementEscalation', 'acceptanceFailuresSendBack'].map(key => ({ key, ...switchField(key, review[key]) }));
  const numbers = ['maxConcurrent', 'maxFailedAttempts', 'improvementRounds', 'improvementFollowUps', 'escalationCorrections'].map(key => {
    const control = el('input', { type: 'number', min: '1', max: '1000', value: String(review[key]), 'aria-label': key });
    return { key, control, view: el('label', {}, key, control) };
  });
  const capability = el('input', { value: review.capability || '', 'aria-label': 'Review capability' });
  const structured = ['riskPaths', 'tiers'].map(key => {
    const control = el('textarea', { rows: key === 'tiers' ? '12' : '5', 'aria-label': key });
    control.value = JSON.stringify(review[key], null, 2);
    return { key, control, view: el('label', {}, `${key} (JSON)`, control) };
  });
  const tierPicker = el('select', { 'aria-label': 'Review tier' }, ['T1', 'T2', 'T3'].map(t => el('option', { value: t, text: t })));
  const rolePicker = el('select', { 'aria-label': 'Review role' }, ['reviewers', 'implementers'].map(r => el('option', { value: r, text: r })));
  const rosterPicker = el('select', { 'aria-label': 'Roster model' }, (reviewSettings.roster || []).map((m, i) => el('option', { value: String(i), text: `${m.cli} / ${m.model} · cost ${m.cost_class || 'unknown'}` })));
  const routeProfile = el('input', { 'aria-label': 'Routing profile', placeholder: 'Routing profile (if required)' });
  const addRoute = el('button', { type: 'button', onclick: () => {
    const model = (reviewSettings.roster || [])[Number(rosterPicker.value)];
    const workload = rolePicker.value === 'reviewers' ? 'review' : 'implement';
    if (!model || !model.workloads?.includes(workload)) { notice('Choose a roster model with the selected workload.'); return; }
    const editor = structured.find(x => x.key === 'tiers').control;
    try {
      const tiers = JSON.parse(editor.value), route = { cli: model.cli, model: model.model };
      if (routeProfile.value.trim()) route.profile = routeProfile.value.trim();
      tiers[tierPicker.value] ??= { reviewers: [], implementers: [] };
      tiers[tierPicker.value][rolePicker.value] ??= [];
      tiers[tierPicker.value][rolePicker.value].push(route);
      editor.value = JSON.stringify(tiers, null, 2);
    } catch { notice('Fix the tier JSON before adding a route.'); }
  } }, 'Add roster route');
  const f = o.foreman;
  const card = (title, ...kids) => el('article', { class: 'card' }, el('h2', { text: title }), ...kids);
  const counts = el('div', { class: 'chips' }, Object.entries(o.counts).map(([k, n]) => el('span', { class: 'chip' }, `${k} `, el('b', { text: n }))));
  const lane = o.lane;
  const gateway = o.igm == null ? el('p', { class: 'small', text: 'No gateway configured. Set one with: orch foreman settings --igmUrl <url>' })
    : o.igm.error ? el('p', { class: 'error', text: `Gateway unreachable: ${o.igm.error}` })
      : el('div', {}, el('div', { class: 'big', text: o.igm.chat_slots ? `${o.igm.chat_slots.total - (o.igm.chat_slots.available ?? 0)}/${o.igm.chat_slots.total} slots busy` : 'slots unknown' }),
        el('p', { class: 'small', text: `${o.igm.loaded_model || 'no model'} · queued ${o.igm.admission?.queue?.length ?? 0} · mode ${o.igm.admission?.mode ?? '?'} · reserved ${o.igm.admission?.reserved_now ?? 0}` }));
  const plans = plansData.plans || [];
  const planDetails = new Map(await Promise.all(plans.filter((p) => ui.expandedPlans.has(p.id)).map(async (p) => [p.id, await api(`/api/plans/${encodeURIComponent(p.id)}`).catch(() => null)])));
  const delivery = integration.delivery || {};
  const registeredProjectIds = integration.registeredProjects || o.projects.map((p) => p.id);
  const initialDeliveryUrl = draft ? draft.initialUrl : (delivery.url || '');
  const deliveryEnabled = switchField('Enable delivery', draft ? draft.enabled : delivery.enabled === true);
  const deliveryDraftSwitch = switchField('Create PRs as drafts', draft ? draft.draft : delivery.draft === true);
  const deliveryRemote = el('input', { value: draft ? draft.remote : (delivery.remote || 'origin'), 'aria-label': 'Delivery remote' });
  const deliveryUrl = el('input', { value: draft ? draft.url : initialDeliveryUrl, placeholder: 'https://github.com/org/repo.git', 'aria-label': 'Delivery URL' });
  const deliveryProvider = el('input', { value: draft ? draft.provider : (delivery.provider || 'github-gh'), 'aria-label': 'Delivery provider' });
  const deliveryMerge = el('select', { 'aria-label': 'Merge policy' }, ['owner', 'auto'].map((m) => el('option', { value: m, text: m, selected: m === (draft ? draft.merge : (delivery.merge || 'owner')) })));
  const deliveryReviewMode = el('select', { 'aria-label': 'Senior review mode' }, ['auto', 'always'].map((m) => el('option', { value: m, text: m, selected: m === (draft ? draft.seniorReviewMode : (delivery.seniorReviewMode || 'auto')) })));
  const deliveryReviewFiles = el('input', { type: 'number', min: '1', max: '500', value: String(draft ? draft.seniorReviewFiles : (delivery.seniorReviewFiles ?? 20)), 'aria-label': 'Senior review file threshold' });
  const deliveryFeedbackRounds = el('input', { type: 'number', min: '1', max: '10', value: String(draft ? draft.prFeedbackRounds : (delivery.prFeedbackRounds ?? 3)), 'aria-label': 'PR feedback rounds' });
  const deliveryAgents = el('input', { value: draft ? draft.reviewAgents : (delivery.reviewAgents || []).join(', '), placeholder: 'coderabbitai[bot], ...', 'aria-label': 'Review agents' });
  const deliveryOwners = el('input', { value: draft ? draft.ownerLogins : (delivery.ownerLogins || []).join(', '), placeholder: 'owner login(s)', 'aria-label': 'Owner logins' });
  const deliveryProjects = registeredProjectIds.map((pid) => {
    const pDraft = draft?.projects?.[pid];
    const sw = switchField(pid, pDraft ? pDraft.enabled : Boolean(delivery.projects && Object.hasOwn(delivery.projects, pid)));
    const existingMerge = pDraft ? pDraft.merge : (delivery.projects?.[pid]?.merge || 'inherit');
    const mergeSel = el('select', { 'aria-label': `Merge policy for ${pid}` }, ['inherit', 'owner', 'auto'].map((m) => el('option', { value: m, text: m === 'inherit' ? 'inherit default' : m, selected: m === existingMerge })));
    return { id: pid, ...sw, mergeSel, row: el('div', { class: 'row' }, sw.view, mergeSel) };
  });
  const discardDeliveryBtn = el('button', {
    type: 'button',
    class: 'secondary small',
    hidden: !draft,
    onclick: () => {
      deliveryFormDirty = false;
      deliveryDraft = null;
      screenChanged = true;
      refresh(true);
    },
  }, 'Discard edits');
  const syncDeliveryDraft = () => {
    deliveryFormDirty = true;
    discardDeliveryBtn.hidden = false;
    /** @type {Record<string, { enabled: boolean, merge: string }>} */
    const projDraft = {};
    for (const p of deliveryProjects) {
      projDraft[p.id] = { enabled: p.control.checked, merge: p.mergeSel.value };
    }
    deliveryDraft = {
      version: draftVersion,
      integratePlanItems: integrate.control.checked,
      enabled: deliveryEnabled.control.checked,
      draft: deliveryDraftSwitch.control.checked,
      remote: deliveryRemote.value,
      initialUrl: initialDeliveryUrl,
      url: deliveryUrl.value,
      provider: deliveryProvider.value,
      merge: deliveryMerge.value,
      seniorReviewMode: deliveryReviewMode.value,
      seniorReviewFiles: deliveryReviewFiles.value,
      prFeedbackRounds: deliveryFeedbackRounds.value,
      reviewAgents: deliveryAgents.value,
      ownerLogins: deliveryOwners.value,
      projects: projDraft,
    };
  };
  const bindDirty = (node, eventName = 'input') => { node.addEventListener(eventName, syncDeliveryDraft); return node; };
  bindDirty(integrate.control, 'change');
  bindDirty(deliveryEnabled.control, 'change');
  bindDirty(deliveryDraftSwitch.control, 'change');
  bindDirty(deliveryRemote);
  bindDirty(deliveryUrl);
  bindDirty(deliveryProvider);
  bindDirty(deliveryMerge, 'change');
  bindDirty(deliveryReviewMode, 'change');
  bindDirty(deliveryReviewFiles);
  bindDirty(deliveryFeedbackRounds);
  bindDirty(deliveryAgents);
  bindDirty(deliveryOwners);
  for (const p of deliveryProjects) {
    bindDirty(p.control, 'change');
    bindDirty(p.mergeSel, 'change');
  }
  const withBusyButton = (btn, fn) => async () => {
    btn.disabled = true;
    try { await fn(); } finally { if (btn.isConnected) btn.disabled = false; }
  };
  const planRows = plans.map((p) => {
    const open = ui.expandedPlans.has(p.id);
    const detail = planDetails.get(p.id);
    const row = el('div', { id: `plan-${p.id}` },
      el('div', { class: 'item' }, stateChip(p.state),
        el('span', { class: 'grow' }, el('b', { text: p.id }), ` · ${p.project}/${p.goal}`, p.branch ? ` · ${p.branch}` : '', p.head_sha ? ` · ${p.head_sha.slice(0, 8)}` : '', p.pr_number ? ` · PR #${p.pr_number}` : ''),
        el('button', { class: 'secondary small', 'aria-expanded': String(open), onclick: () => { if (open) ui.expandedPlans.delete(p.id); else ui.expandedPlans.add(p.id); screenChanged = true; refresh(true); } }, open ? 'Hide' : 'Details')));
    if (open && detail) {
      const prHref = safeExternalHref(detail.pr?.url);
      const awaitingReview = p.state === 'plan-review' || (p.state === 'pr-open' && detail.deliveryState?.status === 'plan-review-required');
      const livePlan = ['approved', 'integrating', 'plan-review', 'pr-open'].includes(p.state);
      const actionBtns = [];
      if (authHasPassword && awaitingReview && detail.receipt?.receiptHash && p.head_sha) {
        const approveBtn = el('button', { class: 'small' }, 'Approve review');
        approveBtn.onclick = withBusyButton(approveBtn, async () => {
          const answer = await ask({ title: `Approve senior review for ${p.id}?`, text: `Type the receipt sha256 (${detail.receipt.receiptHash}) to approve head ${p.head_sha.slice(0, 8)}.`, action: 'Approve review', detail: JSON.stringify(detail.receipt, null, 2), reason: true });
          if (answer) await act(`Senior review approved for ${p.id}.`, () => api(`/api/plans/${encodeURIComponent(p.id)}/review`, { decision: 'approve', headSha: p.head_sha, receiptHash: answer.reason }));
        });
        const rejectBtn = el('button', { class: 'danger small' }, 'Reject review…');
        rejectBtn.onclick = withBusyButton(rejectBtn, async () => {
          const answer = await ask({ title: `Reject senior review for ${p.id}?`, text: 'Record why this plan revision needs rework.', action: 'Reject review', reason: true, maxLength: 200 });
          if (answer) await act(`Senior review rejected for ${p.id}.`, () => api(`/api/plans/${encodeURIComponent(p.id)}/review`, { decision: 'reject', headSha: p.head_sha, reason: answer.reason }));
        });
        actionBtns.push(approveBtn, rejectBtn);
      }
      if (authHasPassword && detail.feedback?.pendingBlocking && p.head_sha) {
        const resolveBtn = el('button', { class: 'secondary small' }, 'Resolve feedback…');
        resolveBtn.onclick = withBusyButton(resolveBtn, async () => {
          const answer = await ask({ title: `Resolve PR feedback for ${p.id}?`, text: `Mark feedback resolved on head ${p.head_sha.slice(0, 8)}.`, action: 'Resolve feedback', reason: true, maxLength: 200 });
          if (answer) await act(`Feedback resolved for ${p.id}.`, () => api(`/api/plans/${encodeURIComponent(p.id)}/feedback-resolve`, { headSha: p.head_sha, note: answer.reason }));
        });
        actionBtns.push(resolveBtn);
      }
      if (authHasPassword && livePlan) {
        const abandonBtn = el('button', { class: 'danger small' }, 'Abandon…');
        abandonBtn.onclick = withBusyButton(abandonBtn, async () => {
          const answer = await ask({ title: `Abandon plan ${p.id}?`, text: 'The plan becomes failed and stops dispatching.', action: 'Abandon plan', reason: true, maxLength: 200 });
          if (answer) await act(`Plan ${p.id} abandoned.`, () => api(`/api/plans/${encodeURIComponent(p.id)}/abandon`, { reason: answer.reason }));
        });
        actionBtns.push(abandonBtn);
      }
      const intShaByItem = new Map();
      for (const d of detail.deliveries || []) {
        if (d.kind === 'integrate' && d.state === 'done' && d.item && (d.to_sha || d.target_sha)) {
          intShaByItem.set(d.item, d.to_sha || d.target_sha);
        }
      }
      const failedChecks = Array.isArray(detail.planChecks?.results)
        ? detail.planChecks.results.filter((r) => !r.ok).map((r) => r.command || r.id).filter(Boolean)
        : [];
      row.append(el('div', { class: 'detail' },
        el('div', { class: 'small', text: `branch ${p.branch || 'none'} · base ${p.base || 'none'} · head ${p.head_sha || 'none'}` }),
        prHref ? el('div', { class: 'small' }, 'PR: ', el('a', { href: prHref, target: '_blank', rel: 'noopener noreferrer', text: detail.pr.url })) : null,
        detail.deliveryState ? el('p', { class: 'error', text: `Delivery state (${detail.deliveryState.status}): ${detail.deliveryState.error || detail.deliveryState.reason || ''}` }) : null,
        detail.planChecks ? el('div', { class: 'small', text: `Plan checks: ${detail.planChecks.ok ? 'passed' : 'failed'}${failedChecks.length ? ` (${failedChecks.join(', ')})` : ''}` }) : null,
        detail.receipt ? el('div', { class: 'small', text: `Receipt ${detail.receipt.receiptHash?.slice(0, 12) || '?'} · seniorReview: ${detail.receipt.seniorReview?.verdict || 'unknown'}${(detail.receipt.seniorReview?.triggers || []).length ? ` (${detail.receipt.seniorReview.triggers.join(', ')})` : ''}` }) : null,
        detail.feedback?.pendingBlocking ? el('div', { class: 'small', text: `Pending PR feedback round ${detail.feedback.round}/${delivery.prFeedbackRounds ?? 3} (${(detail.feedback.items || []).length} item(s))` }) : null,
        el('div', { class: 'small', text: `Items (${detail.items.length}): ${detail.items.map((i) => { const s = intShaByItem.get(i.id); return `${i.id}:${i.state}${s ? '@' + s.slice(0, 8) : ''}`; }).join(', ') || 'none'}` }),
        actionBtns.length ? el('div', { class: 'actions' }, actionBtns) : (!authHasPassword && livePlan ? el('p', { class: 'small', text: 'Set a GUI password to run plan delivery actions.' }) : null)));
    }
    return row;
  });
  const goals = o.goals.map((g) => {
    const done = g.progress?.done ?? 0;
    const total = g.progress?.total ?? 0;
    const goalPlans = plans.filter((p) => p.project === g.project && p.goal === g.id);
    return el('div', { class: 'item' },
      el('span', { class: 'grow' }, `${g.project}/${g.id}: ${g.text} `, el('span', { class: 'small', text: `progress ${done}/${total}` })),
      el('span', { class: 'state', text: g.status }),
      g.status === 'proposed' ? el('button', { class: 'small', onclick: () => act(`Goal ${g.id} approved.`, () => api(`/api/goals/${g.project}/${encodeURIComponent(g.id)}/approve`, {})) }, 'Approve') : null,
      g.status !== 'met' ? el('button', { class: 'small', onclick: () => act(`Goal ${g.id} closed as met.`, () => api(`/api/goals/${g.project}/${encodeURIComponent(g.id)}/close`, {})) }, 'Close goal') : null,
      ...goalPlans.filter((p) => p.state === 'proposed').map((p) => el('span', { class: 'small' },
        `plan ${p.id} sha256 ${p.sha256} `,
        el('button', {
          class: 'small',
          onclick: async () => {
            const answer = await ask({ title: `Approve plan ${p.id}?`, text: 'Type the plan sha256 shown next to the button to approve exactly this revision.', action: 'Approve plan', reason: true });
            if (answer) await act(`Plan ${p.id} approved.`, () => api(`/api/plans/${encodeURIComponent(p.id)}/approve`, { sha256: answer.reason }));
          },
        }, 'Approve plan'))));
  });
  const projectCards = o.projects.map((p, index) => el('div', { class: 'item' },
    el('span', { class: 'grow' }, el('b', { text: p.id }), ` ${p.repo}`, el('br'),
      el('span', { class: 'small', text: p.setup ? `setup: ${p.setup.argv.join(' ')} (timeout ${p.setup.timeout_s} s)` : 'no setup command' }),
      learningSets[index].promotion_due ? el('p', { class: 'small', text: 'At least 12 learnings are unpromoted. Promote recurring lessons into a test, lint rule, or risk path.' }) : null,
      learningSets[index].learnings.filter(l => !l.promoted).map(l => el('div', { class: 'small' }, `${l.trigger}: ${l.lesson} · ${l.guard} `, el('button', { class: 'small', onclick: async () => {
        const answer = await ask({ title: 'Record a guard?', text: 'Name the test, lint rule, script, or risk path that enforces this lesson.', action: 'Record guard', reason: true });
        if (answer) await act('Guard recorded.', () => api(`/api/projects/${p.id}/learnings/promote`, { id: l.id, guard: answer.reason }));
      } }, 'Promote…')))),
    p.paused ? el('span', { class: 'state', text: 'paused' }) : null));
  const events = o.events.map((e) => el('div', { class: 'item' }, el('span', { class: 'small', text: ago(e.at) }), el('span', { class: 'grow', text: `${e.kind}${e.item ? ' · ' + e.item : ''} · ${e.actor}` })));
  return el('div', { class: 'grid' },
    card('Foreman',
      el('div', { class: 'big', text: f.running ? (f.paused ? 'Paused' : 'Running') : 'Not running' }),
      el('p', { class: 'small', text: f.running ? `pid ${f.holder?.pid ?? '?'}, started ${f.holder?.started_at ? ago(f.holder.started_at) : 'unknown'}` : 'Start it with: orch foreman start (or orch gui serve)' }),
      el('div', { class: 'actions' }, el('button', { class: 'secondary', onclick: async () => {
        const pause = !f.paused;
        const ok = await ask({ title: pause ? 'Pause the Foreman?' : 'Resume the Foreman?', text: pause ? 'Running work is finished and watched. Nothing new starts.' : 'New work starts again.', action: pause ? 'Pause' : 'Resume' });
        if (ok) await act(pause ? 'Paused.' : 'Resumed.', () => api(`/api/foreman/${pause ? 'pause' : 'resume'}`, {}));
      } }, f.paused ? 'Resume' : 'Pause'))),
    card('Queue', counts, el('p', { class: 'small', text: `${o.pending_checks} progress check(s) waiting for a verdict` })),
    card('Review settings', el('p', { class: 'small', text: `Version ${reviewSettings.version}. Review activation requires project qualification.` }), enabled.view,
      el('div', {}, projects.map(p => p.view)), el('label', {}, 'Capability', capability), el('div', {}, numbers.map(x => x.view)), el('div', {}, booleans.map(x => x.view)),
      el('div', {}, tierPicker, rolePicker, rosterPicker, routeProfile, addRoute), structured.map(x => x.view),
      el('h3', { text: 'Completed advice outcomes by adviser' }),
      (reviewSettings.adviceQuality || []).map(q => el('p', { class: 'small', text: `${q.model}: kept ${q.kept}, decline accepted ${q['decline-accepted']}, reverted ${q.revert}` })),
      el('button', { onclick: async () => {
        const next = { ...review, enabled: enabled.control.checked, projects: projects.filter(p => p.control.checked).map(p => p.id), capability: capability.value.trim() || null };
        for (const x of numbers) next[x.key] = Number(x.control.value);
        for (const x of booleans) next[x.key] = x.control.checked;
        try { for (const x of structured) next[x.key] = JSON.parse(x.control.value); } catch { notice('Risk paths and tiers must be valid JSON.'); return; }
        await act('Review settings saved.', () => api('/api/foreman/review-settings', { version: reviewSettings.version, review: next }));
      } }, 'Save review settings')),
    card('Plans', el('div', { class: 'list' }, planRows.length ? planRows : el('p', { class: 'small', text: 'No plans yet.' }))),
    card('Plan integration & delivery',
      el('p', { class: 'small', text: `Version ${draftVersion}${draft && draft.version !== integration.version ? ` (stale — server is at ${integration.version})` : ''}. Integrate items: ${integration.integratePlanItems ? 'on' : 'off'}. Delivery: ${delivery.enabled ? 'enabled' : 'disabled'}${delivery.url ? ` (${delivery.url})` : ''}.` }),
      integrate.view, deliveryEnabled.view, deliveryDraftSwitch.view,
      el('label', {}, 'Remote', deliveryRemote),
      el('label', {}, 'URL', deliveryUrl),
      el('label', {}, 'Provider', deliveryProvider),
      el('label', {}, 'Merge mode', deliveryMerge),
      el('label', {}, 'Senior review mode', deliveryReviewMode),
      el('label', {}, 'Senior review files threshold', deliveryReviewFiles),
      el('label', {}, 'PR feedback rounds limit', deliveryFeedbackRounds),
      el('label', {}, 'Review agents (comma-separated)', deliveryAgents),
      el('label', {}, 'Owner logins (comma-separated)', deliveryOwners),
      el('div', {}, el('span', { class: 'small', text: 'Delivery-enabled registered projects (and per-project merge override):' }), deliveryProjects.map((p) => p.row)),
      el('button', { onclick: async () => {
        const prevProjects = delivery.projects || {};
        /** @type {Record<string, any>} */
        const nextProjects = {};
        for (const p of deliveryProjects) {
          if (p.control.checked) {
            const { url: _omittedRedactedUrl, ...restPrev } = prevProjects[p.id] || {};
            if (p.mergeSel.value === 'inherit') delete restPrev.merge;
            else restPrev.merge = p.mergeSel.value;
            nextProjects[p.id] = restPrev;
          }
        }
        const parseList = (raw) => raw.split(',').map((s) => s.trim()).filter(Boolean);
        /** @type {Record<string, any>} */
        const deliveryPatch = {
          enabled: deliveryEnabled.control.checked,
          draft: deliveryDraftSwitch.control.checked,
          remote: deliveryRemote.value.trim() || 'origin',
          provider: deliveryProvider.value.trim() || 'github-gh',
          merge: deliveryMerge.value,
          seniorReviewMode: deliveryReviewMode.value,
          seniorReviewFiles: Number(deliveryReviewFiles.value),
          prFeedbackRounds: Number(deliveryFeedbackRounds.value),
          reviewAgents: parseList(deliveryAgents.value),
          ownerLogins: parseList(deliveryOwners.value),
          projects: nextProjects,
        };
        if (deliveryUrl.value.trim() !== initialDeliveryUrl) {
          deliveryPatch.url = deliveryUrl.value.trim() || null;
        }
        await act('Integration & delivery settings saved.', async () => {
          const res = await api('/api/foreman/integration', {
            version: draftVersion,
            integratePlanItems: integrate.control.checked,
            delivery: deliveryPatch,
          });
          deliveryFormDirty = false;
          deliveryDraft = null;
          return res;
        });
      } }, 'Save delivery settings'),
      discardDeliveryBtn),
    card('Local lane', el('div', { class: 'big', text: `${lane.used}/${lane.total} permits used` }),
      el('p', { class: 'small', text: lane.permits.map((p) => `#${p.permit} ${p.state === 'free' ? 'free' : p.holder_run || p.state}`).join(' · ') })),
    card('Inference gateway', gateway),
    card('Projects', el('div', { class: 'list' }, projectCards.length ? projectCards : el('p', { class: 'small', text: 'No projects. Add one with: orch foreman project add --id <id> --repo <path>' })),
      el('p', { class: 'small', text: 'A setup command is set from the command line: orch foreman project update <id> --setup \'["npm","ci"]\'' })),
    card('Goals', el('div', { class: 'list' }, goals.length ? goals : el('p', { class: 'small', text: 'No goals yet. enqueue proposes one.' }))),
    card('Recent activity', el('div', { class: 'list' }, events.length ? events : el('p', { class: 'small', text: 'Nothing yet.' }))));
}

function itemForm(projects) {
  const field = (label, control, wide = false) => el('label', { class: wide ? 'wide' : '' }, label, control);
  const project = el('select', { id: 'f-project' }, projects.map((p) => el('option', { value: p.id, text: p.id })));
  const title = el('input', { id: 'f-title', maxlength: '200' });
  const goal = el('input', { id: 'f-goal', placeholder: 'g1' });
  const size = el('select', { id: 'f-size' }, ['XS', 'S', 'M'].map((s) => el('option', { value: s, text: s })));
  const priority = el('select', { id: 'f-priority' }, ['P2', 'P0', 'P1', 'P3'].map((s) => el('option', { value: s, text: s })));
  const handoff = el('textarea', { id: 'f-handoff', rows: '5', placeholder: 'TASK: ...' });
  const allow = el('textarea', { id: 'f-allow', rows: '3', placeholder: 'one path per line' });
  const accept = el('textarea', { id: 'f-accept', rows: '3', placeholder: 'one command per line, e.g. node --test test/a.test.mjs' });
  const task = el('textarea', { id: 'f-task', rows: '5', placeholder: '{"version":1,"type":"helper","class":"C2","size":"XS","risk":"standard","tools":[],"modalities":["text"],"contextTokens":32000,"capability":"code"}' });
  const errors = el('div', { class: 'error', role: 'alert', id: 'f-errors' });
  const form = el('form', { class: 'grid-form', novalidate: true, onsubmit: async (event) => {
    event.preventDefault();
    const commands = accept.value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => ({ kind: 'command', argv: l.startsWith('[') ? JSON.parse(l) : l.split(/\s+/) }));
    let taskInput;
    try { taskInput = JSON.parse(task.value); } catch { errors.textContent = 'Enter a valid routing task JSON object.'; return; }
    const item = { project: project.value, title: title.value, goal_ref: goal.value || undefined, size: size.value, priority: priority.value, handoff: handoff.value, task: taskInput,
      allowlist: allow.value.split('\n').map((l) => l.trim()).filter(Boolean), acceptance: commands };
    errors.textContent = '';
    try {
      const created = await api('/api/items', item);
      notice(`Added ${created.id}.`); form.reset(); await refresh(true);
    } catch (error) { errors.textContent = (error.details && error.details.length ? error.details.join('\n') : error.message); }
  } },
  field('Project', project), field('Title', title), field('Goal', goal), field('Size', size), field('Priority', priority),
  field('Handoff (the worker\'s instructions)', handoff, true), field('Routing task', task, true), field('Allowed files', allow, true), field('Acceptance commands (an item with none is refused)', accept, true),
  el('div', { class: 'wide' }, errors, el('button', { type: 'submit' }, 'Add item')));
  return el('details', {}, el('summary', { text: 'Add an item' }), form);
}

async function queue() {
  const query = new URLSearchParams();
  if (ui.project) query.set('project', ui.project);
  if (ui.state) query.set('state', ui.state);
  const [list, overviewData, checks] = await Promise.all([api(`/api/items?${query}`), api('/api/overview'), api('/api/checks?status=pending')]);
  const details = new Map(await Promise.all(list.items.filter((i) => ui.expanded.has(i.id)).map(async (i) => {
    const detail = await api(`/api/items/${i.id}`).catch(() => null);
    if (detail) [detail.review, detail.superseded] = await Promise.all([api(`/api/items/${i.id}/review`), api(`/api/items/${i.id}/superseded`)]);
    return [i.id, detail];
  })));
  const projects = overviewData.projects;
  const filters = el('div', { class: 'row' },
    el('select', { 'aria-label': 'Project', onchange: (e) => { ui.project = e.target.value; refresh(true); } }, el('option', { value: '', text: 'All projects' }), projects.map((p) => el('option', { value: p.id, text: p.id, selected: p.id === ui.project }))),
    el('select', { 'aria-label': 'State', onchange: (e) => { ui.state = e.target.value; refresh(true); } }, el('option', { value: '', text: 'All states' }), ['ready', 'blocked', 'running', 'verifying', 'reviewing', 'awaiting-validation', 'needs-review', 'integration-pending', 'integrated', 'parked', 'done', 'archived'].map((s) => el('option', { value: s, text: s, selected: s === ui.state }))),
    projects.map((p) => el('button', { class: 'secondary small', onclick: async () => {
      const ok = await ask({ title: `${p.paused ? 'Resume' : 'Pause'} project ${p.id}?`, text: p.paused ? 'Its ready items can start again.' : 'None of its items will start. Running work finishes.', action: p.paused ? 'Resume' : 'Pause' });
      if (ok) await act(`Project ${p.id} ${p.paused ? 'resumed' : 'paused'}.`, () => api(`/api/projects/${p.id}/${p.paused ? 'resume' : 'pause'}`, {}));
    } }, `${p.paused ? 'Resume' : 'Pause'} ${p.id}`)));
  const pendingBox = checks.checks.length ? el('article', { class: 'card' }, el('h2', { text: `${checks.checks.length} check(s) waiting for your verdict` }), checks.checks.map(checkCard)) : null;
  const rows = list.items.map((item) => itemRow(item, details.get(item.id)));
  return el('div', {}, pendingBox, el('article', { class: 'card' }, el('h2', { text: 'Queue' }), filters, itemForm(projects), el('div', { class: 'list' }, rows.length ? rows : el('p', { class: 'small', text: 'No items.' }))));
}

function checkCard(check) {
  const verdict = el('select', { 'aria-label': 'Verdict' }, ['progressing', 'looping', 'off-track', 'blocked', 'unsure'].map((v) => el('option', { value: v, text: v })));
  const reason = el('input', { placeholder: 'one-line reason', 'aria-label': 'Reason' });
  return el('div', { class: 'detail' }, el('div', { class: 'small', text: `Check #${check.id} for ${check.item} (${check.signals?.map((s) => s.kind).join(', ') || 'milestone'}). Packet: ${check.packet_path}` }),
    el('div', { class: 'row' }, verdict, reason, el('button', { class: 'small', onclick: async () => {
      if (!reason.value.trim()) { notice('A verdict needs a one-line reason.'); reason.focus(); return; }
      if (['looping', 'off-track', 'blocked'].includes(verdict.value)) {
        const ok = await ask({ title: `Answer "${verdict.value}"?`, text: `This cancels the run of ${check.item} with your verdict as the recorded reason, and parks the item.`, action: 'Cancel the run' });
        if (!ok) return;
      }
      await act(`Verdict recorded for check #${check.id}.`, () => api(`/api/checks/${check.id}/verdict`, { verdict: verdict.value, reason: reason.value }));
    } }, 'Answer')));
}

function itemRow(item, detail) {
  const open = ui.expanded.has(item.id);
  const row = el('div', {},
    el('div', { class: 'item' }, stateChip(item.state, item.park_tag), el('span', { class: 'state', text: item.priority }),
      el('span', { class: 'grow', text: `${item.id} · ${item.title}${item.paused ? ' (paused)' : ''}` }),
      el('button', { class: 'secondary small', 'aria-expanded': String(open), onclick: () => { if (open) ui.expanded.delete(item.id); else ui.expanded.add(item.id); screenChanged = true; refresh(true); } }, open ? 'Hide' : 'Details')));
  if (open && detail) row.append(el('div', { class: 'detail' }, itemDetail(detail)));
  return row;
}

function reviewPanel(item, review) {
  if (!review) return null;
  const validation = review.validation;
  const latest = review.rounds[review.rounds.length - 1];
  const version = latest && { round: latest.round, snapshot: latest.snapshot };
  const overrideVersion = review.override_version || version;
  const diff = el('pre', {});
  const overrideFindings = el('textarea', { 'aria-label': 'Override findings JSON', placeholder: 'Findings JSON array' });
  const learningTrigger = el('input', { 'aria-label': 'Learning trigger', placeholder: 'Trigger' });
  const learningLesson = el('input', { 'aria-label': 'Learning lesson', placeholder: 'Lesson' });
  const learningGuard = el('input', { 'aria-label': 'Learning guard', placeholder: 'Guard or none-yet', value: 'none-yet' });
  const inputs = (validation?.findings || []).map(f => ({ finding: f,
    status: el('select', { 'aria-label': `Decision for ${f.ref}` }, el('option', { value: '', text: 'Choose a decision' }), ['confirmed', 'refuted', 'unverifiable'].map(v => el('option', { value: v, text: v }))),
    note: el('input', { 'aria-label': `Reason for ${f.ref}`, placeholder: 'one-line reason' }) }));
  return el('div', {}, el('h3', { text: 'Review' }),
    review.start_version ? el('button', { onclick: async () => { await act('Review queued.', async () => { const result = await api(`/api/items/${item.id}/review/start`, { version: review.start_version }); if (result.status !== 'queued') throw new Error(`Review not queued: ${result.status}.`); return result; }); } }, 'Start review') : null,
    review.rounds.length ? review.rounds.map(r => el('div', { class: 'detail' },
      el('div', { class: 'small', text: `Round ${r.round} · ${r.state} · ${r.outcome || 'pending'} · tier ${r.tier || 'unknown'} · ${r.reviewer.cli || 'unknown'} / ${r.reviewer.model || 'unknown'} (${r.reviewer.identity_source}) · containment ${r.containment || 'unknown'} · quota ${r.quota.status}${r.quota.retry_at ? ` (retry timestamp ${r.quota.retry_at})` : ''} · snapshot ${r.snapshot}` }),
      r.findings.map(f => el('pre', { text: JSON.stringify(f, null, 2) })),
      r.followups?.length ? el('div', {}, el('h4', { text: 'Follow-ups' }), r.followups.map(f => el('pre', { text: JSON.stringify(f, null, 2) }))) : null,
      r.contract ? el('div', {}, el('h4', { text: 'Correction contract' }), el('pre', { text: typeof r.contract === 'string' ? r.contract : JSON.stringify(r.contract, null, 2) })) : null,
      r.advice ? el('div', {}, el('h4', { text: 'Advice and assessment history' }), el('pre', { text: JSON.stringify(r.advice, null, 2) })) : null)) : el('p', { text: 'No review rounds.' }),
    latest ? el('button', { onclick: async () => { try { const result = await api(`/api/items/${item.id}/review/diff`, { version }); diff.textContent = result.status === 'available' ? result.diff : `Diff ${result.status}.`; } catch (error) { notice(error.message); } } }, 'Read snapshot diff') : null,
    diff,
    latest && review.waiting_for !== 'acceptance' && ['needs-review', 'awaiting-validation'].includes(item.state) ? el('div', {}, learningTrigger, learningLesson, learningGuard, el('button', { onclick: async () => {
      await act('Learning recorded.', async () => { const result = await api(`/api/items/${item.id}/learning`, { trigger: learningTrigger.value, lesson: learningLesson.value, guard: learningGuard.value }); if (result.status !== 'added') throw new Error(`Learning not added: ${result.status}.`); return result; });
    } }, 'Record learning')) : null,
    latest && review.waiting_for !== 'acceptance' && (item.state === 'awaiting-validation' || (item.state === 'parked' && ['review-failed', 'review-unresolved', 'needs-input'].includes(item.park_tag))) ? el('button', { onclick: async () => {
      const answer = await ask({ title: `Override review for ${item.id}?`, text: 'Record your reason and return the item to needs-review.', action: 'Override pass', reason: true });
      if (answer) await act('Review overridden.', async () => { const result = await api(`/api/items/${item.id}/review/override-pass`, { version, reason: answer.reason }); if (result.status !== 'overridden') throw new Error('Review changed; reload before overriding.'); return result; });
    } }, 'Override pass…') : null,
    latest && review.waiting_for !== 'acceptance' && (item.state === 'needs-review' || item.state === 'awaiting-validation' || (item.state === 'parked' && ['review-failed', 'review-unresolved', 'needs-input'].includes(item.park_tag))) ? el('div', {}, overrideFindings, el('button', { onclick: async () => {
      let findings; try { findings = JSON.parse(overrideFindings.value); } catch { notice('Enter a findings JSON array.'); return; }
      const answer = await ask({ title: `Request changes for ${item.id}?`, text: 'Record a reason and send these findings to the worker.', action: 'Request changes', reason: true });
      if (answer) await act('Changes requested.', async () => { const result = await api(`/api/items/${item.id}/review/override-changes`, { version: overrideVersion, reason: answer.reason, findings }); if (result.status !== 'overridden') throw new Error(`Changes not queued: ${result.status}.`); return result; });
    } }, 'Override changes…')) : null,
    item.state === 'awaiting-validation' && review.waiting_for === 'advice' && latest ? el('button', { onclick: async () => {
      await act('Advice skipped.', async () => { const result = await api(`/api/items/${item.id}/review/skip-advice`, { version }); if (result.status !== 'skipped') throw new Error('Review changed; reload before skipping advice.'); return result; });
    } }, 'Skip advice') : null,
    validation?.command ? el('pre', { text: `Acceptance evidence\n${JSON.stringify({ command: validation.command, replay: validation.replay }, null, 2)}` }) : null,
    inputs.length ? el('div', {}, inputs.map(({ finding, status, note }) => el('div', { class: 'detail' }, el('pre', { text: `${finding.ref}\n${JSON.stringify(finding, null, 2)}` }), status, note)),
      el('button', { onclick: async () => {
        if (inputs.some(x => !x.status.value || !x.note.value.trim())) { notice('Each finding needs a decision and one-line reason.'); return; }
        await act('Validation submitted.', async () => {
          const validationVersion = validation.attempt !== undefined ? { attempt: validation.attempt, snapshot: validation.snapshot } : { round: validation.round, snapshot: validation.snapshot };
          const result = await api(`/api/items/${item.id}/review/validate`, { version: validationVersion, answers: inputs.map(x => ({ id: x.finding.ref, status: x.status.value, note: x.note.value })) });
          if (result.status === 'stale') throw new Error('Review changed; reload before validating.');
          return result;
        });
      } }, 'Validate findings')) : null);
}

function itemDetail({ item, events, checks, runs, review, superseded }) {
  const button = (label, onclick, cls = 'secondary small') => el('button', { class: cls, onclick }, label);
  const a = [];
  const post = (verb, body = {}) => api(`/api/items/${item.id}/${verb}`, body);
  if (['ready', 'blocked'].includes(item.state)) a.push(button(item.paused ? 'Resume item' : 'Pause item', () => act('Updated.', () => post('edit', { paused: !item.paused }))));
  if (['ready', 'blocked', 'needs-review'].includes(item.state)) a.push(button('Park…', async () => {
    const r = await ask({ title: `Park ${item.id}?`, text: 'It will not start until you requeue it.', action: 'Park', reason: true });
    if (r) await act('Parked.', () => post('park', { reason: r.reason }));
  }));
  if (['parked', 'needs-review'].includes(item.state)) a.push(button('Requeue', () => act((result) => result?.warning ? `Back in the queue. Warning: ${result.warning}` : 'Back in the queue.', () => post('requeue'))));
  if (item.state === 'needs-review') a.push(button('Accept…', async () => {
    const r = await ask({ title: `Accept ${item.id}?`, text: 'Use this after you have reviewed and merged the work yourself. The Foreman does not merge. Its worktree is kept until you clean it up.', action: 'Accept' });
    if (r) await act('Accepted.', () => post('accept'));
  }, 'small'));
  if (['parked', 'done', 'needs-review'].includes(item.state)) a.push(button('Archive…', async () => {
    const r = await ask({ title: `Archive ${item.id}?`, text: 'It leaves the queue. The record and history are kept.', action: 'Archive' });
    if (r) await act('Archived.', () => post('archive'));
  }));
  if (item.state === 'running') a.push(button('Request progress check now', () => act('A check will run on the next tick.', () => post('check-now'))));
  const priority = el('select', { 'aria-label': 'Priority', onchange: (e) => act('Priority changed.', () => post('edit', { priority: e.target.value })) }, ['P0', 'P1', 'P2', 'P3'].map((p) => el('option', { value: p, text: p, selected: p === item.priority })));
  if (!['running', 'verifying'].includes(item.state)) a.push(priority);
  return el('div', {},
    item.park_reason ? el('p', { class: 'error', text: `Parked (${item.park_tag}): ${item.park_reason}` }) : null,
    el('div', { class: 'small', text: `project ${item.project} · goal ${item.goal_ref || 'none'}${item.plan_id ? ` · plan ${item.plan_id}` : ''} · size ${item.size} · latency ${item.latency} · attempt ${item.attempt} · depends on ${item.depends_on.join(', ') || 'nothing'}` }),
    el('h3', { text: 'Acceptance' }), el('pre', { text: item.spec.acceptance.map((c) => c.kind === 'rubric' ? `rubric: ${c.text}` : `${c.kind}: ${c.argv.join(' ')}`).join('\n') }),
    el('h3', { text: 'Allowed files' }), el('pre', { text: item.spec.allowlist.join('\n') }),
    el('div', { class: 'actions' }, a),
    reviewPanel(item, review),
    superseded?.attempts?.length ? el('div', {}, el('h3', { text: 'Earlier worktrees' }), superseded.attempts.map(r => el('div', { class: 'item' }, el('span', { class: 'grow', text: `attempt ${r.attempt} · ${r.path}` }), el('button', { class: 'small', onclick: async () => {
      const answer = await ask({ title: `Remove attempt ${r.attempt}?`, text: 'This may discard uncommitted files in the displayed worktree. Existing resource protections still apply.', detail: r.path, action: 'Remove worktree' });
      if (answer) await act('Cleanup attempted.', async () => { const result = await api(`/api/items/${item.id}/superseded/cleanup`, { currentRunId: superseded.currentRunId, runId: r.runId, resourceId: r.resourceId, confirm: true }); if (result.status !== 'removed') throw new Error(`Worktree retained: ${result.status}.`); return result; });
    } }, 'Remove…')))) : null,
    runs.length ? el('div', {}, el('h3', { text: 'Runs' }), runs.map((r) => el('div', { class: 'item' }, el('span', { class: 'grow', text: `attempt ${r.attempt} · ${r.state} · ${r.run_id || 'not started'}${r.worktree ? ' · ' + r.worktree : ''}` }),
      r.run_id ? el('button', { class: 'secondary small', onclick: () => { screen = 'runs'; ui.runDetail = r.run_id; refresh(true); } }, 'Open run') : null))) : null,
    checks.length ? el('div', {}, el('h3', { text: 'Checks' }), checks.map((c) => el('div', { class: 'small', text: `#${c.id} tier ${c.tier} ${c.status}${c.verdict ? ' · ' + c.verdict + ': ' + (c.reason || '') : ''}` }))) : null,
    el('h3', { text: 'History' }), el('div', { class: 'list' }, events.slice(-15).reverse().map((e) => el('div', { class: 'small', text: `${ago(e.at)} · ${e.kind} · ${e.actor}${e.data?.reason ? ' · ' + e.data.reason : ''}` }))));
}

async function claims() {
  const data = await api('/api/claims');
  const claimWp = el('input', { 'aria-label': 'Work package', placeholder: 'work package name' });
  const claimBy = el('select', { 'aria-label': 'Holder' }, ['owner', 'claude-code', 'codex', 'opencode', 'vibe', 'copilot', 'muse', 'foreman'].map((b) => el('option', { value: b, text: b })));
  const rows = data.claims.map((c) => el('div', { class: 'item' },
    el('span', { class: 'grow', text: `${c.wp} · held by ${c.by}${c.claimed_at ? ' · ' + ago(c.claimed_at) : ''}${c.note ? ' · ' + c.note : ''}` }),
    el('button', { class: 'secondary small', onclick: async () => {
      const ok = await ask({ title: `Release ${c.wp}?`, text: 'This frees the claim only. It does not finalise the package or remove its worktrees. Use Finish for that.', action: 'Release' });
      if (ok) await act('Released.', () => api(`/api/claims/${encodeURIComponent(c.wp)}/release`, { by: c.by }));
    } }, 'Release…'),
    el('button', { class: 'secondary small', onclick: async () => {
      const ok = await ask({ title: `Finish ${c.wp}?`, text: 'orch runs its finish checks: every worktree and resource must end removed, pending cleanup or retained with a reason. Nothing unmerged or uncertain is discarded.', action: 'Run finish' });
      if (ok) await act('Finish started.', async () => { const job = await api(`/api/claims/${encodeURIComponent(c.wp)}/finish`, { by: c.by, confirm: true }); ui.job = job.id; });
    } }, 'Finish…')));
  const job = ui.job ? await api(`/api/jobs/${ui.job}`).catch(() => null) : null;
  const jobBox = el('div', {}, job ? el('p', { class: job.state === 'failed' ? 'error' : 'small', text: `Job ${job.name}: ${job.state}${job.outcome ? ' · ' + JSON.stringify(job.outcome).slice(0, 600) : ''}` }) : null);
  return el('article', { class: 'card' }, el('h2', { text: 'Claims' }), jobBox,
    el('div', { class: 'list' }, rows.length ? rows : el('p', { class: 'small', text: 'No claims held.' })),
    el('details', {}, el('summary', { text: 'Claim a work package' }), el('div', { class: 'row' }, claimWp, claimBy,
      el('button', { onclick: async () => { if (!claimWp.value.trim()) { notice('Name the work package.'); return; } await act('Claimed.', () => api('/api/claims', { wp: claimWp.value.trim(), by: claimBy.value })); } }, 'Claim'))));
}

async function runs() {
  if (ui.runDetail) return runDetail(ui.runDetail);
  const data = await api('/api/runs');
  const rows = data.runs.map((r) => el('div', { class: 'item' }, stateChip(r.status), el('span', { class: 'grow', text: `${r.id} · ${r.cli} · ${r.model_canonical || ''}${r.item ? ' · ' + r.item : ''}` }),
    el('button', { class: 'secondary small', onclick: () => { ui.runDetail = r.id; refresh(true); } }, 'Open')));
  return el('article', { class: 'card' }, el('h2', { text: 'Recent runs' }), el('div', { class: 'list' }, rows.length ? rows : el('p', { class: 'small', text: 'No runs yet.' })));
}

async function runDetail(id) {
  const [d, log] = await Promise.all([api(`/api/runs/${id}`), api(`/api/runs/${id}/log?stream=${ui.stream}&tail=150`).catch(() => ({ lines: [] }))]);
  const r = d.run;
  const active = ['queued', 'running', 'running_quiet', 'suspected_stall'].includes(r.derived_status || r.status);
  return el('article', { class: 'card' },
    el('div', { class: 'row' }, el('button', { class: 'secondary small', onclick: () => { ui.runDetail = null; refresh(true); } }, 'Back to runs'), stateChip(r.derived_status || r.status), el('span', { class: 'small', text: `${id}${d.item ? ' · ' + d.item : ''}` })),
    el('p', { class: 'small', text: `${r.cli || ''} · ${r.model_canonical || r.model_requested || ''} · ${r.lane_state || ''} · ${r.derived_reason || r.reason || ''}` }),
    el('div', { class: 'row' }, el('select', { 'aria-label': 'Log stream', onchange: (e) => { ui.stream = e.target.value; refresh(true); } }, ['stdout', 'stderr', 'keeper'].map((s) => el('option', { value: s, text: s, selected: s === ui.stream }))),
      el('button', { class: 'secondary small', onclick: async () => { const res = await api(`/api/runs/${id}/result`).catch((e) => ({ result: e.message })); await ask({ title: 'Run result', text: 'The compact result orch recorded.', detail: typeof res.result === 'string' ? res.result : JSON.stringify(res.result, null, 2), action: 'Close' }); } }, 'Result'),
      active ? el('button', { class: 'danger small', onclick: async () => {
        const reason = await ask({ title: `Cancel run ${id}?`, text: 'The worker is stopped now and its current turn is lost. The item is parked with your reason. orch verifies the worker is gone first.', action: 'Cancel the run', reason: true });
        if (reason) await act('Cancel requested.', () => api(`/api/runs/${id}/cancel`, { reason: reason.reason, confirm: true }));
      } }, 'Cancel run…') : null,
      d.item && active ? el('button', { class: 'secondary small', onclick: () => act('A check will run on the next tick.', () => api(`/api/items/${d.item}/check-now`, {})) }, 'Request progress check now') : null),
    el('pre', { class: 'log', text: log.lines.join('\n') || '(no output yet)' }));
}

async function worktrees() {
  const data = await api('/api/worktrees');
  const wp = el('input', { 'aria-label': 'Work package', placeholder: 'work package name' });
  const by = el('select', { 'aria-label': 'Claim holder' }, ['owner', 'foreman', 'claude-code', 'codex', 'opencode', 'vibe', 'copilot', 'muse'].map((b) => el('option', { value: b, text: b })));
  const out = el('div', { id: 'preview' });
  const show = () => { if (ui.preview) out.replaceChildren(previewView(ui.preview, by)); };
  show();
  const list = (Array.isArray(data.worktrees) ? data.worktrees : []).map((w) => el('div', { class: 'item' }, el('span', { class: 'grow', text: `${w.wp || ''}/${w.slice || ''} · ${w.path || w.id}${w.branch ? ' · ' + w.branch : ''}` })));
  return el('div', { class: 'grid' },
    el('article', { class: 'card' }, el('h2', { text: 'Worktrees' }), el('div', { class: 'list' }, list.length ? list : el('p', { class: 'small', text: 'No worktrees recorded.' }))),
    el('article', { class: 'card' }, el('h2', { text: 'Cleanup' }),
      el('p', { class: 'small', text: 'Preview first. Apply lists exactly what orch will remove and refuses where ownership is not proven. Apply needs the claim holder.' }),
      el('div', { class: 'row' }, wp, by, el('button', { class: 'secondary', onclick: async () => {
        if (!wp.value.trim()) { notice('Name the work package.'); return; }
        const my = epoch;
        try { ui.preview = await api('/api/cleanup/preview', { wp: wp.value.trim() }); if (my === epoch) { notice(''); show(); } } catch (error) { notice(error.message); }
      } }, 'Preview cleanup')), out));
}

function previewView(p, by) {
  const resources = p.preview?.resources || [];
  const lines = resources.map((r) => `${r.kind || 'resource'}  ${r.state || r.action || ''}  ${r.path || r.id || ''}${r.reason ? '  (' + r.reason + ')' : ''}`);
  return el('div', { class: 'detail' }, el('p', { class: 'small', text: `Preview for ${p.wp}: ${p.preview?.state || 'no state'}` }),
    el('pre', { text: lines.join('\n') || JSON.stringify(p.preview, null, 2) }),
    el('button', { class: 'danger', onclick: async () => {
      const ok = await ask({ title: `Apply cleanup for ${p.wp}?`, text: 'orch removes exactly the resources below, and only where it can prove ownership. Unmerged or uncertain work is kept.', detail: lines.join('\n') || JSON.stringify(p.preview, null, 2), action: 'Apply cleanup' });
      if (ok) await act('Cleanup started.', async () => { const job = await api('/api/cleanup/apply', { wp: p.wp, by: by.value, confirm: true }); notice(`Cleanup job ${job.id} started.`); ui.job = job.id; });
    } }, 'Apply cleanup…'));
}

// ---- start -----------------------------------------------------------------------------------

(async () => {
  try {
    const [cfgResp, sesResp] = await Promise.all([
      fetch('/api/auth/config', { credentials: 'same-origin' }).catch(() => null),
      fetch('/api/auth/session', { credentials: 'same-origin' }),
    ]);
    if (cfgResp && cfgResp.ok) {
      const cfg = await cfgResp.json().catch(() => null);
      authHasPassword = Boolean(cfg?.password);
    }
    if (sesResp.ok) await signedIn(await sesResp.json());
    else signedOut('');
  } catch { signedOut('The server is not reachable.'); }
})();
