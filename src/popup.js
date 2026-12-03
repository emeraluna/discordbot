const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const act = (op, args) => chrome.runtime.sendMessage({ type: 'action', op, args });

let state = { keywords: [], links: [], saved: [], collections: [], settings: {}, hookStatus: {} };
let editing = false;     // true while an inline form is open: defer re-renders
let pendingRender = false;

if (new URLSearchParams(location.search).has('full')) document.body.classList.add('full');

// ---- helpers -------------------------------------------------------------------
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k);
  return e;
}

function ago(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d ago`;
  return new Date(ts).toLocaleDateString();
}

function highlight(text, words) {
  const frag = document.createDocumentFragment();
  const re = words?.length && DKWMatch.highlightRegex(words, state.settings.matchMode);
  if (!re) { frag.append(text); return frag; }
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (!m[0]) continue;
    frag.append(text.slice(last, m.index), el('mark', {}, m[0]));
    last = m.index + m[0].length;
  }
  frag.append(text.slice(last));
  return frag;
}

function flash(node, text, kind = 'ok', ms = 4000) {
  node.textContent = text;
  node.className = `msg ${kind}`;
  clearTimeout(node._t);
  if (ms) node._t = setTimeout(() => { node.textContent = ''; }, ms);
}

// Two-click confirmation for destructive buttons (native confirm() is unreliable in popups).
function confirmClick(btn, fn) {
  btn.addEventListener('click', () => {
    if (btn.classList.contains('confirming')) {
      clearTimeout(btn._t);
      btn.classList.remove('confirming');
      btn.textContent = btn._label;
      fn();
      return;
    }
    btn._label = btn.textContent;
    btn.classList.add('confirming');
    btn.textContent = 'Click again to confirm';
    btn._t = setTimeout(() => { btn.classList.remove('confirming'); btn.textContent = btn._label; }, 3000);
  });
}

function setEditing(on) {
  editing = on;
  if (!on && pendingRender) { pendingRender = false; render(); }
}

// ---- rendering -------------------------------------------------------------------
function render() {
  if (editing) { pendingRender = true; return; }
  renderHeader();
  renderLinks();
  renderSaved();
  renderKeywords();
}

function renderHeader() {
  const { settings, hookStatus, links, saved, keywords } = state;
  $('#alertsToggle').checked = !!settings.alerts;
  $('#alertsToggle2').checked = !!settings.alerts;
  $('#monitorToggle').checked = settings.monitoring !== false;

  $('#deepToggle').checked = !!settings.deepScan;
  $('#keepTabToggle').checked = settings.keepTabOpen !== false;
  $('#scanInterval').value = String(settings.scanInterval || 1000);
  $('#lookback').value = String(settings.lookbackMin || 1440);
  $('#matchMode').value = settings.matchMode || 'prefix';
  $('#deepBanner').classList.toggle('hidden', !!settings.deepScan || settings.monitoring === false);

  const st = $('#status');
  let cls = 'none', label = 'No Discord tab', text = 'Open discord.com in a tab and log in. The watcher starts automatically. If a tab is already open, press Reconnect or refresh it.';
  if (settings.monitoring === false) { cls = 'off'; label = 'Paused'; text = 'Monitoring is paused.'; }
  else if (settings.deepScan && state.discordOpen && state.scanStatus && ['scanning', 'idle'].includes(state.scanStatus.state)
           && Date.now() - (state.scanStatus.at || 0) < 3 * 60e3) {
    cls = 'live'; label = 'All servers';
    text = 'Scanning every server automatically, whatever tab you are looking at.'
      + (hookStatus.gatewayMode ? ' Live events come straight from the Discord connection in real time.' : '')
      + (hookStatus.apiMode ? ' (API mode: server and channel lists come from the Discord API; new messages are caught on each scan pass.)' : '');
  } else if (settings.deepScan && state.discordOpen && state.scanStatus?.state === 'waiting') {
    cls = 'dom'; label = 'Preparing…';
    text = state.scanStatus.lastError || 'Getting ready to scan.';
  } else if (hookStatus.mode === 'gateway') {
    cls = settings.deepScan ? 'dom' : 'live'; label = settings.deepScan ? 'Starting scan…' : 'Live only';
    text = 'Reading the Discord connection in real time.' + (settings.deepScan ? ' Deep scan is starting.' : ' Deep scan is off.');
  } else if (hookStatus.mode === 'live') {
    cls = settings.deepScan ? 'dom' : 'live'; label = settings.deepScan ? 'Starting scan…' : 'Live only';
    text = settings.deepScan ? 'Connected. Deep scan is starting.' : 'Connected, but deep scan is off: only channels Discord sends live are watched.';
  } else if (hookStatus.mode === 'dom') {
    cls = 'off'; label = 'Hook failed';
    text = hookStatus.found?.login
      ? 'Could not attach to the Discord app internals. Deep scan should switch to API mode shortly.'
      : 'Could not attach to the Discord app, and no Discord API request has been seen yet. Press Reconnect, then click any channel in the Discord tab once. If it stays like this, press "Copy diagnostics" and send the result.';
  }
  else if (hookStatus.mode === 'none' && state.discordOpen) { label = 'Connecting…'; text = 'Waiting for the Discord tab to finish loading. Press Reconnect if this persists.'; }
  st.className = `status ${cls}`;
  $('b', st).textContent = label;
  $('#statusText').textContent = text;

  const sc = state.scanStatus;
  let scanLine = 'Deep scan: off.';
  if (settings.deepScan) {
    if (!sc || !state.discordOpen) scanLine = 'Deep scan: waiting for a Discord tab.';
    else if (sc.state === 'waiting' || sc.state === 'queued') scanLine = `Deep scan: starting… ${sc.lastError || ''}`;
    else {
      const dur = (ms) => ms < 90e3 ? `${Math.max(1, Math.round(ms / 1000))}s` : ms < 5400e3 ? `${Math.round(ms / 60e3)} min` : `${(ms / 3600e3).toFixed(1)} h`;
      scanLine = !sc.pending && sc.lastCycleAt
        ? `Deep scan: ${sc.channels} channels + ${sc.threads || 0} threads/posts · busy channels checked about every ${dur(sc.hotEveryMs || 45e3)} · every channel at least every ${dur(sc.oldestMs || 0)} · ${sc.requests} requests`
        : `Deep scan: first look at ${sc.channels} channels + ${sc.threads || 0} threads/posts in progress${sc.pending ? ` (${sc.pending} to go)` : ''} · ${sc.requests} requests so far`;
      if (sc.latency > 1500) scanLine += ` · slow connection (${(sc.latency / 1000).toFixed(1)}s per request), pacing itself`;
      if (sc.lastError) scanLine += ` · last issue: ${sc.lastError}`;
    }
  }
  $('#scanText').textContent = scanLine;
  const cv = sc?.coverage;
  $('#coverageText').textContent = settings.deepScan && cv && state.discordOpen
    ? `Watching ${sc.servers || '?'} servers: ` + [
        [cv.announcement, 'announcement'], [cv.forum, 'forum'], [cv.media, 'media'], [cv.posts, 'forum/media posts'],
        [cv.text, 'text'], [cv.threads, 'threads'], [cv.voice, 'voice chat'], [cv.stage, 'stage'],
      ].filter(([n]) => n).map(([n, l]) => `${n} ${l}`).join(' · ')
      + ` · plus server events. ${sc.priority || 0} announcement/post/job-type channels are checked at least every 2 minutes; every server's channel list every 3 minutes.`
    : '';
  const f = hookStatus.found;
  $('#hookText').textContent = f && state.discordOpen
    ? 'Discord: ' + [['live connection', (hookStatus.diag?.gatewayEvents || 0) > 0 || f.dispatcher], ['server list', f.guilds || (hookStatus.diag?.gatewayGuilds || 0) > 0], ['login', f.login]]
        .map(([n, ok]) => `${n} ${ok ? '✓' : '✗'}`).join(' · ')
      + (hookStatus.diag?.gatewayGuilds ? ` · ${hookStatus.diag.gatewayGuilds} servers` : '')
      + (hookStatus.diag?.liveSubscribed ? ` · live push requested for ${hookStatus.diag.liveSubscribed} more servers` : '')
      + (hookStatus.diag?.liveGuilds ? ` · live messages seen from ${hookStatus.diag.liveGuilds} servers` : '')
    : '';
  const s = state.stats;
  $('#statsText').textContent = s
    ? `Messages checked: ${(s.live || 0) + (s.scan || 0) + (s.screen || 0)} (live ${s.live || 0}, deep scan ${s.scan || 0}${s.screen ? `, screen ${s.screen}` : ''})${s.lastAt ? ` · latest ${ago(s.lastAt)}` : ''}`
    : 'Messages checked: 0';

  const unread = links.filter((l) => !l.clicked).length;
  const lc = $('#linksCount');
  lc.textContent = links.length ? (unread ? `${unread}/${links.length}` : links.length) : '';
  lc.classList.toggle('hot', unread > 0);
  $('#savedCount').textContent = saved.length || '';
  $('#kwCount').textContent = keywords.length || '';

  $('#collectionsList').replaceChildren(...state.collections.map((c) => el('option', { value: c })));
}

