'use strict';

const VIEWS = ['explore', 'match', 'workspace', 'mcp', 'admin'];

const state = {
  view: resolveInitialView(),
  authenticated: false,
  user: null,
  csrf: '',
  setupRequired: false,
  registrationMode: 'invite',
  skills: [],
  scope: '',
  selected: null,
  wsSkills: [],
  wsQuota: 50,
  keys: [],
  lastCreatedKey: '',
  mcpClient: 'claude',
  adminLogTab: 'activity',
  editorMode: 'user-create', // 'user-create' | 'user-edit' | 'global-create' | 'global-edit'
  toastTimer: null,
};

function resolveInitialView() {
  try {
    const h = window.location.hash.replace(/^#/, '');
    if (VIEWS.includes(h)) return h;
    const saved = localStorage.getItem('skills-hub-view');
    if (VIEWS.includes(saved)) return saved;
  } catch {}
  return 'explore';
}

function getBaseUrl() {
  const cleanPath = window.location.pathname.replace(/\/index\.html$/i, '').replace(/\/+$/, '');
  return `${window.location.origin}${cleanPath}`;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function isSafeLinkUrl(u) {
  if (typeof u !== 'string') return false;
  const s = u.trim();
  if (!s) return false;
  if (s.startsWith('#')) return true;
  if (s.startsWith('/') && !s.startsWith('//')) return true;
  return /^https?:\/\//i.test(s);
}

function inlineMd(raw) {
  // Strictly HTML-escape first so raw user HTML/scripts can NEVER execute
  let s = esc(raw);
  // Inline code spans (protect contents from bold/link formatting)
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (_, code) => {
    const idx = codes.push(`<code>${code}</code>`) - 1;
    return `\u0000C${idx}\u0000`;
  });
  // Safe links [label](url) — strictly reject javascript:, data:, vbscript:, etc.
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, rawHref) => {
    const decodedHref = rawHref.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
    if (!isSafeLinkUrl(decodedHref)) return label;
    return `<a href="${esc(decodedHref)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  s = s.replace(/\u0000C(\d+)\u0000/g, (_, idx) => codes[Number(idx)] || '');
  return s;
}

function renderMarkdown(md) {
  const text = String(md || '');
  // Strip YAML frontmatter for clean reading
  const stripped = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  const lines = stripped.split(/\r?\n/);
  let html = '';
  let inCode = false;
  let inList = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (inList) { html += '</ul>'; inList = false; }
      html += inCode ? '</code></pre>' : '<pre><code>';
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      html += esc(line) + '\n';
      continue;
    }
    const h = line.match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      if (inList) { html += '</ul>'; inList = false; }
      const lvl = h[1].length;
      html += `<h${lvl}>${inlineMd(h[2])}</h${lvl}>`;
      continue;
    }
    const li = line.match(/^\s*[-*]\s+(.*)$/);
    if (li) {
      if (!inList) { html += '<ul>'; inList = true; }
      html += `<li>${inlineMd(li[1])}</li>`;
      continue;
    }
    if (inList) { html += '</ul>'; inList = false; }
    if (!line.trim()) continue;
    html += `<p>${inlineMd(line)}</p>`;
  }
  if (inList) html += '</ul>';
  if (inCode) html += '</code></pre>';
  return html || '<div class="empty">Empty document.</div>';
}

function fmtTime(msOrIso) {
  if (!msOrIso) return '-';
  try {
    const d = new Date(msOrIso);
    return d.toLocaleString([], { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    return String(msOrIso);
  }
}

function showToast(msg, durationMs = 3200) {
  const el = document.getElementById('toast-pop');
  const txt = document.getElementById('toast-msg');
  if (!el || !txt) return;
  txt.textContent = msg;
  if (typeof el.showPopover === 'function') {
    try { el.showPopover(); } catch {}
  } else {
    el.setAttribute('open', '');
  }
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    if (typeof el.hidePopover === 'function') {
      try { el.hidePopover(); } catch {}
    }
  }, durationMs);
}

function formatWarningSummary(warnings) {
  if (!Array.isArray(warnings) || !warnings.length) return '';
  const shown = warnings.slice(0, 4).map((w) => {
    const tag = w.id ? `${w.id}: ` : '';
    return `${tag}${w.rule} (L${w.line})`;
  });
  const extra = warnings.length > 4 ? `, +${warnings.length - 4} more` : '';
  return `${warnings.length} warning(s): ${shown.join(', ')}${extra}`;
}

function showSaveNotice(baseMsg, warnings) {
  const summary = formatWarningSummary(warnings);
  showToast(summary ? `${baseMsg} · ${summary}` : baseMsg, summary ? 6500 : 3200);
  const panel = document.getElementById('ws-list-panel');
  if (!panel) return;
  let banner = document.getElementById('ws-warn-banner');
  if (!summary) {
    if (banner) banner.remove();
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'ws-warn-banner';
    banner.className = 'panel-row';
    banner.setAttribute('role', 'status');
    banner.style.borderBottom = '1px solid var(--warn-border)';
    banner.style.background = 'var(--warn-bg)';
    panel.prepend(banner);
  }
  const items = warnings.slice(0, 8).map((w) => {
    const who = w.id ? `<span class="mono">${esc(w.id)}</span> · ` : '';
    return `<li>${who}<span class="pill warn">${esc(w.severity)}</span> <span class="mono">${esc(w.rule)}</span> L${esc(w.line)}: ${esc(w.message)}</li>`;
  }).join('');
  const more = warnings.length > 8 ? `<div class="meta-tag" style="margin-top:4px">+${warnings.length - 8} more warning(s)</div>` : '';
  banner.innerHTML = `<div class="row-meta"><div class="row-title"><span class="pill warn">Safety / metadata warnings (${warnings.length})</span></div><ul style="margin:6px 0 0 18px;padding:0;font-size:.82rem;line-height:1.45">${items}</ul>${more}</div>`;
}

function setDlgErr(id, msg) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = msg || '';
  el.classList.toggle('show', Boolean(msg));
}

function applyTheme(t, persist) {
  if (t !== 'light' && t !== 'sage' && t !== 'dark') t = 'light';
  document.documentElement.dataset.theme = t;
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.content = t === 'dark' ? 'dark' : 'light';
  document.querySelectorAll('[data-theme-btn]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.themeBtn === t));
  });
  if (persist) {
    try { localStorage.setItem('skills-hub-theme', t); } catch {}
  }
}

async function api(relPath, opts = {}) {
  const url = relPath.startsWith('./') ? relPath : `./${relPath.replace(/^\/+/, '')}`;
  const method = (opts.method || 'GET').toUpperCase();
  const headers = { ...(opts.headers || {}) };
  if (method !== 'GET' && method !== 'HEAD') {
    if (state.csrf) headers['X-Skills-CSRF'] = state.csrf;
    if (opts.body !== undefined && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
  }
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...opts,
    method,
    headers,
    body: opts.body !== undefined && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

// Smooth inertial mouse-wheel scroller
const smoothScroll = (() => {
  const LERP_60FPS = 0.14;
  const STOP_EPS = 0.5;
  const SYNC_EPS = 1.5;
  const TRACKPAD_LATCH_MS = 350;
  const SKIP_TAGS = 'dialog, .rail, textarea, select, pre, .preview-pane, .skills-list-box';
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const coarseOnly = window.matchMedia('(pointer: coarse) and (not (any-pointer: fine))');

  let currentY = window.scrollY;
  let targetY = window.scrollY;
  let lastAppliedY = window.scrollY;
  let rafId = 0;
  let lastTs = 0;
  let trackpadUntil = 0;

  const maxScroll = () => Math.max(0, (document.scrollingElement || document.documentElement).scrollHeight - window.innerHeight);
  const clampY = (y) => Math.min(maxScroll(), Math.max(0, y));

  function stopLoop() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    lastTs = 0;
    document.documentElement.classList.remove('is-wheel-scrolling');
  }

  function sync() {
    stopLoop();
    currentY = targetY = lastAppliedY = window.scrollY;
  }

  function isTrackpadEvent(e, now) {
    if (e.deltaMode !== 0) return false;
    if (now < trackpadUntil || e.deltaX !== 0) return true;
    if (typeof e.wheelDeltaY === 'number' && e.wheelDeltaY !== 0) {
      return Math.abs(e.wheelDeltaY) < 120 || e.wheelDeltaY % 120 !== 0;
    }
    return !Number.isInteger(e.deltaY) || Math.abs(e.deltaY) < 48;
  }

  function hasScrollableAncestor(target, deltaY) {
    let el = target && target.nodeType === 1 ? target : target?.parentElement;
    while (el && el !== document.documentElement && el !== document.body) {
      if (el.matches(SKIP_TAGS)) return true;
      if (el.scrollHeight > el.clientHeight + 1) {
        const st = getComputedStyle(el);
        if (st.overflowY === 'auto' || st.overflowY === 'scroll' || st.overflowY === 'overlay') {
          const ob = st.overscrollBehaviorY || st.overscrollBehavior;
          if (ob === 'contain' || ob === 'none') return true;
          if ((deltaY < 0 && el.scrollTop > 0) || (deltaY > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1)) return true;
        }
      }
      el = el.parentElement;
    }
    return false;
  }

  function step(ts) {
    if (!lastTs) lastTs = ts;
    const dt = Math.min(50, Math.max(4, ts - lastTs));
    lastTs = ts;
    const diff = targetY - currentY;
    if (Math.abs(diff) <= STOP_EPS) {
      window.scrollTo({ top: clampY(targetY), left: window.scrollX, behavior: 'instant' });
      currentY = targetY = lastAppliedY = window.scrollY;
      stopLoop();
      return;
    }
    const factor = 1 - Math.pow(1 - LERP_60FPS, dt / 16.6667);
    currentY = clampY(currentY + diff * factor);
    window.scrollTo({ top: currentY, left: window.scrollX, behavior: 'instant' });
    lastAppliedY = window.scrollY;
    rafId = requestAnimationFrame(step);
  }

  window.addEventListener('wheel', (e) => {
    if (e.defaultPrevented || reducedMotion.matches || coarseOnly.matches) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (e.deltaY === 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (document.querySelector('dialog[open]')) return;
    const now = performance.now();
    if (isTrackpadEvent(e, now)) { trackpadUntil = now + TRACKPAD_LATCH_MS; if (rafId) sync(); return; }
    if (hasScrollableAncestor(e.target, e.deltaY)) return;
    let delta = e.deltaY;
    if (e.deltaMode === 1) delta *= 34;
    else if (e.deltaMode === 2) delta *= window.innerHeight * 0.85;
    const max = maxScroll();
    if (max <= 0) return;
    const cur = window.scrollY;
    if (!rafId && ((cur <= 0 && delta < 0) || (cur >= max && delta > 0))) return;
    e.preventDefault();
    if (!rafId) {
      currentY = targetY = lastAppliedY = cur;
      document.documentElement.classList.add('is-wheel-scrolling');
      lastTs = 0;
      rafId = requestAnimationFrame(step);
    }
    targetY = clampY(targetY + delta);
  }, { passive: false });

  window.addEventListener('scroll', () => {
    if (!rafId) currentY = targetY = lastAppliedY = window.scrollY;
    else if (Math.abs(window.scrollY - lastAppliedY) > SYNC_EPS) sync();
  }, { passive: true });
  window.addEventListener('keydown', (e) => {
    if (rafId && ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) sync();
  }, { passive: true });
  window.addEventListener('pointerdown', () => { if (rafId) sync(); }, { passive: true });
  window.addEventListener('touchstart', () => { if (rafId) sync(); }, { passive: true });
  window.addEventListener('resize', () => { if (rafId) { targetY = clampY(targetY); currentY = clampY(currentY); } else sync(); }, { passive: true });
  document.addEventListener('visibilitychange', () => { if (document.hidden && rafId) sync(); });
  reducedMotion.addEventListener?.('change', () => { if (reducedMotion.matches && rafId) sync(); });

  return {
    scrollToTop() {
      stopLoop();
      currentY = targetY = lastAppliedY = 0;
      if (window.scrollY > 0) window.scrollTo({ top: 0, left: 0, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
    },
  };
})();

function askConfirm(title, desc) {
  return new Promise((resolve) => {
    const dlg = document.getElementById('confirm-dialog');
    document.getElementById('confirm-title').textContent = title;
    document.getElementById('confirm-desc').textContent = desc;
    const onCancel = () => { cleanup(); dlg.close(); resolve(false); };
    const onOk = () => { cleanup(); dlg.close(); resolve(true); };
    const cleanup = () => {
      document.getElementById('confirm-cancel').removeEventListener('click', onCancel);
      document.getElementById('confirm-ok').removeEventListener('click', onOk);
      dlg.removeEventListener('cancel', onCancel);
    };
    document.getElementById('confirm-cancel').addEventListener('click', onCancel);
    document.getElementById('confirm-ok').addEventListener('click', onOk);
    dlg.addEventListener('cancel', onCancel);
    dlg.showModal();
  });
}

function syncAuthUI() {
  const setupGate = document.getElementById('setup-gate');
  const shell = document.getElementById('app-shell');
  setupGate.hidden = !state.setupRequired;
  shell.hidden = state.setupRequired;

  const isAuth = state.authenticated && Boolean(state.user);
  const isAdmin = isAuth && state.user.role === 'admin';
  document.getElementById('acct-name').textContent = isAuth ? `@${state.user.username}` : 'Guest';
  const roleEl = document.getElementById('acct-role');
  roleEl.textContent = isAuth ? (isAdmin ? 'Admin' : 'User') : 'Public';
  roleEl.className = isAuth ? (isAdmin ? 'pill ok' : 'pill info') : 'pill';
  document.getElementById('mobile-user').textContent = isAuth ? `@${state.user.username}` : 'Guest';
  document.getElementById('acct-guest-btns').hidden = isAuth;
  document.getElementById('acct-user-btns').hidden = !isAuth;
  document.getElementById('btn-open-register').hidden = state.registrationMode !== 'invite';
  document.getElementById('nav-admin').hidden = !isAdmin;
  document.getElementById('ex-scope-mine').hidden = !isAuth;
  document.getElementById('ws-guest-card').hidden = isAuth;
  document.getElementById('ws-list-panel').hidden = !isAuth;
  document.getElementById('ws-actions').hidden = !isAuth;
  document.getElementById('keys-guest-note').hidden = isAuth;
  document.getElementById('keys-box').hidden = !isAuth;
  document.getElementById('badge-ws').hidden = !isAuth;
  if (!isAdmin && state.view === 'admin') state.view = 'explore';
}

function setView(v, push = false) {
  if (!VIEWS.includes(v)) v = 'explore';
  if (v === 'admin' && (!state.user || state.user.role !== 'admin')) v = 'explore';
  state.view = v;
  try { localStorage.setItem('skills-hub-view', v); } catch {}
  document.body.classList.remove('drawer-open');
  VIEWS.forEach((name) => {
    const sec = document.getElementById(`view-${name}`);
    if (sec) sec.hidden = name !== v;
  });
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    if (btn.dataset.view === v) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  if (push && window.location.hash !== `#${v}`) {
    history.replaceState(null, '', `#${v}`);
  }
  smoothScroll.scrollToTop();
  loadCurrentView();
}

