// Service worker: keyword matching, storage, notifications, navigation.
// All mutations of the main state go through `mutate()` so concurrent updates never clobber each other.
importScripts('matcher.js');

const MAX_LINKS = 2000;
const DISCORD_URLS = ['https://discord.com/*', 'https://ptb.discord.com/*', 'https://canary.discord.com/*'];
const DEFAULT_SETTINGS = { alerts: true, monitoring: true, deepScan: true, keepTabOpen: true, migratedAlwaysOn: true, scanInterval: 1000, matchMode: 'prefix', lookbackMin: 1440 };
const DEFAULTS = {
  keywords: [],
  links: [],        // newest first
  saved: [],        // { id, name, url, collection, snippet, where, savedAt }
  collections: ['General'],
  settings: DEFAULT_SETTINGS,
};
const STATE_KEYS = Object.keys(DEFAULTS);

async function getState() {
  const s = await chrome.storage.local.get(STATE_KEYS);
  return { ...structuredClone(DEFAULTS), ...s, settings: { ...DEFAULT_SETTINGS, ...(s.settings || {}) } };
}

let queue = Promise.resolve();
function mutate(fn) {
  const run = queue.then(async () => {
    const state = await getState();
    const result = await fn(state);
    await chrome.storage.local.set(state);
    return result;
  });
  queue = run.catch(() => {});
  return run;
}

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const norm = (k) => k.trim().replace(/\s+/g, ' ');

async function updateBadge(links) {
  const n = (links || (await getState()).links).filter((l) => !l.clicked).length;
  await chrome.action.setBadgeBackgroundColor({ color: '#5865F2' });
  await chrome.action.setBadgeText({ text: n ? (n > 999 ? '999+' : String(n)) : '' });
}

// ---- "messages checked" counters (proves the watcher is receiving traffic) -----------
let stats = null, statsLoad = null, statsDirty = false;
async function countMessages(list) {
  if (!stats) {
    statsLoad ||= chrome.storage.local.get('stats').then((r) => r.stats || { live: 0, scan: 0, screen: 0, lastAt: 0, since: Date.now() });
    const loaded = await statsLoad;
    stats ||= loaded;
  }
  for (const m of list) stats[m.via || 'live'] = (stats[m.via || 'live'] || 0) + 1;
  stats.lastAt = Date.now();
  if (!statsDirty) {
    statsDirty = true;
    setTimeout(() => { statsDirty = false; chrome.storage.local.set({ stats }); }, 3000);
  }
}

// ---- incoming messages -----------------------------------------------------------------
async function handleMessages(list) {
  list = (Array.isArray(list) ? list : [list]).filter((m) => m?.id && m.text);
  if (!list.length) return;
  countMessages(list);
  const { keywords, settings } = await getState();
  if (settings.monitoring === false || !keywords.length) return;

  const matched = [];
  for (const m of list) {
    const hits = DKWMatch.findHits(m.text, keywords, settings.matchMode);
    if (hits.length) matched.push({ m, hits });
  }
  if (!matched.length) return;

  const added = await mutate((s) => {
    const have = new Set(s.links.map((l) => l.messageId));
    const out = [];
    for (const { m, hits } of matched) {
      if (have.has(m.id)) continue;
      have.add(m.id);
      out.push({
        id: uid(),
        messageId: m.id,
        url: m.kind === 'event'
          ? `https://discord.com/events/${m.guildId}/${m.id}`
          : m.kind === 'post' || m.kind === 'stage'
            ? `https://discord.com/channels/${m.guildId}/${m.channelId}`
            : `https://discord.com/channels/${m.guildId}/${m.channelId}/${m.id}`,
        kind: m.kind || 'message',
        guildName: m.guildName || '',
        channelName: m.channelName || '',
        author: m.author || '',
        snippet: m.text.replace(/\s+/g, ' ').slice(0, 400),
        keywords: hits,
        via: m.via || 'live',
        messageTime: m.timestamp,
        foundAt: Date.now(),
        clicked: false,
      });
    }
    // newest message first
    out.sort((a, b) => (BigInt(b.messageId) > BigInt(a.messageId) ? 1 : -1));
    s.links.unshift(...out);
    if (s.links.length > MAX_LINKS) s.links.length = MAX_LINKS;
    return out;
  });
  if (!added.length) return;
  updateBadge();
  if (settings.alerts) notify(added);
}