function renderLinks() {
  const list = $('#linkList');
  const q = $('#linkFilter').value.trim().toLowerCase();
  const items = state.links.filter((l) => !q ||
    [l.snippet, l.guildName, l.channelName, l.author, ...(l.keywords || [])].join(' ').toLowerCase().includes(q));
  const tpl = $('#linkTpl');

  list.replaceChildren(...items.map((l) => {
    const li = tpl.content.firstElementChild.cloneNode(true);
    li.classList.toggle('clicked', !!l.clicked);
    $('.kws', li).replaceChildren(...(l.keywords || []).map((k) => el('span', { class: 'kw' }, k)));
    const t = $('time', li);
    t.textContent = ago(l.foundAt);
    t.title = new Date(l.messageTime || l.foundAt).toLocaleString();
    $('.snippet', li).append(highlight(l.snippet || '(no text)', l.keywords));
    $('.meta', li).textContent = [l.guildName, l.channelName && `#${l.channelName}`, l.author && `by ${l.author}`].filter(Boolean).join(' · ') || l.url;
    $('.meta', li).title = l.url;
    if (l.via === 'scan') $('.meta', li).prepend(el('span', { class: 'via', style: 'margin:0 4px 0 0' }, 'deep scan'));
    if (l.kind === 'post') $('.meta', li).prepend(el('span', { class: 'via post', style: 'margin:0 4px 0 0' }, 'post / thread'));
    if (l.kind === 'event') $('.meta', li).prepend(el('span', { class: 'via post', style: 'margin:0 4px 0 0' }, 'server event'));
    if (l.kind === 'stage') $('.meta', li).prepend(el('span', { class: 'via post', style: 'margin:0 4px 0 0' }, 'stage'));

    const body = $('.body', li);
    const open = () => act('openLink', { id: l.id });
    body.addEventListener('click', open);
    body.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
    $('.del', li).addEventListener('click', () => act('removeLink', { id: l.id }));

    const form = $('.save-form', li);
    $('.save', li).addEventListener('click', () => {
      form.hidden = !form.hidden;
      setEditing(!form.hidden);
      if (!form.hidden) {
        form.collection.value = state.collections[0] || 'General';
        form.name.focus();
      }
    });
    $('.cancel', form).addEventListener('click', () => { form.hidden = true; setEditing(false); });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      await act('saveLink', { linkId: l.id, name: form.name.value, collection: form.collection.value });
      form.hidden = true;
      setEditing(false);
      const b = $('.save', li); b.textContent = '★ Saved'; setTimeout(() => { b.textContent = '☆ Save'; }, 1500);
    });
    return li;
  }));
  $('#linksEmpty').classList.toggle('hidden', items.length > 0);
  $('#linksEmpty').textContent = state.links.length && !items.length
    ? 'No links match the filter.'
    : 'No matches yet. Add keywords, then keep a Discord tab open.';
}