// ---------------- 1. Explore & Search ----------------
async function loadExplore() {
  const q = document.getElementById('ex-search').value.trim();
  const cat = document.getElementById('ex-plugin').value;
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (cat) params.set('category', cat);
  if (state.scope) params.set('scope', state.scope);
  const data = await api(`./api/skills${params.toString() ? `?${params}` : ''}`);
  state.skills = data.skills || [];

  document.getElementById('badge-explore').textContent = String(state.skills.length);
  document.getElementById('rail-count').textContent = `${state.skills.length} accessible`;

  // Populate plugin dropdown once (when unfiltered)
  const sel = document.getElementById('ex-plugin');
  if (!q && !cat && !state.scope) {
    const prev = sel.value;
    const plugins = [...new Set(state.skills.map((s) => s.plugin))].sort();
    sel.innerHTML = '<option value="">All plugins / categories</option>' +
      plugins.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
    sel.value = prev;
  }
  renderExploreList();
}

function renderExploreList() {
  const wrap = document.getElementById('ex-list');
  if (!state.skills.length) {
    wrap.innerHTML = '<div class="empty">No matching skills.</div>';
    return;
  }
  const activeId = state.selected?.id || '';
  wrap.innerHTML = state.skills.map((s) => {
    const visPill = s.visibility === 'private'
      ? '<span class="pill warn">Private</span>'
      : '<span class="pill ok">Public</span>';
    const flagPills = `${s.auto_match === false ? '<span class="pill info">Manual only</span>' : ''}${s.description_missing ? '<span class="pill warn">No description</span>' : ''}`;
    const ownerTag = s.owner && s.owner !== 'system'
      ? `<span class="pill info">@${esc(s.owner)}</span>`
      : `<span class="meta-tag">${esc(s.plugin)}</span>`;
    return `
      <div class="skill-item ${s.id === activeId ? 'is-active' : ''}" data-action="open-skill" data-id="${esc(s.id)}">
        <div class="skill-item-meta" style="justify-content:space-between">
          <span class="skill-item-title">${esc(s.name)}</span>
          ${visPill}
        </div>
        <div class="skill-item-meta" style="flex-wrap:wrap">${ownerTag}${s.owner && s.owner !== 'system' ? `<span class="meta-tag">${esc(s.plugin)}</span>` : ''}${flagPills}</div>
        <div class="skill-item-desc">${esc(s.description)}</div>
      </div>
    `;
  }).join('');
}