function notify(added) {
  const icon = chrome.runtime.getURL('icons/icon128.png');
  if (added.length > 3) {
    chrome.notifications.create(`summary:${Date.now()}`, {
      type: 'list', iconUrl: icon, priority: 1,
      title: `${added.length} new keyword matches`,
      message: '',
      items: added.slice(0, 5).map((l) => ({ title: l.keywords.join(', '), message: l.snippet.slice(0, 80) })),
    });
    return;
  }
  for (const link of added) {
    const where = [link.guildName, link.channelName && `#${link.channelName}`].filter(Boolean).join(' · ');
    chrome.notifications.create(`link:${link.id}`, {
      type: 'basic', iconUrl: icon, priority: 1,
      title: `Keyword: ${link.keywords.join(', ')}`,
      message: link.snippet.slice(0, 180) || '(no text)',
      contextMessage: [link.author, where].filter(Boolean).join(' — '),
    });
  }
}

// ---- navigation ---------------------------------------------------------------
async function openUrl(url) {
  const path = new URL(url).pathname;
  const tabs = await chrome.tabs.query({ url: DISCORD_URLS });
  const tab = tabs.find((t) => t.active) || tabs[0];
  if (!tab) { await chrome.tabs.create({ url }); return; }
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  try {
    if (path.startsWith('/events/')) throw new Error('full navigation');
    await chrome.tabs.sendMessage(tab.id, { type: 'navigate', path });
  } catch (_) {
    await chrome.tabs.update(tab.id, { url: `${new URL(tab.url).origin}${path}` });
  }
}

async function openLink(id) {
  const link = await mutate((s) => {
    const l = s.links.find((x) => x.id === id);
    if (l) l.clicked = true;
    return l;
  });
  if (link) { updateBadge(); await openUrl(link.url); }
}

// Content scripts must start before Discord's own code to attach reliably, so Discord tabs that were
// already open when the extension was installed/updated are reloaded (Discord restores the same view).
async function injectIntoOpenTabs() {
  await chrome.storage.local.remove(['hookStatus', 'scanStatus']);
  const tabs = await chrome.tabs.query({ url: DISCORD_URLS });
  for (const t of tabs) {
    try { await chrome.tabs.reload(t.id); } catch (_) { /* tab may be discarded */ }
  }
}

// ---- always-on monitoring ------------------------------------------------------
// Wake-up service for the page: timers in background tabs are throttled, port messages are not.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'dkw-timer') return;
  port.onMessage.addListener((m) => {
    if (!m?.id) return;
    setTimeout(() => { try { port.postMessage({ wake: m.id }); } catch (_) {} }, Math.min(Math.max(0, m.ms | 0), 10000));
  });
});

// Never let Chrome's Memory Saver unload a watched Discord tab.
const protectedTabs = new Set();
function protectTab(tabId) {
  if (protectedTabs.has(tabId)) return;
  protectedTabs.add(tabId);
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => protectedTabs.delete(tabId));
}
chrome.tabs.onRemoved.addListener((id) => protectedTabs.delete(id));

// Keep one Discord tab open (pinned, in the background) so monitoring never stops.
let ensuring = false;
async function ensureDiscordTab() {
  if (ensuring) return;
  ensuring = true;
  try {
    const { settings } = await getState();
    if (settings.monitoring === false || !settings.keepTabOpen) return;
    const tabs = await chrome.tabs.query({ url: DISCORD_URLS });
    if (tabs.length) {
      for (const t of tabs) {
        if (t.discarded) await chrome.tabs.reload(t.id).catch(() => {});
        protectTab(t.id);
      }
      return;
    }
    const win = (await chrome.windows.getAll({ windowTypes: ['normal'] }))[0];
    if (!win) return; // no browser window open
    const t = await chrome.tabs.create({ url: 'https://discord.com/app', active: false, pinned: true, windowId: win.id });
    protectTab(t.id);
  } catch (_) {
  } finally { ensuring = false; }
}
chrome.alarms.create('dkw-ensure-tab', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'dkw-ensure-tab') ensureDiscordTab(); });