function renderSaved() {
  const wrap = $('#savedGroups');
  const groups = state.collections.map((c) => ({ name: c, items: state.saved.filter((s) => s.collection === c) }));
  // Items whose collection was removed out from under them
  const orphan = state.saved.filter((s) => !state.collections.includes(s.collection));
  if (orphan.length) groups.push({ name: orphan[0].collection, items: orphan });

  wrap.replaceChildren(...groups.map((g) => {
    const head = el('div', { class: 'group-head' },
      el('span', { class: 'gname' }, `${g.name} (${g.items.length})`),
      el('button', { class: 'act', title: 'Rename collection', onclick: () => renameCollectionUI(head, g.name) }, '✎'),
      el('button', { class: 'act del', title: 'Delete collection and its links', onclick: (e) => {
        const b = e.currentTarget;
        if (b.dataset.armed) { act('deleteCollection', { name: g.name }); return; }
        b.dataset.armed = '1'; b.textContent = g.items.length ? `Delete ${g.items.length} link(s)?` : 'Delete?';
        setTimeout(() => { delete b.dataset.armed; b.textContent = '✕'; }, 3000);
      } }, '✕'));
    const ul = el('ul', { class: 'list' }, g.items.map(savedItem));
    if (!g.items.length) ul.append(el('li', { class: 'hint', style: 'padding:4px 2px' }, 'Empty'));
    return el('div', { class: 'group' }, head, ul);
  }));
  $('#savedEmpty').classList.toggle('hidden', state.saved.length > 0);
}