function skillDetailUrl(id) {
  const parts = String(id || '').split('/');
  if (parts[0].startsWith('@') && parts.length >= 3) {
    const owner = parts[0].slice(1);
    return `./api/skills/@${encodeURIComponent(owner)}/${encodeURIComponent(parts[1])}/${encodeURIComponent(parts.slice(2).join('/'))}`;
  }
  if (parts.length >= 2) {
    return `./api/skills/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts.slice(1).join('/'))}`;
  }
  return `./api/skills/${encodeURIComponent(id)}`;
}

async function openSkill(id) {
  try {
    const doc = await api(skillDetailUrl(id));
    state.selected = doc;
    renderExploreList();
    renderSkillDetail();
  } catch (err) {
    showToast(err.message);
  }
}

function renderSkillDetail() {
  const box = document.getElementById('ex-detail');
  const doc = state.selected;
  if (!doc) {
    box.innerHTML = '<div class="empty">Select a skill on the left to inspect its Markdown, companions, download, or fork to your workspace.</div>';
    return;
  }
  const isOwner = state.authenticated && state.user && doc.owner === state.user.username;
  const isAdminGlobal = state.authenticated && state.user?.role === 'admin' && doc.owner === 'system';
  const visPill = doc.visibility === 'private' ? '<span class="pill warn">Private</span>' : '<span class="pill ok">Public</span>';
  const ownerPill = doc.owner === 'system' ? '<span class="pill">Built-in</span>' : `<span class="pill info">@${esc(doc.owner)}</span>`;
  const manualPill = doc.auto_match === false ? '<span class="pill info">Manual only</span>' : '';
  const noDescPill = doc.description_missing ? '<span class="pill warn">No description</span>' : '';
  const comps = (doc.companions || []).map((c) =>
    `<button type="button" class="btn btn-xs" data-action="view-comp" data-id="${esc(doc.id)}" data-path="${esc(c)}">${esc(c)}</button>`
  ).join(' ');

  box.innerHTML = `
    <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-bottom:12px;border-bottom:1px solid var(--border);margin-bottom:12px">
      <div>
        <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">
          <h2 style="margin:0;font-size:1.06rem">${esc(doc.name)}</h2>
          ${visPill} ${ownerPill} ${manualPill} ${noDescPill}
        </div>
        <div class="meta-tag" style="margin-top:3px">${esc(doc.id)}</div>
        <p class="row-desc" style="margin-top:4px">${esc(doc.description)}</p>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button type="button" class="btn btn-xs" data-action="copy-md">Copy SKILL.md</button>
        <button type="button" class="btn btn-xs" data-action="dl-md">Download .md</button>
        ${state.authenticated && !isOwner ? `<button type="button" class="btn btn-xs btn-primary" data-action="fork-skill" data-id="${esc(doc.id)}">Fork to Workspace</button>` : ''}
        ${isOwner ? `<button type="button" class="btn btn-xs btn-primary" data-action="edit-user-skill" data-plugin="${esc(doc.plugin)}" data-skill="${esc(doc.folder)}">Edit</button>` : ''}
        ${isAdminGlobal ? `<button type="button" class="btn btn-xs" data-action="edit-global-skill" data-plugin="${esc(doc.plugin)}" data-skill="${esc(doc.folder)}">Admin Edit</button>` : ''}
        ${isAdminGlobal ? `<button type="button" class="btn btn-xs btn-danger" data-action="del-global-skill" data-plugin="${esc(doc.plugin)}" data-skill="${esc(doc.folder)}">Archive</button>` : ''}
      </div>
    </div>
    ${comps ? `<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:12px"><span class="meta-tag">Companions:</span>${comps}</div>` : ''}
    <div class="md-body">${renderMarkdown(doc.content)}</div>
  `;
}

// ---------------- 2. Match Tester ----------------
document.getElementById('match-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const task = document.getElementById('match-task').value.trim();
  const filesRaw = document.getElementById('match-files').value.trim();
  const limit = Number(document.getElementById('match-limit').value) || 5;
  const files = filesRaw ? filesRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const wrap = document.getElementById('match-results');
  const meta = document.getElementById('match-meta');
  if (!task) return;
  wrap.innerHTML = '<div class="empty">Matching...</div>';
  try {
    const data = await api('./api/match?debug=1', { method: 'POST', body: { task, files, limit } });
    const rows = data.results || [];
    meta.textContent = `${rows.length} match(es) · ${data.debug?.latency_ms ?? '-'} ms`;
    if (!rows.length) {
      wrap.innerHTML = '<div class="empty">No matching skills above threshold.</div>';
      return;
    }
    wrap.innerHTML = rows.map((r) => `
      <div class="panel-row">
        <div class="row-meta">
          <div class="row-title">
            <span class="mono">${esc(r.id)}</span>
            <span class="pill ok">score ${Number(r.score || 0).toFixed(2)}</span>
            ${(r.matched_by || []).map((m) => `<span class="pill">${esc(m)}</span>`).join('')}
          </div>
          <p class="row-desc">${esc(r.summary || '')}</p>
        </div>
        <div class="row-ctrl">
          <button type="button" class="btn btn-xs btn-primary" data-action="preview-match" data-id="${esc(r.id)}">Preview</button>
        </div>
      </div>
    `).join('');
  } catch (err) {
    wrap.innerHTML = `<div class="empty" style="color:var(--danger-text)">${esc(err.message)}</div>`;
  }
});

// ---------------- 3. My Workspace ----------------
async function loadWorkspace() {
  if (!state.authenticated) return;
  const data = await api('./api/workspace/skills');
  state.wsSkills = data.skills || [];
  state.wsQuota = data.max_skills || 50;
  document.getElementById('ws-quota').textContent = `${state.wsSkills.length} / ${state.wsQuota} skills`;
  document.getElementById('badge-ws').textContent = String(state.wsSkills.length);
  const wrap = document.getElementById('ws-list');
  if (!state.wsSkills.length) {
    wrap.innerHTML = '<div class="empty">No skills in your workspace yet. Click "+ New Skill" or fork any public skill from Explore.</div>';
    return;
  }
  wrap.innerHTML = state.wsSkills.map((s) => `
    <div class="panel-row">
      <div class="row-meta">
        <div class="row-title">
          <span class="mono">${esc(s.plugin)}/${esc(s.folder)}</span>
          <span class="pill ${s.visibility === 'public' ? 'ok' : 'warn'}">${esc(s.visibility)}</span>
          ${s.auto_match === false ? '<span class="pill info">Manual only</span>' : ''}
          ${s.description_missing ? '<span class="pill warn">No description</span>' : ''}
          <span class="meta-tag">${s.line_count} lines · ${(s.size_chars / 1024).toFixed(1)} KB</span>
        </div>
        <p class="row-desc">${esc(s.description)}</p>
      </div>
      <div class="row-ctrl">
        <button type="button" class="btn btn-xs" data-action="toggle-vis" data-plugin="${esc(s.plugin)}" data-skill="${esc(s.folder)}" data-next="${s.visibility === 'public' ? 'private' : 'public'}">
          Make ${s.visibility === 'public' ? 'Private' : 'Public'}
        </button>
        <button type="button" class="btn btn-xs" data-action="edit-user-skill" data-plugin="${esc(s.plugin)}" data-skill="${esc(s.folder)}">Edit</button>
        <button type="button" class="btn btn-xs btn-danger" data-action="del-user-skill" data-plugin="${esc(s.plugin)}" data-skill="${esc(s.folder)}">Archive</button>
      </div>
    </div>
  `).join('');
}

function openEditor({ mode, plugin = '', skill = '', visibility = 'private', content = '' }) {
  state.editorMode = mode;
  const dlg = document.getElementById('editor-dialog');
  setDlgErr('ed-err', '');
  const isEdit = mode === 'user-edit' || mode === 'global-edit';
  const isGlobal = mode === 'global-create' || mode === 'global-edit';
  document.getElementById('ed-title').textContent = isGlobal
    ? (isEdit ? `Edit Global Skill: ${plugin}/${skill}` : 'New Global Built-in Skill')
    : (isEdit ? `Edit Workspace Skill: ${plugin}/${skill}` : 'New Workspace Skill');
  const pIn = document.getElementById('ed-plugin');
  const sIn = document.getElementById('ed-skill');
  pIn.value = plugin;
  sIn.value = skill;
  pIn.disabled = isEdit;
  sIn.disabled = isEdit;
  document.getElementById('ed-vis-wrap').hidden = isGlobal;
  document.getElementById('ed-vis').value = visibility || 'private';
  const ta = document.getElementById('ed-content');
  ta.value = content || `---\nname: ${skill || 'my-skill'}\ndescription: Concise description of what this skill helps with\nvisibility: ${isGlobal ? 'public' : (visibility || 'private')}\ntriggers:\n  - example keyword\n---\n\n# ${skill || 'My Skill'}\n\nWrite clear instructions here.\n`;
  document.getElementById('ed-preview').innerHTML = renderMarkdown(ta.value);
  dlg.showModal();
}