// ---- actions from the popup ---------------------------------------------------
const actions = {
  addKeywords: ({ text }) => mutate((s) => {
    const have = new Set(s.keywords.map((k) => k.toLowerCase()));
    const added = [], duplicates = [];
    for (const raw of String(text).split(/\r?\n/)) {
      const k = norm(raw);
      if (!k) continue;
      if (have.has(k.toLowerCase())) { duplicates.push(k); continue; }
      have.add(k.toLowerCase());
      s.keywords.push(k);
      added.push(k);
    }
    return { added, duplicates };
  }),
  removeKeyword: ({ keyword }) => mutate((s) => { s.keywords = s.keywords.filter((k) => k !== keyword); }),
  clearKeywords: () => mutate((s) => { s.keywords = []; }),

  openLink: ({ id }) => openLink(id),
  removeLink: async ({ id }) => { await mutate((s) => { s.links = s.links.filter((l) => l.id !== id); }); updateBadge(); },
  clearLinks: async () => { await mutate((s) => { s.links = []; }); updateBadge(); },
  markAllRead: async () => { await mutate((s) => { s.links.forEach((l) => { l.clicked = true; }); }); updateBadge(); },

  saveLink: ({ linkId, name, collection }) => mutate((s) => {
    const l = s.links.find((x) => x.id === linkId);
    if (!l) return { error: 'Link not found' };
    const col = norm(collection || '') || 'General';
    if (!s.collections.includes(col)) s.collections.push(col);
    s.saved.unshift({
      id: uid(), name: norm(name || '') || l.snippet.slice(0, 60) || 'Untitled',
      url: l.url, collection: col, snippet: l.snippet,
      where: [l.guildName, l.channelName && `#${l.channelName}`].filter(Boolean).join(' · '),
      savedAt: Date.now(),
    });
    return { ok: true };
  }),
  updateSaved: ({ id, name, collection }) => mutate((s) => {
    const it = s.saved.find((x) => x.id === id);
    if (!it) return;
    if (name !== undefined && norm(name)) it.name = norm(name);
    if (collection !== undefined && norm(collection)) {
      it.collection = norm(collection);
      if (!s.collections.includes(it.collection)) s.collections.push(it.collection);
    }
  }),
  removeSaved: ({ id }) => mutate((s) => { s.saved = s.saved.filter((x) => x.id !== id); }),
  openSaved: async ({ id }) => {
    const { saved } = await getState();
    const it = saved.find((x) => x.id === id);
    if (it) await openUrl(it.url);
  },
  addCollection: ({ name }) => mutate((s) => {
    const n = norm(name || '');
    if (!n) return { error: 'Name is empty' };
    if (s.collections.some((c) => c.toLowerCase() === n.toLowerCase())) return { error: 'Collection already exists' };
    s.collections.push(n);
    return { ok: true };
  }),
  renameCollection: ({ from, to }) => mutate((s) => {
    const n = norm(to || '');
    if (!n || from === n) return;
    if (s.collections.some((c) => c.toLowerCase() === n.toLowerCase() && c !== from)) return { error: 'Collection already exists' };
    s.collections = s.collections.map((c) => (c === from ? n : c));
    s.saved.forEach((x) => { if (x.collection === from) x.collection = n; });
    return { ok: true };
  }),
  deleteCollection: ({ name }) => mutate((s) => {
    s.collections = s.collections.filter((c) => c !== name);
    s.saved = s.saved.filter((x) => x.collection !== name);
    if (!s.collections.length) s.collections = ['General'];
  }),

  setSetting: async ({ key, value }) => {
    await mutate((s) => { s.settings[key] = value; });
    if (key === 'keepTabOpen' || key === 'monitoring') ensureDiscordTab();
  },
  resetStats: async () => { stats = { live: 0, scan: 0, screen: 0, lastAt: 0, since: Date.now() }; await chrome.storage.local.set({ stats }); },
  reconnect: () => injectIntoOpenTabs(),
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  switch (msg?.type) {
    case 'discord-messages': handleMessages(msg.data); return;
    case 'discord-message': handleMessages([msg.data]); return;
    case 'hook-status':
      if (sender.tab?.id) protectTab(sender.tab.id);
      chrome.storage.local.set({ hookStatus: { ...msg.data, at: Date.now() } });
      return;
    case 'scan-status': chrome.storage.local.set({ scanStatus: { ...msg.data, at: Date.now() } }); return;
    case 'action':
      if (actions[msg.op] && !sender.tab) {
        Promise.resolve(actions[msg.op](msg.args || {}))
          .then((r) => reply(r ?? { ok: true }))
          .catch((e) => reply({ error: String(e?.message || e) }));
        return true;
      }
  }
});

chrome.notifications.onClicked.addListener((nid) => {
  if (nid.startsWith('link:')) openLink(nid.slice(5));
  else if (nid.startsWith('summary:')) chrome.tabs.create({ url: chrome.runtime.getURL('src/popup.html?full') });
  chrome.notifications.clear(nid);
});

chrome.runtime.onInstalled.addListener(async () => {
  const s = await chrome.storage.local.get(null);
  const fill = {};
  for (const [k, v] of Object.entries(DEFAULTS)) if (!(k in s)) fill[k] = v;
  if (s.settings) {
    fill.settings = { ...DEFAULT_SETTINGS, ...s.settings };
    // v1.2: all servers are monitored automatically -> deep scan and the background tab are on by default.
    if (!s.settings.migratedAlwaysOn) Object.assign(fill.settings, { deepScan: true, keepTabOpen: true, migratedAlwaysOn: true });
  }
  await chrome.storage.local.set(fill);
  updateBadge();
  await injectIntoOpenTabs();
  ensureDiscordTab();
});
chrome.runtime.onStartup.addListener(() => { updateBadge(); ensureDiscordTab(); });