function savedItem(s) {
  const li = el('li', { class: 'item saved-item' });
  const open = () => act('openSaved', { id: s.id });
  const body = el('div', { class: 'body', tabindex: '0', title: s.url, onclick: open, onkeydown: (e) => { if (e.key === 'Enter') open(); } },
    el('div', { class: 'top' }, el('span', { class: 'name' }, s.name), el('time', {}, ago(s.savedAt))),
    el('div', { class: 'snippet' }, s.snippet || ''),
    el('div', { class: 'meta' }, s.where || s.url));
  const actions = el('div', { class: 'actions' },
    el('button', { class: 'act', title: 'Rename / move', onclick: () => toggleEdit() }, '✎ Edit'),
    el('button', { class: 'act del', title: 'Remove from saved', onclick: () => act('removeSaved', { id: s.id }) }, '✕'));
  li.append(body, actions);

  function toggleEdit() {
    const existing = $('.edit-row', li);
    if (existing) { existing.remove(); setEditing(false); return; }
    const name = el('input', { value: s.name, placeholder: 'Name' });
    const col = el('input', { value: s.collection, list: 'collectionsList', placeholder: 'Collection' });
    const save = async () => {
      await act('updateSaved', { id: s.id, name: name.value, collection: col.value });
      row.remove(); setEditing(false);
    };
    const row = el('form', { class: 'edit-row', onsubmit: (e) => { e.preventDefault(); save(); } },
      name, col,
      el('button', { class: 'btn primary', type: 'submit' }, 'Save'),
      el('button', { class: 'btn ghost', type: 'button', onclick: () => { row.remove(); setEditing(false); } }, 'Cancel'));
    li.append(row);
    setEditing(true);
    name.focus(); name.select();
  }
  return li;
}

function renameCollectionUI(head, oldName) {
  setEditing(true);
  const input = el('input', { value: oldName });
  let finished = false;
  const done = async (commit) => {
    if (finished) return;
    finished = true;
    if (commit) {
      const r = await act('renameCollection', { from: oldName, to: input.value });
      if (r?.error) flash($('#savedMsg'), r.error, 'err');
    }
    setEditing(false);
    render();
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
  input.addEventListener('blur', () => done(true), { once: true });
  head.replaceChildren(input);
  input.focus(); input.select();
}

function renderKeywords() {
  $('#kwList').replaceChildren(...state.keywords.map((k) =>
    el('li', {}, el('span', {}, k),
      el('button', { title: `Delete "${k}"`, onclick: () => act('removeKeyword', { keyword: k }) }, '×'))));
  $('#kwEmpty').classList.toggle('hidden', state.keywords.length > 0);
}

// ---- events ------------------------------------------------------------------------
$$('.tabs button').forEach((b) => b.addEventListener('click', () => {
  $$('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${b.dataset.tab}`));
  localStorage.setItem('dkw-tab', b.dataset.tab);
}));
const lastTab = localStorage.getItem('dkw-tab');
if (lastTab) $(`.tabs button[data-tab="${lastTab}"]`)?.click();

for (const id of ['#alertsToggle', '#alertsToggle2']) {
  $(id).addEventListener('change', (e) => act('setSetting', { key: 'alerts', value: e.target.checked }));
}
$('#monitorToggle').addEventListener('change', (e) => act('setSetting', { key: 'monitoring', value: e.target.checked }));
$('#keepTabToggle').addEventListener('change', (e) => act('setSetting', { key: 'keepTabOpen', value: e.target.checked }));
$('#deepToggle').addEventListener('change', (e) => act('setSetting', { key: 'deepScan', value: e.target.checked }));
$('#scanInterval').addEventListener('change', (e) => act('setSetting', { key: 'scanInterval', value: Number(e.target.value) }));
$('#lookback').addEventListener('change', (e) => act('setSetting', { key: 'lookbackMin', value: Number(e.target.value) }));
$('#matchMode').addEventListener('change', async (e) => { await act('setSetting', { key: 'matchMode', value: e.target.value }); runTest(); });
$('#gotoSettings').addEventListener('click', () => $('.tabs button[data-tab="settings"]').click());
$('#reconnect').addEventListener('click', async (e) => {
  e.target.textContent = 'Reconnecting…';
  await act('reconnect');
  setTimeout(() => { e.target.textContent = 'Reconnect'; }, 1500);
});
$('#resetStats').addEventListener('click', () => act('resetStats'));
$('#copyDiag').addEventListener('click', async (e) => {
  const s = await chrome.storage.local.get(['hookStatus', 'scanStatus', 'stats', 'settings']);
  const report = {
    extension: chrome.runtime.getManifest().version,
    browser: navigator.userAgent,
    discordTabsOpen: state.discordOpen,
    keywordCount: state.keywords.length,
    settings: s.settings, hook: s.hookStatus, scan: s.scanStatus, stats: s.stats,
  };
  await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
  e.target.textContent = 'Copied ✓';
  setTimeout(() => { e.target.textContent = 'Copy diagnostics'; }, 2000);
});

function runTest() {
  const text = $('#testInput').value;
  const out = $('#testResult');
  if (!text.trim()) { out.textContent = ''; return; }
  if (!state.keywords.length) { flash(out, 'Add some keywords first.', 'warn', 0); return; }
  const hits = DKWMatch.findHits(text, state.keywords, state.settings.matchMode);
  flash(out, hits.length ? `✓ Would be detected. Matches: ${hits.join(', ')}` : '✗ No keyword matches this message.', hits.length ? 'ok' : 'err', 0);
}
$('#testInput').addEventListener('input', runTest);

$('#openTab').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('src/popup.html?full') }));
$('#linkFilter').addEventListener('input', renderLinks);
$('#markAllRead').addEventListener('click', () => act('markAllRead'));
confirmClick($('#clearLinks'), () => act('clearLinks'));
confirmClick($('#clearLinks2'), () => act('clearLinks'));
confirmClick($('#clearKw'), () => act('clearKeywords'));
confirmClick($('#clearKw2'), () => act('clearKeywords'));