document.getElementById('ed-content').addEventListener('input', (ev) => {
  document.getElementById('ed-preview').innerHTML = renderMarkdown(ev.target.value);
});
document.getElementById('ed-cancel').addEventListener('click', () => document.getElementById('editor-dialog').close());
document.getElementById('ed-save').addEventListener('click', async () => {
  setDlgErr('ed-err', '');
  const plugin = document.getElementById('ed-plugin').value.trim();
  const skill = document.getElementById('ed-skill').value.trim();
  const visibility = document.getElementById('ed-vis').value;
  const content = document.getElementById('ed-content').value;
  try {
    let out;
    if (state.editorMode === 'user-create') {
      out = await api('./api/workspace/skills', { method: 'POST', body: { plugin, skill, visibility, content } });
      showSaveNotice(`Created @${state.user.username}/${plugin}/${skill}`, out?.warnings);
    } else if (state.editorMode === 'user-edit') {
      out = await api(`./api/workspace/skills/${encodeURIComponent(plugin)}/${encodeURIComponent(skill)}`, { method: 'PUT', body: { visibility, content } });
      showSaveNotice(`Saved @${state.user.username}/${plugin}/${skill}`, out?.warnings);
    } else if (state.editorMode === 'global-create') {
      out = await api('./api/admin/global/skills', { method: 'POST', body: { plugin, skill, content } });
      showSaveNotice(`Created global skill ${plugin}/${skill}`, out?.warnings);
    } else if (state.editorMode === 'global-edit') {
      out = await api(`./api/admin/global/skills/${encodeURIComponent(plugin)}/${encodeURIComponent(skill)}`, { method: 'PUT', body: { content } });
      showSaveNotice(`Saved global skill ${plugin}/${skill}`, out?.warnings);
    }
    document.getElementById('editor-dialog').close();
    await loadExplore();
    if (state.authenticated) await loadWorkspace();
    if (state.selected && state.selected.plugin === plugin && state.selected.folder === skill) {
      await openSkill(state.selected.id);
    }
  } catch (err) {
    setDlgErr('ed-err', err.message);
  }
});

// Import / Export
document.getElementById('btn-ws-export').addEventListener('click', async () => {
  try {
    const pack = await api('./api/workspace/export');
    const blob = new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `skills-pack-${state.user?.username || 'export'}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    showToast(`Exported ${pack.count} skills`);
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('btn-ws-import').addEventListener('click', () => {
  setDlgErr('imp-err', '');
  document.getElementById('imp-file').value = '';
  document.getElementById('imp-raw').value = '';
  document.getElementById('imp-md-fields').hidden = true;
  document.getElementById('import-dialog').showModal();
});
document.getElementById('imp-cancel').addEventListener('click', () => document.getElementById('import-dialog').close());
document.getElementById('imp-file').addEventListener('change', async (ev) => {
  const f = ev.target.files?.[0];
  if (!f) return;
  const text = await f.text();
  document.getElementById('imp-raw').value = text;
  const isMd = f.name.toLowerCase().endsWith('.md');
  document.getElementById('imp-md-fields').hidden = !isMd;
  if (isMd) {
    const slug = f.name.replace(/\.md$/i, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'imported-skill';
    document.getElementById('imp-skill').value = slug;
  }
});
document.getElementById('imp-run').addEventListener('click', async () => {
  setDlgErr('imp-err', '');
  const raw = document.getElementById('imp-raw').value.trim();
  if (!raw) return setDlgErr('imp-err', 'Provide a JSON pack or Markdown file.');
  let payload;
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      payload = Array.isArray(parsed) ? { skills: parsed } : parsed;
    } catch (e) {
      return setDlgErr('imp-err', `Invalid JSON: ${e.message}`);
    }
  } else {
    const plugin = document.getElementById('imp-plugin').value.trim() || 'imported';
    const skill = document.getElementById('imp-skill').value.trim();
    if (!skill) {
      document.getElementById('imp-md-fields').hidden = false;
      return setDlgErr('imp-err', 'Enter target plugin & skill slug for Markdown import.');
    }
    payload = { skills: [{ plugin, skill, visibility: 'private', content: raw }] };
  }
  try {
    const out = await api('./api/workspace/import', { method: 'POST', body: payload });
    document.getElementById('import-dialog').close();
    showSaveNotice(`Imported ${out.count} skill(s)`, out?.warnings);
    await loadWorkspace();
    await loadExplore();
  } catch (err) {
    setDlgErr('imp-err', err.message);
  }
});

// ---------------- 4. Connect MCP & Keys ----------------
function renderMcpSnippet() {
  const base = getBaseUrl();
  const mcpUrl = `${base}/mcp`;
  document.getElementById('mcp-endpoint-label').textContent = mcpUrl;
  const includeKey = document.getElementById('mcp-include-key').checked;
  const keyPlaceholder = state.lastCreatedKey || 'skh_YOUR_PERSONAL_API_KEY';
  const headers = includeKey ? { Authorization: `Bearer ${keyPlaceholder}` } : undefined;

  let cfg;
  if (state.mcpClient === 'claude') {
    cfg = {
      mcpServers: {
        'skills-hub': {
          type: 'http',
          url: mcpUrl,
          ...(headers ? { headers } : {}),
        },
      },
    };
  } else if (state.mcpClient === 'cursor') {
    cfg = {
      mcpServers: {
        'skills-hub': {
          url: mcpUrl,
          ...(headers ? { headers } : {}),
        },
      },
    };
  } else if (state.mcpClient === 'gemini') {
    cfg = {
      mcpServers: {
        'skills-hub': {
          httpUrl: mcpUrl,
          ...(headers ? { headers } : {}),
        },
      },
    };
  } else {
    cfg = {
      mcpServers: {
        'skills-hub': {
          serverUrl: mcpUrl,
          ...(headers ? { headers } : {}),
        },
      },
    };
  }
  document.getElementById('mcp-snippet').textContent = JSON.stringify(cfg, null, 2);
}

async function loadKeys() {
  renderMcpSnippet();
  if (!state.authenticated) return;
  const data = await api('./api/keys');
  state.keys = data.keys || [];
  const tb = document.getElementById('keys-tbody');
  tb.innerHTML = state.keys.length ? state.keys.map((k) => `
    <tr>
      <td><strong>${esc(k.label)}</strong></td>
      <td class="mono">${esc(k.key_prefix)}</td>
      <td class="mono">${fmtTime(k.last_used_at)}</td>
      <td><span class="pill ${k.revoked ? 'danger' : 'ok'}">${k.revoked ? 'Revoked' : 'Active'}</span></td>
      <td>${k.revoked ? '-' : `<button type="button" class="btn btn-xs btn-danger" data-action="revoke-key" data-id="${k.id}">Revoke</button>`}</td>
    </tr>
  `).join('') : '<tr><td colspan="5" class="empty">No personal API keys created yet.</td></tr>';
}

document.getElementById('mcp-include-key').addEventListener('change', renderMcpSnippet);
document.getElementById('btn-mcp-copy').addEventListener('click', async () => {
  await navigator.clipboard?.writeText(document.getElementById('mcp-snippet').textContent || '');
  showToast('Copied MCP JSON');
});
document.getElementById('key-create-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const label = document.getElementById('key-label').value.trim() || 'MCP Key';
  try {
    const created = await api('./api/keys', { method: 'POST', body: { label } });
    document.getElementById('key-label').value = '';
    state.lastCreatedKey = created.key;
    document.getElementById('key-once-val').textContent = created.key;
    document.getElementById('key-once-banner').hidden = false;
    document.getElementById('mcp-include-key').checked = true;
    renderMcpSnippet();
    await loadKeys();
    showToast('API key created');
  } catch (err) {
    showToast(err.message);
  }
});
document.getElementById('btn-copy-new-key').addEventListener('click', async () => {
  await navigator.clipboard?.writeText(document.getElementById('key-once-val').textContent || '');
  showToast('Copied API key');
});

// ---------------- 5. Admin Panel ----------------
async function loadAdmin() {
  if (!state.authenticated || state.user?.role !== 'admin') return;
  const [invData, usrData] = await Promise.all([api('./api/admin/invites'), api('./api/admin/users')]);
  const invs = invData.invites || [];
  document.getElementById('inv-tbody').innerHTML = invs.length ? invs.map((i) => {
    const expired = i.expires_at && Date.now() > i.expires_at;
    const usedUp = i.uses >= i.max_uses;
    const active = !i.revoked && !expired && !usedUp;
    const status = i.revoked ? 'Revoked' : (expired ? 'Expired' : (usedUp ? 'Used' : 'Active'));
    return `
      <tr>
        <td class="mono"><strong>${esc(i.code)}</strong></td>
        <td class="mono">${i.uses} / ${i.max_uses}</td>
        <td class="mono">${i.expires_at ? fmtTime(i.expires_at) : 'Never'}</td>
        <td><span class="pill ${active ? 'ok' : 'warn'}">${status}</span></td>
        <td style="display:flex;gap:5px">
          <button type="button" class="btn btn-xs" data-action="copy-invite" data-code="${esc(i.code)}">Copy</button>
          ${active ? `<button type="button" class="btn btn-xs btn-danger" data-action="revoke-invite" data-code="${esc(i.code)}">Revoke</button>` : ''}
        </td>
      </tr>
    `;
  }).join('') : '<tr><td colspan="5" class="empty">No invite codes yet.</td></tr>';

  const users = usrData.users || [];
  document.getElementById('usr-tbody').innerHTML = users.map((u) => `
    <tr>
      <td class="mono"><strong>@${esc(u.username)}</strong></td>
      <td><span class="pill ${u.role === 'admin' ? 'ok' : ''}">${esc(u.role)}</span></td>
      <td class="mono">${u.skill_count} / ${u.max_skills}</td>
      <td><span class="pill ${u.disabled ? 'danger' : 'ok'}">${u.disabled ? 'Disabled' : 'Active'}</span></td>
      <td style="display:flex;gap:5px;flex-wrap:wrap">
        <button type="button" class="btn btn-xs" data-action="set-quota" data-id="${u.id}" data-cur="${u.max_skills}">Quota</button>
        ${u.id !== state.user.id ? `<button type="button" class="btn btn-xs ${u.disabled ? 'btn-primary' : 'btn-danger'}" data-action="toggle-user" data-id="${u.id}" data-disable="${u.disabled ? '0' : '1'}">${u.disabled ? 'Enable' : 'Disable'}</button>` : '<span class="meta-tag">(you)</span>'}
      </td>
    </tr>
  `).join('');

  await loadAdminLogs();
}

async function loadAdminLogs() {
  const head = document.getElementById('adm-logs-head');
  const body = document.getElementById('adm-logs-body');
  if (state.adminLogTab === 'activity') {
    const data = await api('./api/admin/activity?limit=80');
    head.innerHTML = '<tr><th>Time</th><th>Actor</th><th>Action</th><th>Target</th><th>Status</th><th>Detail</th></tr>';
    body.innerHTML = (data.items || []).length ? data.items.map((a) => `
      <tr>
        <td class="mono">${fmtTime(a.ts)}</td>
        <td class="mono">${esc(a.actor)}</td>
        <td class="mono">${esc(a.action)}</td>
        <td class="mono">${esc(a.target)}</td>
        <td><span class="pill ${a.ok ? 'ok' : 'danger'}">${a.ok ? 'ok' : 'err'}</span></td>
        <td style="color:var(--muted)">${esc(a.detail)}</td>
      </tr>
    `).join('') : '<tr><td colspan="6" class="empty">No activity logs yet.</td></tr>';
  } else {
    const data = await api('./api/logs?limit=80');
    head.innerHTML = '<tr><th>Time</th><th>Kind</th><th>Query</th><th>Top Score</th><th>Latency</th></tr>';
    body.innerHTML = (data.logs || []).length ? data.logs.map((l) => `
      <tr>
        <td class="mono">${fmtTime(l.ts)}</td>
        <td><span class="pill">${esc(l.kind)}</span></td>
        <td>${esc(l.query)}</td>
        <td class="mono">${l.top_score != null ? Number(l.top_score).toFixed(2) : '-'}</td>
        <td class="mono">${l.latency_ms != null ? `${Number(l.latency_ms).toFixed(1)} ms` : '-'}</td>
      </tr>
    `).join('') : '<tr><td colspan="5" class="empty">No match logs yet.</td></tr>';
  }
}

document.getElementById('inv-create-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    const max_uses = Number(document.getElementById('inv-max-uses').value) || 1;
    const expires_hours = Number(document.getElementById('inv-exp-hours').value) || 0;
    const out = await api('./api/admin/invites', { method: 'POST', body: { max_uses, expires_hours } });
    showToast(`Invite created: ${out.invite.code}`);
    await loadAdmin();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('btn-adm-reindex').addEventListener('click', async () => {
  try {
    const out = await api('./api/reindex', { method: 'POST', body: {} });
    showToast(`Reindexed ${out.total_skills} public / ${out.all_indexed_skills} total (${out.duration_ms}ms)`);
    await loadExplore();
    await loadAdmin();
  } catch (err) {
    showToast(err.message);
  }
});
document.getElementById('btn-adm-new-global').addEventListener('click', () => openEditor({ mode: 'global-create' }));
document.getElementById('btn-adm-logs-refresh').addEventListener('click', loadAdminLogs);

// ---------------- Auth Modal & Setup ----------------
let authMode = 'login';
function openAuthModal(mode = 'login') {
  authMode = mode === 'register' && state.registrationMode === 'invite' ? 'register' : 'login';
  document.getElementById('auth-title').textContent = authMode === 'register' ? 'Register with Invite Code' : 'Sign In';
  document.getElementById('auth-submit').textContent = authMode === 'register' ? 'Create Account' : 'Sign In';
  document.getElementById('auth-invite-wrap').hidden = authMode !== 'register';
  document.getElementById('auth-mode-seg').querySelectorAll('button').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.authmode === authMode));
    if (b.dataset.authmode === 'register') b.hidden = state.registrationMode !== 'invite';
  });
  setDlgErr('auth-err', '');
  document.getElementById('auth-password').value = '';
  document.getElementById('auth-dialog').showModal();
  document.getElementById(authMode === 'register' ? 'auth-invite' : 'auth-username').focus();
}

document.getElementById('auth-cancel').addEventListener('click', () => document.getElementById('auth-dialog').close());
document.getElementById('auth-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  setDlgErr('auth-err', '');
  const username = document.getElementById('auth-username').value.trim();
  const password = document.getElementById('auth-password').value;
  const code = document.getElementById('auth-invite').value.trim();
  try {
    const res = authMode === 'register'
      ? await api('./api/auth/register', { method: 'POST', body: { code, username, password } })
      : await api('./api/auth/login', { method: 'POST', body: { username, password } });
    state.authenticated = true;
    state.user = res.user;
    state.csrf = res.csrf || '';
    document.getElementById('auth-dialog').close();
    syncAuthUI();
    showToast(`Signed in as @${res.user.username}`);
    await loadExplore();
    await loadCurrentView();
  } catch (err) {
    setDlgErr('auth-err', err.message);
  }
});

document.getElementById('setup-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  setDlgErr('setup-err', '');
  const username = document.getElementById('setup-username').value.trim();
  const password = document.getElementById('setup-password').value;
  try {
    const res = await api('./api/auth/setup', { method: 'POST', body: { username, password } });
    state.authenticated = true;
    state.setupRequired = false;
    state.user = res.user;
    state.csrf = res.csrf || '';
    syncAuthUI();
    showToast(`Admin @${res.user.username} created`);
    setView('explore', false);
  } catch (err) {
    setDlgErr('setup-err', err.message);
  }
});

document.getElementById('btn-logout').addEventListener('click', async () => {
  try { await api('./api/auth/logout', { method: 'POST', body: {} }); } catch {}
  state.authenticated = false;
  state.user = null;
  state.csrf = '';
  state.lastCreatedKey = '';
  state.scope = '';
  syncAuthUI();
  showToast('Signed out');
  setView('explore', true);
});

// ---------------- Global Event Delegation ----------------
document.addEventListener('click', async (ev) => {
  const themeBtn = ev.target.closest('[data-theme-btn]');
  if (themeBtn) return applyTheme(themeBtn.dataset.themeBtn, true);

  const navBtn = ev.target.closest('.nav-btn');
  if (navBtn) return setView(navBtn.dataset.view, true);

  const scopeBtn = ev.target.closest('[data-scope]');
  if (scopeBtn) {
    state.scope = scopeBtn.dataset.scope;
    document.querySelectorAll('#ex-scope-seg button').forEach((b) => b.setAttribute('aria-pressed', String(b === scopeBtn)));
    return loadExplore();
  }

  const clientBtn = ev.target.closest('[data-client]');
  if (clientBtn) {
    state.mcpClient = clientBtn.dataset.client;
    document.querySelectorAll('#mcp-client-seg button').forEach((b) => b.setAttribute('aria-pressed', String(b === clientBtn)));
    return renderMcpSnippet();
  }

  const authModeBtn = ev.target.closest('[data-authmode]');
  if (authModeBtn) return openAuthModal(authModeBtn.dataset.authmode);

  const openAuth = ev.target.closest('[data-open-auth]');
  if (openAuth) return openAuthModal(openAuth.dataset.openAuth);

  const logTabBtn = ev.target.closest('[data-logtab]');
  if (logTabBtn) {
    state.adminLogTab = logTabBtn.dataset.logtab;
    document.querySelectorAll('#adm-log-seg button').forEach((b) => b.setAttribute('aria-pressed', String(b === logTabBtn)));
    return loadAdminLogs();
  }

  const actEl = ev.target.closest('[data-action]');
  if (!actEl) return;
  const act = actEl.dataset.action;

  try {
    if (act === 'open-skill') return await openSkill(actEl.dataset.id);
    if (act === 'preview-match') {
      setView('explore', true);
      return await openSkill(actEl.dataset.id);
    }
    if (act === 'copy-md' && state.selected) {
      await navigator.clipboard?.writeText(state.selected.content || '');
      return showToast('Copied SKILL.md');
    }
    if (act === 'dl-md' && state.selected) {
      const blob = new Blob([state.selected.content || ''], { type: 'text/markdown;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${state.selected.folder || 'SKILL'}.md`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      return;
    }
    if (act === 'view-comp') {
      const id = actEl.dataset.id;
      const rel = actEl.dataset.path;
      const data = await api(`./api/skills/companion?id=${encodeURIComponent(id)}&path=${encodeURIComponent(rel)}`);
      document.getElementById('comp-title').textContent = rel;
      document.getElementById('comp-sub').textContent = `${id} · ${data.size} B`;
      document.getElementById('comp-pre').textContent = data.content || '';
      document.getElementById('comp-dialog').showModal();
      return;
    }
    if (act === 'fork-skill') {
      const out = await api('./api/workspace/fork', { method: 'POST', body: { skill_id: actEl.dataset.id } });
      showToast(`Forked to ${out.id}`);
      await loadExplore();
      return await loadWorkspace();
    }
    if (act === 'edit-user-skill') {
      const plugin = actEl.dataset.plugin;
      const skill = actEl.dataset.skill;
      const doc = await api(`./api/skills/@${encodeURIComponent(state.user.username)}/${encodeURIComponent(plugin)}/${encodeURIComponent(skill)}`);
      return openEditor({ mode: 'user-edit', plugin, skill, visibility: doc.visibility, content: doc.content });
    }
    if (act === 'toggle-vis') {
      const { plugin, skill, next } = actEl.dataset;
      await api(`./api/workspace/skills/${encodeURIComponent(plugin)}/${encodeURIComponent(skill)}/visibility`, { method: 'PATCH', body: { visibility: next } });
      showToast(`Visibility set to ${next}`);
      await loadWorkspace();
      return await loadExplore();
    }
    if (act === 'del-user-skill') {
      const { plugin, skill } = actEl.dataset;
      if (!(await askConfirm('Archive Skill', `Move @${state.user.username}/${plugin}/${skill} to archive?`))) return;
      await api(`./api/workspace/skills/${encodeURIComponent(plugin)}/${encodeURIComponent(skill)}`, { method: 'DELETE' });
      showToast('Skill archived');
      await loadWorkspace();
      return await loadExplore();
    }
    if (act === 'edit-global-skill') {
      const { plugin, skill } = actEl.dataset;
      const doc = await api(`./api/skills/${encodeURIComponent(plugin)}/${encodeURIComponent(skill)}`);
      return openEditor({ mode: 'global-edit', plugin, skill, content: doc.content });
    }
    if (act === 'del-global-skill') {
      const { plugin, skill } = actEl.dataset;
      if (!(await askConfirm('Archive Global Skill', `Move built-in skill ${plugin}/${skill} to archive?`))) return;
      await api(`./api/admin/global/skills/${encodeURIComponent(plugin)}/${encodeURIComponent(skill)}`, { method: 'DELETE' });
      state.selected = null;
      renderSkillDetail();
      showToast('Global skill archived');
      return await loadExplore();
    }
    if (act === 'revoke-key') {
      if (!(await askConfirm('Revoke API Key', 'This immediately stops MCP clients using this key.'))) return;
      await api(`./api/keys/${encodeURIComponent(actEl.dataset.id)}`, { method: 'DELETE' });
      showToast('API key revoked');
      return await loadKeys();
    }
    if (act === 'copy-invite') {
      await navigator.clipboard?.writeText(actEl.dataset.code || '');
      return showToast('Copied invite code');
    }
    if (act === 'revoke-invite') {
      await api(`./api/admin/invites/${encodeURIComponent(actEl.dataset.code)}`, { method: 'DELETE' });
      showToast('Invite revoked');
      return await loadAdmin();
    }
    if (act === 'toggle-user') {
      const disable = actEl.dataset.disable === '1';
      if (disable && !(await askConfirm('Disable User', 'Disabling immediately revokes active sessions and API keys.'))) return;
      await api(`./api/admin/users/${encodeURIComponent(actEl.dataset.id)}`, { method: 'PATCH', body: { disabled: disable } });
      showToast(disable ? 'User disabled' : 'User enabled');
      return await loadAdmin();
    }
    if (act === 'set-quota') {
      const val = window.prompt('Max skills quota (1-1000):', actEl.dataset.cur || '50');
      if (val === null) return;
      const num = Number(val);
      if (!Number.isFinite(num) || num < 1) return showToast('Invalid quota number');
      await api(`./api/admin/users/${encodeURIComponent(actEl.dataset.id)}`, { method: 'PATCH', body: { max_skills: Math.trunc(num) } });
      showToast('Quota updated');
      return await loadAdmin();
    }
  } catch (err) {
    showToast(err.message);
  }
});