async function addKeywords() {
  const input = $('#kwInput');
  if (!input.value.trim()) return;
  const r = (await act('addKeywords', { text: input.value })) || {};
  const parts = [];
  if (r.added?.length) parts.push(`Added ${r.added.length}.`);
  if (r.duplicates?.length) parts.push(`Skipped duplicates: ${r.duplicates.join(', ')}`);
  flash($('#kwMsg'), parts.join(' ') || 'Nothing to add.', r.duplicates?.length ? 'warn' : 'ok', 6000);
  input.value = '';
  input.focus();
}
$('#addKw').addEventListener('click', addKeywords);
$('#kwInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); addKeywords(); }
});

async function addCollection() {
  const input = $('#newCollection');
  const r = await act('addCollection', { name: input.value });
  if (r?.error) flash($('#savedMsg'), r.error, 'err');
  else { input.value = ''; flash($('#savedMsg'), 'Collection added.'); }
}
$('#addCollection').addEventListener('click', addCollection);
$('#newCollection').addEventListener('keydown', (e) => { if (e.key === 'Enter') addCollection(); });

// ---- data ---------------------------------------------------------------------------
async function load() {
  const s = await chrome.storage.local.get(['keywords', 'links', 'saved', 'collections', 'settings', 'hookStatus', 'scanStatus', 'stats']);
  state = {
    keywords: s.keywords || [], links: s.links || [], saved: s.saved || [],
    collections: s.collections?.length ? s.collections : ['General'],
    settings: { alerts: true, monitoring: true, deepScan: true, keepTabOpen: true, scanInterval: 1000, matchMode: 'prefix', lookbackMin: 1440, ...(s.settings || {}) },
    hookStatus: s.hookStatus || {}, scanStatus: s.scanStatus || null, stats: s.stats || null,
  };
  const tabs = await chrome.tabs.query({ url: ['https://discord.com/*', 'https://ptb.discord.com/*', 'https://canary.discord.com/*'] });
  state.discordOpen = tabs.length > 0;
  if (!tabs.length) state.hookStatus = { mode: 'none' };
  render();
  runTest();
}
let loadTimer = null;
chrome.storage.onChanged.addListener((_c, area) => {
  if (area !== 'local') return;
  clearTimeout(loadTimer);
  loadTimer = setTimeout(load, 150); // coalesce bursts (scan status updates)
});
load();
setInterval(() => { if (!editing) renderLinks(); }, 60000); // refresh "x min ago"