// Simple direct bindings
document.getElementById('btn-open-login').addEventListener('click', () => openAuthModal('login'));
document.getElementById('btn-open-register').addEventListener('click', () => openAuthModal('register'));
document.getElementById('btn-ws-new').addEventListener('click', () => openEditor({ mode: 'user-create' }));
document.getElementById('btn-ex-refresh').addEventListener('click', loadExplore);
document.getElementById('btn-drawer').addEventListener('click', () => document.body.classList.toggle('drawer-open'));
document.getElementById('drawer-backdrop').addEventListener('click', () => document.body.classList.remove('drawer-open'));
document.getElementById('comp-close').addEventListener('click', () => document.getElementById('comp-dialog').close());
document.getElementById('comp-copy').addEventListener('click', async () => {
  await navigator.clipboard?.writeText(document.getElementById('comp-pre').textContent || '');
  showToast('Copied companion file');
});
document.getElementById('toast-close').addEventListener('click', () => {
  const el = document.getElementById('toast-pop');
  if (el && typeof el.hidePopover === 'function') try { el.hidePopover(); } catch {}
});

let searchTimer = null;
document.getElementById('ex-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadExplore, 180);
});
document.getElementById('ex-plugin').addEventListener('change', loadExplore);

async function loadCurrentView() {
  try {
    if (state.view === 'explore') await loadExplore();
    else if (state.view === 'workspace') await loadWorkspace();
    else if (state.view === 'mcp') await loadKeys();
    else if (state.view === 'admin') await loadAdmin();
  } catch (err) {
    showToast(err.message);
  }
}

// Boot
(async function init() {
  applyTheme(document.documentElement.dataset.theme || 'light', false);
  try {
    const st = await api('./api/auth/status');
    state.authenticated = Boolean(st.authenticated);
    state.user = st.user || null;
    state.csrf = st.csrf || '';
    state.setupRequired = Boolean(st.setupRequired);
    state.registrationMode = st.registrationMode || 'invite';
    syncAuthUI();
    if (!state.setupRequired) {
      setView(state.view, false);
      if (state.view !== 'explore') loadExplore().catch(() => {});
    }
  } catch (err) {
    showToast(`Connection error: ${err.message}`);
  }
})();
