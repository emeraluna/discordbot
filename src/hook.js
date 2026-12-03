// Runs in the page's own JS context (MAIN world) on discord.com.
//
// Sources of text:
//  1. LIVE   - the Discord client's internal events (passive, zero requests):
//              MESSAGE_CREATE, MESSAGE_UPDATE (edits, late embeds), THREAD_CREATE (new forum posts / threads).
//              Discord does NOT deliver these for every channel of large servers, only ones you open.
//  2. DEEP SCAN (opt-in) - walks every readable text / announcement / voice-chat / stage channel, every forum
//              and media channel, and every active thread (forum posts AND threads inside text channels) in every
//              joined server, fetching new messages through the client's own API module. Rate-limited and
//              activity-prioritised. Only one Discord tab scans at a time (Web Locks).
//
// Text checked per message: content, embeds (title, description, author, fields, footer, provider), components
// (incl. Components V2 text displays used by job-board bots), button/select labels, attachment names and
// descriptions, poll question and answers, sticker names, forwarded messages. Forum posts are checked together
// with their title and tag names.
(() => {
  if (window.__dkwHookInstalled) { window.__dkwHello?.(); return; }
  window.__dkwHookInstalled = true;

  const diag = { startedAt: new Date().toISOString(), earlyCapture: document.readyState === 'loading', captured: 0,
                 pushTried: 0, pushError: '', chunkGlobals: [], modules: 0, authSeen: false, rest: null, errors: [] };
  let LS = null; try { LS = window.localStorage; } catch (_) {}
  const noteErr = (where, e) => { if (diag.errors.length < 8) diag.errors.push(`${where}: ${String(e?.message || e).slice(0, 120)}`); };

  // (a) Catch webpack's require function the moment Discord's runtime creates it: the runtime does
  //     `__webpack_require__.m = modules`, which passes through this setter. Removed after 3 minutes.
  const capturedReqs = [];
  try {
    if (!Object.getOwnPropertyDescriptor(Function.prototype, 'm')) {
      Object.defineProperty(Function.prototype, 'm', {
        configurable: true, enumerable: false,
        get() { return undefined; },
        set(v) {
          Object.defineProperty(this, 'm', { value: v, configurable: true, writable: true, enumerable: true });
          try { if (v && typeof v === 'object' && typeof this === 'function') { capturedReqs.push(this); diag.captured = capturedReqs.length; } } catch (_) {}
        },
      });
      setTimeout(() => { try { delete Function.prototype.m; } catch (_) {} }, 60000);
    }
  } catch (e) { noteErr('capture', e); }

  // (b) Remember the auth header Discord's own app sends with its API calls, so deep scan works even if the
  //     internal modules can't be found. It is only ever sent back to discord.com, never anywhere else.
  let observedAuth = '';
  let nativeFetch = null;
  // Discord's own API traffic and the user's input, in this tab and (via BroadcastChannel) in other Discord tabs.
  // The deep scan waits while Discord is loading something, so chat history etc. always comes first.
  const busy = { inflight: 0, lastEnd: 0, changedAt: 0, lastInput: 0, remoteReq: 0, remoteInput: 0, sent: {} };
  let busyChan = null;
  try {
    busyChan = new BroadcastChannel('dkw-busy');
    busyChan.onmessage = (e) => { if (e.data === 'req') busy.remoteReq = Date.now(); else if (e.data === 'input') busy.remoteInput = Date.now(); };
  } catch (_) {}
  const shout = (what) => {
    const now = Date.now();
    if (!busyChan || now - (busy.sent[what] || 0) < 1000) return;
    busy.sent[what] = now;
    try { busyChan.postMessage(what); } catch (_) {}
  };
  const reqStart = () => { busy.inflight++; busy.changedAt = Date.now(); shout('req'); };
  const reqEnd = () => { busy.inflight = Math.max(0, busy.inflight - 1); busy.lastEnd = busy.changedAt = Date.now(); };
  const isApi = (url) => /\/api\/(v\d+\/)?/.test(String(url || ''));
  try {
    const onInput = () => { busy.lastInput = Date.now(); shout('input'); };
    for (const ev of ['keydown', 'pointerdown', 'wheel']) window.addEventListener(ev, onInput, { capture: true, passive: true });
  } catch (_) {}
  const noteAuth = (url, v) => {
    if (typeof v === 'string' && v.length > 20 && /\/api\//.test(String(url || '/api/'))) { observedAuth = v; diag.authSeen = true; }
  };
  try {
    const XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.open = function (method, url) { this.__dkwUrl = url; this.__dkwGet = /^get$/i.test(String(method || '')); return XO.apply(this, arguments); };
    XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
      try { if (/^authorization$/i.test(k)) noteAuth(this.__dkwUrl, v); } catch (_) {}
      return XS.apply(this, arguments);
    };
    const XSend = XMLHttpRequest.prototype.send;
    if (XSend) XMLHttpRequest.prototype.send = function () {
      try {
        if (this.__dkwGet && isApi(this.__dkwUrl)) {
          reqStart();
          let done = false;
          this.addEventListener('loadend', () => { if (!done) { done = true; reqEnd(); } });
        }
      } catch (_) {}
      return XSend.apply(this, arguments);
    };
    const F = window.fetch;
    nativeFetch = F;
    window.fetch = function (input, init) {
      let url = '', get = true;
      try {
        url = typeof input === 'string' ? input : input?.url || String(input || '');
        get = /^get$/i.test(String(init?.method || (input instanceof Request ? input.method : 'GET')));
        const h = init?.headers || (input instanceof Request ? input.headers : null);
        const v = h && (typeof h.get === 'function' ? h.get('Authorization') : h.Authorization || h.authorization);
        if (v) noteAuth(url, v);
      } catch (_) {}
      const p = F.apply(this, arguments);
      try { if (get && isApi(url) && p && typeof p.then === 'function') { reqStart(); p.then(reqEnd, reqEnd); } } catch (_) {}
      return p;
    };
  } catch (e) { noteErr('auth-observer', e); }

  // (c) Read Discord's own live connection (the "gateway"). Every event the server pushes to this browser,
  //     including READY (all servers, channels, roles, events), passes through JSON.parse in the Discord app
  //     after decompression. We look at the parsed object and hand it back unchanged.
  diag.gatewayEvents = 0; diag.gatewayMessages = 0; diag.gatewayGuilds = 0; diag.gatewaySocket = '';
  const nativeParse = JSON.parse;
  try {
    JSON.parse = function parse(text, reviver) {
      const r = nativeParse.call(this, text, reviver);
      if (r !== null && typeof r === 'object' && r.op === 0 && typeof r.t === 'string' && r.d && typeof r.s === 'number') {
        try { onGateway(r.t, r.d); } catch (e) { noteErr(`gateway ${r.t}`, e); }
      }
      return r;
    };
  } catch (e) { noteErr('gateway-tap', e); }
  // (d) Live push for every server. Discord only pushes new messages of large servers to the app after it
  //     "subscribes" to that server, which the app does for the server you open. We send the same kind of
  //     subscription, copied from the app's own, for every other server, so their new messages arrive live too.
  //     Only the message type the app itself uses is sent; the server you have open is left to the app.
  const gwSub = { ws: null, op: 0, template: null, clientGuilds: new Set(), done: new Set(), running: false };
  diag.liveSubscribed = 0; diag.liveGuilds = 0;
  const liveGuildSet = new Set();
  let wsSend = null;
  function watchOutgoing(data) {
    if (typeof data !== 'string' || data.length > 100000) return;
    const m = /^\s*\{\s*"op"\s*:\s*(14|37)\b/.exec(data);
    if (!m) return;
    const o = nativeParse(data);
    if (m[1] === '37' && o?.d?.subscriptions && typeof o.d.subscriptions === 'object') {
      for (const [gid, v] of Object.entries(o.d.subscriptions)) { gwSub.clientGuilds.add(gid); if (!gwSub.template && v && typeof v === 'object') gwSub.template = v; }
      gwSub.op = 37;
    } else if (m[1] === '14' && o?.d?.guild_id) {
      gwSub.clientGuilds.add(o.d.guild_id);
      if (!gwSub.template) gwSub.template = o.d;
      if (!gwSub.op) gwSub.op = 14;
    }
    runSubscriptions();
  }
  function subShape(tpl) {
    const o = {};
    for (const [k, v] of Object.entries(tpl || {})) {
      if (k === 'guild_id') continue;
      if (typeof v === 'boolean') o[k] = ['typing', 'threads', 'activities'].includes(k);
      else if (Array.isArray(v)) o[k] = [];
      else if (v && typeof v === 'object') o[k] = {};
      else o[k] = v;
    }
    for (const k of ['typing', 'threads', 'activities']) if (!(k in o)) o[k] = true;
    return o;
  }
  async function runSubscriptions() {
    if (gwSub.running || !gwSub.ws || !gwSub.op || !gwSub.template || !wsSend) return;
    gwSub.running = true;
    try {
      const ws = gwSub.ws;
      await sleep(2000);
      for (;;) {
        if (ws !== gwSub.ws || ws.readyState !== 1) break;
        const ids = scanner.guildIds().filter((id) => !gwSub.done.has(id) && !gwSub.clientGuilds.has(id));
        if (!ids.length) break;
        const batch = ids.slice(0, gwSub.op === 37 ? 5 : 1);
        const shape = subShape(gwSub.template);
        const payload = gwSub.op === 37
          ? { op: 37, d: { subscriptions: Object.fromEntries(batch.map((id) => [id, { ...shape }])) } }
          : { op: 14, d: { guild_id: batch[0], ...shape } };
        wsSend.call(ws, JSON.stringify(payload));
        for (const id of batch) gwSub.done.add(id);
        diag.liveSubscribed = gwSub.done.size;
        await sleep(1500); // well under the gateway's send limit
      }
    } catch (e) { noteErr('live subscribe', e); } finally { gwSub.running = false; }
  }
  try {
    const NativeWS = window.WebSocket;
    wsSend = NativeWS.prototype?.send || null;
    window.WebSocket = new Proxy(NativeWS, {
      construct(target, args, newTarget) {
        const ws = Reflect.construct(target, args, newTarget);
        try {
          const u = String(args[0]);
          if (/gateway/i.test(u)) {
            diag.gatewaySocket = `${u.split('?')[0]} ${(u.match(/compress=[\w-]+/) || ['no compression'])[0]}`;
            gwSub.ws = ws; gwSub.done = new Set(); gwSub.clientGuilds = new Set(); diag.liveSubscribed = 0;
            const own = ws.send;
            ws.send = function (data) { try { watchOutgoing(data); } catch (_) {} return own.apply(this, arguments); };
          }
        } catch (_) {}
        return ws;
      },
    });
  } catch (e) { noteErr('ws-observer', e); }

  const SRC = 'dkw-hook';
  const post = (type, data) => window.postMessage({ source: SRC, type, data }, location.origin);
  // Timers in a background tab are throttled by Chrome (down to once a minute). So every wait also asks the
  // extension's service worker for a wake-up message, which is an event, not a timer, and is never throttled.
  // Whichever fires first wins. Long waits are split so the worker never has to stay up for long.
  const waiters = new Map();
  let waitSeq = 0;
  function sleepChunk(ms) {
    return new Promise((resolve) => {
      const id = ++waitSeq;
      const done = () => { if (waiters.delete(id)) resolve(); };
      waiters.set(id, done);
      post('sleep', { id, ms });
      setTimeout(done, ms);
    });
  }
  async function sleep(ms) {
    while (ms > 0) { const step = Math.min(ms, 10000); await sleepChunk(step); ms -= step; }
  }
  const DISCORD_EPOCH = 1420070400000n;
  const snowTime = (id) => { try { return Number((BigInt(id) >> 22n) + DISCORD_EPOCH); } catch (_) { return 0; } };
  const cmpId = (a, b) => { const x = BigInt(a), y = BigInt(b); return x < y ? -1 : x > y ? 1 : 0; };

  const M = {}; // discovered webpack modules
  let mode = 'none';

  // ---- webpack access -------------------------------------------------------
  let wreq = null;
  const cacheSize = (r) => { try { return r && r.c ? Object.keys(r.c).length : 0; } catch (_) { return 0; } };
  function getWebpackRequire() {
    if (wreq && cacheSize(wreq) > 0) { diag.modules = cacheSize(wreq); return wreq; }
    const candidates = [...capturedReqs];
    // Classic way: push a fake chunk into every webpack chunk array on the page.
    diag.chunkGlobals = Object.keys(window).filter((k) => /^webpackChunk/.test(k));
    for (const name of diag.chunkGlobals) {
      const chunk = window[name];
      if (!chunk || typeof chunk.push !== 'function') continue;
      for (const id of [Symbol('dkw'), `dkw${Date.now()}`, Math.floor(Math.random() * 1e9) + 1e9]) {
        diag.pushTried++;
        let got = null;
        try {
          chunk.push([[id], {}, (r) => { got = r; }]);
          try { chunk.pop(); } catch (_) {}
        } catch (e) { diag.pushError = String(e?.message || e).slice(0, 120); }
        if (got) { candidates.push(got); break; }
      }
    }
    // Pick the runtime that has loaded the most modules (Discord's main app).
    let best = null, bestN = 0;
    for (const r of candidates) { const n = cacheSize(r); if (n > bestN) { best = r; bestN = n; } }
    diag.modules = bestN;
    if (best) wreq = best;
    return best;
  }

  function* allExports(req) {
    for (const id in req.c) {
      const exp = req.c[id]?.exports;
      if (!exp || exp === window) continue;
      yield exp;
      if (typeof exp === 'object') {
        for (const key of Object.keys(exp)) {
          let v;
          try { v = exp[key]; } catch (_) { continue; }
          if (v && (typeof v === 'object' || typeof v === 'function')) yield v;
        }
      }
    }
  }

  const STORES = ['GuildStore', 'ChannelStore', 'PermissionStore', 'GuildChannelStore', 'ActiveThreadsStore', 'ThreadMembersStore'];
  const storeNames = new Set();
  let lastModCount = -1, lastWalkAt = 0;
  function findModules() {
    const req = getWebpackRequire();
    if (!req) return;
    // nothing new loaded since the last search: skip the expensive walk (but retry every 30s)
    if (diag.modules === lastModCount && Date.now() - lastWalkAt < 30e3) return;
    lastModCount = diag.modules; lastWalkAt = Date.now();
    diag.storesSeen = storeNames.size;
    diag.storeSample = [...storeNames].slice(0, 12);
    for (const o of allExports(req)) {
      try {
        if (!M.dispatcher && typeof o.subscribe === 'function' && typeof o.dispatch === 'function' &&
            typeof o.unsubscribe === 'function' &&
            ('_subscriptions' in o || '_actionHandlers' in o || typeof o.register === 'function')) {
          M.dispatcher = o;
        }
        if (!M.rest && typeof o.getAPIBaseURL === 'function' && typeof o.get === 'function') M.rest = o;
        if (!M.auth && typeof o.getToken === 'function' && typeof o.getId === 'function') M.auth = o;
        if (typeof o.getName === 'function' && o.constructor !== Function) {
          const n = o.getName();
          if (STORES.includes(n) && !M[n]) M[n] = o;
          if (typeof n === 'string' && /Store$/.test(n)) storeNames.add(n);
        }
        // Fallbacks by shape, in case Discord renames its stores.
        if (!M.GuildStore && typeof o.getGuild === 'function' && typeof o.getGuilds === 'function' && typeof o.getGuildCount === 'function') M.GuildStore = o;
        if (!M.ChannelStore && typeof o.getChannel === 'function' && typeof o.getMutableGuildChannelsForGuild === 'function') M.ChannelStore = o;
        if (!M.PermissionStore && typeof o.can === 'function' && typeof o.computePermissions === 'function') M.PermissionStore = o;
        if (!M.rest && o.HTTP && typeof o.HTTP.get === 'function' && typeof o.HTTP.getAPIBaseURL === 'function') M.rest = o.HTTP;
      } catch (_) { /* some getters throw; ignore */ }
    }
  }

  // ---- text extraction --------------------------------------------------------
  function componentText(list, parts, depth = 0) {
    if (!Array.isArray(list) || depth > 8) return;
    for (const c of list) {
      if (!c || typeof c !== 'object') continue;
      for (const k of ['content', 'label', 'placeholder', 'title', 'description']) {
        if (typeof c[k] === 'string' && c[k]) parts.push(c[k]);
      }
      if (Array.isArray(c.options)) for (const o of c.options) { if (o?.label) parts.push(o.label); if (o?.description) parts.push(o.description); }
      if (Array.isArray(c.items)) for (const it of c.items) if (it?.description) parts.push(it.description);
      if (c.accessory) componentText([c.accessory], parts, depth + 1);
      if (c.components) componentText(c.components, parts, depth + 1);
    }
  }

  function embedText(embeds, parts) {
    for (const e of embeds || []) {
      if (!e) continue;
      for (const k of ['title', 'description', 'rawTitle', 'rawDescription']) if (typeof e[k] === 'string' && e[k]) parts.push(e[k]);
      if (e.author?.name) parts.push(e.author.name);
      if (e.provider?.name) parts.push(e.provider.name);
      if (e.footer?.text) parts.push(e.footer.text);
      for (const f of e.fields || []) parts.push(`${f.name || f.rawName || ''} ${f.value || f.rawValue || ''}`);
    }
  }

  function messageText(m) {
    const parts = [];
    const add = (msg, depth = 0) => {
      if (!msg || depth > 2) return;
      if (msg.content) parts.push(msg.content);
      embedText(msg.embeds, parts);
      componentText(msg.components, parts);
      for (const a of msg.attachments || []) {
        for (const k of ['title', 'description', 'filename']) if (a?.[k]) parts.push(a[k]);
      }
      for (const s of msg.sticker_items || msg.stickerItems || []) if (s?.name) parts.push(s.name);
      if (msg.poll) {
        if (msg.poll.question?.text) parts.push(msg.poll.question.text);
        for (const a of msg.poll.answers || []) if (a?.poll_media?.text || a?.pollMedia?.text) parts.push(a.poll_media?.text || a.pollMedia.text);
      }
      for (const s of msg.message_snapshots || msg.messageSnapshots || []) add(s?.message || s, depth + 1); // forwards
    };
    add(m);
    // de-duplicate identical chunks (e.g. raw + rendered embed fields)
    return [...new Set(parts.map((p) => String(p).trim()).filter(Boolean))].join('\n');
  }

  function tagNames(thread, parent) {
    const ids = thread?.applied_tags || thread?.appliedTags || [];
    const avail = parent?.available_tags || parent?.availableTags || [];
    return ids.map((id) => avail.find((t) => t.id === id)?.name).filter(Boolean);
  }

  function channelInfo(channelId) {
    const ch = M.ChannelStore?.getChannel?.(channelId) || restChannels.get(channelId);
    if (!ch) return { name: '', guildId: null, ch: null };
    let name = ch.name || '';
    const parentId = ch.parent_id || ch.parentId;
    if (parentId && [10, 11, 12].includes(ch.type)) {
      const parent = M.ChannelStore?.getChannel?.(parentId) || restChannels.get(parentId);
      if (parent?.name) name = `${parent.name} › ${name}`;
    }
    return { name, guildId: ch.guild_id || ch.guildId || null, ch };
  }

  const restGuildNames = new Map();   // guildId -> name   (REST fallback)
  const restChannels = new Map();     // channelId -> channel (REST fallback)
  const guildName = (id) => M.GuildStore?.getGuild?.(id)?.name || restGuildNames.get(id) || '';

  function toPayload(m, guildId, channelId, via, channelName, extra) {
    const text = [extra, messageText(m)].filter(Boolean).join('\n');
    if (!text) return null;
    return {
      id: m.id, guildId, channelId, via,
      guildName: guildName(guildId),
      channelName: channelName || channelInfo(channelId).name,
      author: m.author?.global_name || m.author?.globalName || m.author?.username || '',
      text,
      timestamp: m.timestamp || new Date(snowTime(m.id)).toISOString(),
    };
  }

  // A forum post / thread as one searchable item: title + tags (+ opening message if known).
  function threadPayload({ id, name, tags, guildId, parentName, starter, via }) {
    const head = [name, tags?.length ? `[${tags.join(', ')}]` : ''].filter(Boolean).join('\n');
    const msg = starter || { id, author: null, timestamp: new Date(snowTime(id)).toISOString() };
    const p = toPayload(msg, guildId, id, via, `${parentName ? `${parentName} › ` : ''}${name || ''}`, head);
    if (p) { p.id = id; p.kind = 'post'; }
    return p;
  }

  // ---- 1. live events ---------------------------------------------------------
  function onMessage(ev) {
    try {
      const m = ev?.message;
      if (!m || !m.id || ev.optimistic) return;
      const channelId = m.channel_id || ev.channelId;
      const info = channelInfo(channelId);
      const guildId = m.guild_id || ev.guildId || info.guildId;
      if (!guildId) return; // servers only, not DMs
      if (ev.type === 'MESSAGE_CREATE') scanner.noteActivity(channelId, m.id);
      // MESSAGE_UPDATE may be partial: only send if it carries text
      let extra = '';
      if (info.ch && m.id === channelId) { // opening message of a forum post / thread
        const pid = info.ch.parent_id || info.ch.parentId;
        const parent = M.ChannelStore?.getChannel?.(pid) || restChannels.get(pid);
        const tags = tagNames(info.ch, parent);
        extra = [info.ch.name, tags.length ? `[${tags.join(', ')}]` : ''].filter(Boolean).join('\n');
      }
      const p = toPayload(m, guildId, channelId, 'live', info.name, extra);
      if (p) { if (extra) p.kind = 'post'; post('messages', [p]); }
    } catch (_) { /* never break Discord */ }
  }

  function onThreadCreate(ev) {
    try {
      const th = ev?.channel;
      if (!th?.id || ![10, 11, 12].includes(th.type)) return;
      const guildId = th.guild_id || th.guildId;
      if (!guildId) return;
      const pid = th.parent_id || th.parentId;
      const parent = M.ChannelStore?.getChannel?.(pid) || restChannels.get(pid);
      scanner.addThread(th, guildId, parent);
      scanner.noteActivity(th.id, th.id);
      const p = threadPayload({ id: th.id, name: th.name, tags: tagNames(th, parent), guildId, parentName: parent?.name, via: 'live' });
      if (p) post('messages', [p]);
    } catch (_) {}
  }

  // ---- 1b. gateway events (works even when the app internals can't be found) ---------
  const gw = { me: '', guilds: new Map() }; // guildId -> { id, name, ownerId, roles: Map(roleId -> perms), myRoles, memberKnown, channels: Set }
  const liveViaDispatcher = () => !!M.dispatcherSubscribed;

  function gwGuild(id) {
    let G = gw.guilds.get(id);
    if (!G) { G = { id, name: '', ownerId: '', roles: new Map(), myRoles: [], memberKnown: false, channels: new Set(), full: false }; gw.guilds.set(id, G); }
    return G;
  }
  function gwAddChannel(c, guildId) {
    if (!c?.id) return;
    c.guild_id = c.guild_id || guildId;
    if (!c.guild_id) return;
    const prev = restChannels.get(c.id);
    restChannels.set(c.id, prev ? Object.assign(prev, c) : c);
    gwGuild(c.guild_id).channels.add(c.id);
    if (THREAD_TYPES.has(c.type)) scanner.addThread(restChannels.get(c.id), c.guild_id, restChannels.get(c.parent_id));
  }
  function gwAddGuild(g, member) {
    if (!g?.id || g.unavailable) return;
    const props = g.properties || g;
    const G = gwGuild(g.id);
    if (props.name) G.name = props.name;
    if (props.owner_id) G.ownerId = props.owner_id;
    for (const r of g.roles || []) G.roles.set(r.id, BigInt(r.permissions || 0));
    if (Array.isArray(member?.roles)) { G.myRoles = member.roles; G.memberKnown = true; }
    restGuildNames.set(g.id, G.name);
    // Discord's web app caches servers locally and then receives only changes ("partial" data, no channel list).
    // Only a full channel list counts as complete; other servers get their channel list from the API.
    if (Array.isArray(g.channels) && g.channels.length && g.data_mode !== 'partial') G.full = true;
    for (const c of g.channels || []) if (!THREAD_TYPES.has(c.type)) gwAddChannel(c, g.id);
    for (const c of g.partial_updated_channels || []) if (!THREAD_TYPES.has(c.type)) gwAddChannel(c, g.id);
    for (const th of g.threads || []) gwAddChannel(th, g.id);
    for (const si of g.stage_instances || []) onStageInstance({ ...si, guild_id: si.guild_id || g.id }, 'live');
    for (const ev of g.guild_scheduled_events || []) onScheduledEvent({ ...ev, guild_id: ev.guild_id || g.id }, 'live');
    diag.gatewayGuilds = gw.guilds.size;
  }

  const LIST_EVENTS = new Set(['READY', 'GUILD_CREATE', 'GUILD_UPDATE', 'GUILD_DELETE', 'GUILD_ROLE_CREATE', 'GUILD_ROLE_UPDATE',
    'GUILD_ROLE_DELETE', 'CHANNEL_CREATE', 'CHANNEL_UPDATE', 'CHANNEL_DELETE']);
  function onGateway(t, d) {
    diag.gatewayEvents++;
    if (mode === 'none' || mode === 'dom') { if (mode === 'dom') stopDom(); mode = 'gateway'; setTimeout(() => status(), 0); }
    if (LIST_EVENTS.has(t)) scanner.chanDirty = true;
    switch (t) {
      case 'READY': {
        gw.me = d.user?.id || gw.me;
        (d.guilds || []).forEach((g, i) => {
          const mm = d.merged_members?.[i];
          const member = Array.isArray(mm) ? (mm.find((m) => (m.user_id || m.user?.id) === gw.me) || mm[0]) : null;
          gwAddGuild(g, member);
        });
        setTimeout(() => status(), 0);
        runSubscriptions();
        break;
      }
      case 'GUILD_CREATE':
        gwAddGuild(d, (d.members || []).find((m) => (m.user?.id || m.user_id) === gw.me));
        runSubscriptions();
        break;
      case 'GUILD_UPDATE': gwAddGuild({ ...d, channels: [], threads: [], guild_scheduled_events: [] }); break;
      case 'GUILD_DELETE': if (!d.unavailable) gw.guilds.delete(d.id); break;
      case 'GUILD_ROLE_CREATE': case 'GUILD_ROLE_UPDATE':
        if (d.guild_id && d.role) gwGuild(d.guild_id).roles.set(d.role.id, BigInt(d.role.permissions || 0));
        break;
      case 'GUILD_MEMBER_UPDATE':
        if (d.guild_id && d.user?.id === gw.me && Array.isArray(d.roles)) { const G = gwGuild(d.guild_id); G.myRoles = d.roles; G.memberKnown = true; scanner.chanDirty = true; }
        break;
      case 'CHANNEL_CREATE': case 'CHANNEL_UPDATE': if (d.guild_id) gwAddChannel(d, d.guild_id); break;
      case 'CHANNEL_DELETE': restChannels.delete(d.id); gw.guilds.get(d.guild_id)?.channels.delete(d.id); break;
      case 'THREAD_CREATE':
        if (d.guild_id) gwAddChannel(d, d.guild_id);
        if (!liveViaDispatcher()) onThreadCreate({ channel: d });
        break;
      case 'THREAD_UPDATE': if (d.guild_id) gwAddChannel(d, d.guild_id); break;
      case 'THREAD_LIST_SYNC': for (const th of d.threads || []) gwAddChannel(th, d.guild_id); break;
      case 'MESSAGE_CREATE': case 'MESSAGE_UPDATE':
        diag.gatewayMessages++;
        if (d.guild_id && !liveGuildSet.has(d.guild_id)) { liveGuildSet.add(d.guild_id); diag.liveGuilds = liveGuildSet.size; }
        if (!liveViaDispatcher()) onMessage({ type: t, message: d, guildId: d.guild_id, channelId: d.channel_id });
        break;
      case 'GUILD_SCHEDULED_EVENT_CREATE': case 'GUILD_SCHEDULED_EVENT_UPDATE':
        onScheduledEvent(d, 'live');
        break;
      case 'STAGE_INSTANCE_CREATE': case 'STAGE_INSTANCE_UPDATE':
        onStageInstance(d, 'live');
        break;
    }
  }

  // Live stage topics (public talks / announcements on stage).
  const seenStages = new Map();
  function onStageInstance(si, via) {
    if (!si?.id || !si.guild_id || !si.topic || seenStages.get(si.id) === si.topic) return;
    seenStages.set(si.id, si.topic);
    post('messages', [{
      id: si.id, guildId: si.guild_id, channelId: si.channel_id || '', via, kind: 'stage',
      guildName: guildName(si.guild_id), channelName: channelInfo(si.channel_id).name || 'Stage',
      author: '', text: si.topic, timestamp: new Date(snowTime(si.id)).toISOString(),
    }]);
  }

  // Server events (scheduled events): name, description and location are checked.
  const seenEvents = new Map(); // eventId -> text already sent
  function onScheduledEvent(ev, via) {
    if (!ev?.id || !ev.guild_id) return;
    const text = [ev.name, ev.description, ev.entity_metadata?.location].filter(Boolean).join('\n');
    if (!text || seenEvents.get(ev.id) === text) return;
    seenEvents.set(ev.id, text);
    post('messages', [{
      id: ev.id, guildId: ev.guild_id, channelId: ev.channel_id || '', via, kind: 'event',
      guildName: guildName(ev.guild_id), channelName: 'Server event',
      author: ev.creator?.global_name || ev.creator?.username || '',
      text, timestamp: ev.scheduled_start_time || new Date(snowTime(ev.id)).toISOString(),
    }]);
  }

  // ---- 2. deep scan ---------------------------------------------------------------
  const VIEW_CHANNEL = 1n << 10n;
  const READ_HISTORY = 1n << 16n;
  const TEXT_TYPES = new Set([0, 5, 2, 13]); // text, announcement, voice chat, stage chat
  const FORUM_TYPES = new Set([15, 16]);     // forum, media
  const ADMINISTRATOR = 1n << 3n;
  const PRIORITY_NAME = /announce|news|update|notice|info|event|post|job|hire|hiring|recruit|gig|work|career|freelanc|offer|opportun|market|bounty|task|project|request|help|collab|commission|showcase|promo|feed/i;

  // Permission check from raw API data (used when the client's PermissionStore is unavailable).
  function restCanRead(c, guildId, base, roles, userId) {
    if (roles === null) return true; // unknown roles: try it; a 403 will block the channel
    let p = base;
    const ow = c.permission_overwrites || [];
    const apply = (o) => { p &= ~BigInt(o.deny || 0); p |= BigInt(o.allow || 0); };
    const everyone = ow.find((o) => o.id === guildId);
    if (everyone) apply(everyone);
    let allow = 0n, deny = 0n;
    for (const o of ow) if ((o.type === 0 || o.type === 'role') && o.id !== guildId && roles.includes(o.id)) { allow |= BigInt(o.allow || 0); deny |= BigInt(o.deny || 0); }
    p &= ~deny; p |= allow;
    const mine = ow.find((o) => (o.type === 1 || o.type === 'member') && o.id === userId);
    if (mine) apply(mine);
    return (p & VIEW_CHANNEL) === VIEW_CHANNEL && (p & READ_HISTORY) === READ_HISTORY;
  }
  const THREAD_TYPES = new Set([10, 11, 12]);
  const MIN_RECHECK = 15e3;
  const MAX_THREADS = 1500;

  const scanner = {
    enabled: false,
    baseInterval: 1000,
    interval: 1000,
    lookbackMs: 24 * 3600e3,
    abort: null,
    cursors: new Map(),     // channelId -> newest seen message id
    activity: new Map(),    // channelId -> last activity ms
    blocked: new Set(),     // channelIds that returned 403/404
    noThreadSearch: new Set(),
    threads: new Map(),     // threadId -> target
    startedAt: 0,
    cycle: 0,
    stats: { state: 'off', channels: 0, threads: 0, requests: 0, errors: 0, lastError: '', cycleMs: 0, lastCycleAt: 0, messages: 0,
             skipped: 0, yieldMs: 0, latency: 0, net: 'ok' },
    resume: new Map(),      // channelId -> newest message id seen before this page load (saved between reloads)
    latency: 0, netFails: 0, timeoutMs: 20000,

    noteActivity(channelId, msgId) {
      const t = snowTime(msgId);
      if (t > (this.activity.get(channelId) || 0)) this.activity.set(channelId, t);
    },

    canRead(c) {
      if (this.blocked.has(c.id)) return false;
      const P = M.PermissionStore;
      if (!P?.can) return true;
      try { return P.can(VIEW_CHANNEL, c) && P.can(READ_HISTORY, c); } catch (_) { return true; }
    },

    addThread(th, guildId, parent) {
      if (!th?.id || this.blocked.has(th.id)) return;
      const meta = th.thread_metadata || th.threadMetadata || {};
      if (meta.archived) { this.threads.delete(th.id); return; }
      const lm = th.last_message_id || th.lastMessageId;
      this.noteActivity(th.id, lm || th.id);
      if (parent?.id) this.noteActivity(parent.id, lm || th.id);
      const existing = this.threads.get(th.id);
      const target = {
        id: th.id, guildId, thread: true,
        name: `${parent?.name ? `${parent.name} › ` : ''}${th.name || ''}`,
        threadName: th.name || '',
        tags: tagNames(th, parent),
        isPost: !!parent && FORUM_TYPES.has(parent.type),
        parent,
      };
      if (lm) target.lastMsg = lm;
      this.threads.set(th.id, existing ? Object.assign(existing, target) : target);
    },

    // Threads the client already knows about (joined / recently loaded) - no requests needed.
    collectStoreThreads(guildId, parents) {
      const C = M.ChannelStore;
      const seen = (obj, depth = 0) => {
        if (!obj || typeof obj !== 'object' || depth > 3) return;
        if (obj.id && THREAD_TYPES.has(obj.type)) {
          const parent = C?.getChannel?.(obj.parent_id || obj.parentId);
          if (!parent || this.canRead(parent)) this.addThread(obj, guildId, parent);
          return;
        }
        for (const v of Object.values(obj)) {
          if (typeof v === 'string' && /^\d{15,21}$/.test(v)) continue;
          seen(v, depth + 1);
        }
      };
      try { seen(M.ActiveThreadsStore?.getThreadsForGuild?.(guildId)); } catch (_) {}
      try {
        if (C?.getAllThreadsForParent) for (const p of parents) seen(C.getAllThreadsForParent(p.id));
        else if (C?.getAllThreadsForGuild) seen(C.getAllThreadsForGuild(guildId));
      } catch (_) {}
    },

    restByGuild: new Map(),   // guildId -> targets (API listing)
    restGuildAt: new Map(),   // guildId -> when listed
    meGuilds: null, meGuildsAt: 0,
    get restTargets() { return [...this.restByGuild.values()].flat(); },

    // Server/channel list straight from the API. `onlyIds`: just these servers (others come from the live connection).
    async refreshRest(signal, onlyIds) {
      if (onlyIds && !onlyIds.length) return;
      if (!this.meGuilds || Date.now() - this.meGuildsAt > 30 * 60e3) {
        const g = await this.request('/users/@me/guilds', null, signal);
        if (!g || g.status !== 200 || !Array.isArray(g.body)) {
          diag.rest = this.stats.lastError = `Could not list servers (HTTP ${g?.status ?? 'none'})`;
          return;
        }
        this.meGuilds = g.body; this.meGuildsAt = Date.now();
        for (const guild of g.body) restGuildNames.set(guild.id, guild.name);
      }
      let userId = gw.me;
      if (!userId) try { userId = atob(this.token().split('.')[0].replace(/-/g, '+').replace(/_/g, '/')); } catch (_) {}
      const wanted = this.meGuilds.filter((g) => (!onlyIds || onlyIds.includes(g.id)) &&
        Date.now() - (this.restGuildAt.get(g.id) || 0) > 30 * 60e3);
      let done = 0;
      for (const guild of wanted) {
        if (signal.aborted) return;
        this.stats.lastError = `Listing channels: server ${++done} of ${wanted.length}…`;
        if (!this.restByGuild.size) this.report('waiting');
        await sleep(this.gap());
        const cr = await this.request(`/guilds/${guild.id}/channels`, null, signal);
        if (!cr || cr.status !== 200 || !Array.isArray(cr.body)) continue;
        const base = BigInt(guild.permissions || 0);
        const admin = !!guild.owner || (base & ADMINISTRATOR) === ADMINISTRATOR;
        let roles = gw.guilds.get(guild.id)?.memberKnown ? gw.guilds.get(guild.id).myRoles : null;
        if (!admin && roles === null && cr.body.some((c) => c.permission_overwrites?.length)) {
          await sleep(this.gap());
          const mr = await this.request(`/users/@me/guilds/${guild.id}/member`, null, signal);
          if (mr?.status === 200 && Array.isArray(mr.body?.roles)) roles = mr.body.roles;
        }
        const out = [];
        for (const c of cr.body) {
          c.guild_id = guild.id;
          const prev = restChannels.get(c.id);
          restChannels.set(c.id, prev ? Object.assign(prev, c) : c);
          if (!(TEXT_TYPES.has(c.type) || FORUM_TYPES.has(c.type)) || this.blocked.has(c.id)) continue;
          if (!admin && !restCanRead(c, guild.id, base, roles, userId)) continue;
          if (c.last_message_id) this.noteActivity(c.id, c.last_message_id);
          out.push({ id: c.id, guildId: guild.id, name: c.name || '', forum: FORUM_TYPES.has(c.type), channel: c });
        }
        this.restByGuild.set(guild.id, out);
        this.restGuildAt.set(guild.id, Date.now());
      }
      this.stats.lastError = '';
      this.chanDirty = true;
      diag.rest = `API listing: ${this.restByGuild.size} servers, ${this.restTargets.length} readable channels`;
    },

    // Servers whose channel list the live connection didn't provide in full.
    incompleteGuilds() {
      return [...gw.guilds.values()].filter((G) => !(G.full && G.roles.size)).map((G) => G.id);
    },

    usingStores() { return !!(M.GuildStore && M.ChannelStore); },
    usingGateway() { return !this.usingStores() && gw.guilds.size > 0; },

    // Server/channel list from the gateway READY data, with permissions worked out from roles.
    gwTargets() {
      const out = [];
      for (const G of gw.guilds.values()) {
        if (!(G.full && G.roles.size) && this.restByGuild.has(G.id)) continue; // listed via the API instead
        const owner = G.ownerId && G.ownerId === gw.me;
        let base = G.roles.get(G.id) || 0n;
        for (const r of G.myRoles) base |= G.roles.get(r) || 0n;
        const admin = owner || (base & ADMINISTRATOR) === ADMINISTRATOR;
        for (const id of G.channels) {
          const c = restChannels.get(id);
          if (!c || !(TEXT_TYPES.has(c.type) || FORUM_TYPES.has(c.type)) || this.blocked.has(c.id)) continue;
          if (!admin && !restCanRead(c, G.id, base, G.memberKnown && G.roles.size ? G.myRoles : null, gw.me)) continue;
          if (c.last_message_id) this.noteActivity(c.id, c.last_message_id);
          out.push({ id: c.id, guildId: G.id, name: c.name || '', forum: FORUM_TYPES.has(c.type), channel: c });
        }
      }
      return out;
    },

    guildIds() {
      try { if (M.GuildStore) return (M.GuildStore.getGuildsArray?.() || Object.values(M.GuildStore.getGuilds?.() || {})).map((g) => g.id); } catch (_) {}
      if (gw.guilds.size) return [...gw.guilds.keys()];
      return [...restGuildNames.keys()];
    },

    // Every 30 minutes: fetch each server's scheduled events (catches ones the gateway didn't send).
    eventsAt: 0,
    async scanEvents(signal) {
      if (Date.now() - this.eventsAt < 30 * 60e3) return;
      this.eventsAt = Date.now();
      for (const id of this.guildIds()) {
        if (signal.aborted) return;
        const r = await this.request(`/guilds/${id}/scheduled-events`, { with_user_count: 'false' }, signal);
        if (r?.status === 200 && Array.isArray(r.body)) for (const ev of r.body) onScheduledEvent({ ...ev, guild_id: ev.guild_id || id }, 'scan');
        await sleep(this.gap());
      }
    },

    listChannels() {
      const G = M.GuildStore, C = M.ChannelStore;
      if (!G || !C) {
        const out = gw.guilds.size ? this.gwTargets() : [];
        const have = new Set(out.map((t) => t.id));
        for (const t of this.restTargets) if (!have.has(t.id) && !this.blocked.has(t.id)) out.push(t);
        return out;
      }
      let guilds = [];
      try { guilds = G.getGuildsArray?.() || Object.values(G.getGuilds?.() || {}); } catch (_) {}
      const out = [];
      for (const g of guilds) {
        let chans = [];
        try {
          const mut = C.getMutableGuildChannelsForGuild?.(g.id);
          if (mut) chans = Object.values(mut);
          else chans = (M.GuildChannelStore?.getChannels?.(g.id)?.SELECTABLE || []).map((x) => x.channel);
        } catch (_) {}
        const parents = [];
        for (const c of chans) {
          if (!c || !(TEXT_TYPES.has(c.type) || FORUM_TYPES.has(c.type)) || !this.canRead(c)) continue;
          const lm = c.lastMessageId || c.last_message_id;
          if (lm) this.noteActivity(c.id, lm);
          parents.push(c);
          out.push({ id: c.id, guildId: g.id, name: c.name || '', forum: FORUM_TYPES.has(c.type), channel: c });
        }
        this.collectStoreThreads(g.id, parents);
      }
      return out;
    },

    // The channel list (with permission checks) is rebuilt only when servers/channels/roles change, or every 2 min.
    chanCache: null, chanAt: 0, chanDirty: true,
    listTargets() {
      if (!this.chanCache || this.chanDirty || Date.now() - this.chanAt > 120e3) {
        this.chanDirty = false;
        this.chanCache = this.listChannels();
        this.chanAt = Date.now();
      }
      const out = this.chanCache.filter((t) => !this.blocked.has(t.id));
      for (const t of this.threads.values()) if (!this.blocked.has(t.id)) out.push(t);
      return out;
    },

    // Announcements, forum/media posts, events-, job- and help-type channels are checked on EVERY pass, however
    // quiet they are. Other channels: active in the last week every pass, then progressively less often.
    isPriority(t) {
      const c = t.channel;
      if (t.isPost || t.forum) return true;
      if (c && (c.type === 5 || c.type === 13)) return true; // announcement, stage
      if (c?.parent_id && restChannels.get(c.parent_id)?.type === 5) return true;
      return PRIORITY_NAME.test(t.name || '');
    },

    // How often to read a channel / post, from how recently it was active. Busy ones about every 45s.
    // When there is more to do than time allows, everything stretches in proportion, so busy channels stay first.
    period(t) {
      if (this.cursors.has(t.id) && this.hasNew(t)) return 0; // the server says there is a newer message: read now
      const age = Date.now() - (this.activity.get(t.id) || 0);
      let p = age < 3600e3 ? 45e3 : age < 6 * 3600e3 ? 90e3 : age < 864e5 ? 180e3 : age < 7 * 864e5 ? 600e3 : age < 60 * 864e5 ? 1800e3 : 3600e3;
      if (t.thread) {
        return t.isPost ? Math.max(p, 600e3) : p; // forum posts: the forum listing (every minute) reports replies
      }
      if (this.isPriority(t)) p = Math.min(p, 120e3); // announcements, job/hiring/help-type channels: every 2 min
      return p;
    },
    // Forum/media listings (new posts and replies) and thread lists of text channels.
    listPeriod(t) {
      const age = Date.now() - (this.activity.get(t.id) || 0);
      if (t.forum) {
        const lm = this.latestMsg.get(t.id);
        if (lm && lm !== this.forumSeen.get(t.id)) return 0; // the channel list shows a new post
        return age < 864e5 ? 60e3 : age < 7 * 864e5 ? 180e3 : 600e3;
      }
      if (t.channel?.type === 5) return 1200e3;
      return age < 864e5 ? 900e3 : age < 7 * 864e5 ? 1800e3 : age < 60 * 864e5 ? 4 * 3600e3 : 12 * 3600e3;
    },

    // One request per server returns every channel with its newest message id. That shows which channels,
    // however quiet, have something new, so only those need reading. Every 3 minutes per server.
    latestMsg: new Map(),   // channelId -> newest message id according to the server
    forumSeen: new Map(),   // forumId -> latestMsg value at the last listing
    hasNew(t) {
      const lm = this.latestMsg.get(t.id) || t.lastMsg;
      const cur = this.cursors.get(t.id);
      return !!(lm && cur !== undefined && cmpId(lm, cur) > 0);
    },
    async refreshGuildChannels(guildId, signal) {
      const r = await this.request(`/guilds/${guildId}/channels`, null, signal);
      if (!r || r.status !== 200 || !Array.isArray(r.body)) return;
      let added = false;
      for (const c of r.body) {
        if (!c?.id) continue;
        c.guild_id = guildId;
        if (c.last_message_id) { this.latestMsg.set(c.id, c.last_message_id); this.noteActivity(c.id, c.last_message_id); }
        if (!M.ChannelStore && !restChannels.has(c.id) && gw.guilds.has(guildId)) { gwAddChannel(c, guildId); added = true; }
      }
      if (added) this.chanDirty = true;
    },

    lastRun: new Map(),   // job key -> when it last ran
    lastGap: new Map(),   // job key -> time between its last two runs
    runCount: new Map(),
    // The most overdue check (relative to its own period) goes next. When everything is on schedule, the spare
    // capacity sweeps all channels evenly, longest-unchecked first (like a full pass). No channel is re-read
    // within MIN_RECHECK.
    pick(all) {
      const now = Date.now();
      let best = null, bestScore = 1, spare = null, spareAge = MIN_RECHECK;
      const consider = (key, period, t, list, fresh, guild, firstScore) => {
        let lr = this.lastRun.get(key);
        if (lr === undefined && !fresh) { lr = now - Math.random() * period; this.lastRun.set(key, lr); } // spread out
        if (lr !== undefined && now - lr < MIN_RECHECK) return;
        const act = this.activity.get(t.id) || 0;
        const score = lr === undefined ? (firstScore || (list ? 2e6 : 1e6)) + act / 1e12 : period <= 0 ? 1e5 : (now - lr) / period;
        if (score >= bestScore) { bestScore = score; best = { key, t, list, guild }; }
        else if (!list && now - lr >= spareAge) { spareAge = now - lr; spare = { key, t, list }; }
      };
      for (const gid of this.guildIds()) consider(`g:${gid}`, 180e3, { id: `g:${gid}` }, true, true, gid);
      for (const t of all) {
        if (t.forum) { consider(`l:${t.id}`, this.listPeriod(t), t, true, true); continue; }
        // thread lists of text channels: right away for channels active in the last day, others spread out
        if (!t.thread && !this.noThreadSearch.has(t.id)) {
          consider(`l:${t.id}`, this.listPeriod(t), t, true, now - (this.activity.get(t.id) || 0) < 864e5, null, 5e5);
        }
        consider(`m:${t.id}`, this.period(t), t, false, true);
      }
      return best || spare;
    },

    token() { try { return M.auth?.getToken?.() || observedAuth; } catch (_) { return observedAuth; } },

    noteLatency(ms) {
      this.latency = this.latency ? this.latency * 0.8 + ms * 0.2 : ms;
      this.stats.latency = Math.round(this.latency);
    },

    // Pause between requests: the chosen speed, slower only on a clearly slow connection or while you use Discord.
    gap() {
      const now = Date.now();
      let g = Math.max(this.interval, this.latency > 1500 ? Math.min(this.latency, 8000) : 0);
      const visible = typeof document !== 'undefined' && document.visibilityState === 'visible';
      if ((visible && now - busy.lastInput < 30e3) || now - busy.remoteInput < 30e3) g = Math.max(g, 1500);
      return g;
    },

    // While Discord is loading a page (chat history, member list...) in any Discord tab, wait for it (max 4s).
    async waitForQuiet(signal) {
      const t0 = Date.now();
      for (;;) {
        if (signal.aborted) return;
        const now = Date.now();
        if (busy.inflight && now - busy.changedAt > 15e3) busy.inflight = 0; // a request that never reported back
        const loading = busy.inflight > 0 || now - busy.lastEnd < 300 || now - busy.remoteReq < 600;
        if (!loading || now - t0 > 4000) { this.stats.yieldMs += now - t0; return; }
        await sleep(150);
      }
    },

    async waitOnline(signal) {
      if (typeof navigator === 'undefined' || navigator.onLine !== false) return;
      const prevState = this.stats.state;
      this.stats.net = 'offline';
      this.stats.lastError = 'No internet connection: paused, resumes automatically';
      this.report('waiting');
      while (!signal.aborted && navigator.onLine === false) await sleep(3000);
      this.stats.net = 'ok'; this.stats.lastError = '';
      this.report(prevState === 'waiting' ? 'waiting' : 'scanning');
    },

    async api(path, query) {
      const qs = new URLSearchParams(query || {}).toString();
      const token = this.token();
      const t0 = Date.now();
      if (token) {
        // Our own request (not through Discord's request queue), with a timeout so a bad connection can't hang it.
        const ctl = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = setTimeout(() => { try { ctl?.abort(); } catch (_) {} }, this.timeoutMs);
        try {
          const f = nativeFetch || fetch;
          const res = await f.call(window, `/api/v9${path}${qs ? `?${qs}` : ''}`, { headers: { Authorization: token }, signal: ctl?.signal });
          let body = null; try { body = await res.json(); } catch (_) {}
          this.noteLatency(Date.now() - t0);
          return { status: res.status, body };
        } catch (_) {
          return { status: 0, body: null, net: true };
        } finally { clearTimeout(timer); }
      }
      if (M.rest) {
        let timer;
        try {
          const r = await Promise.race([
            M.rest.get({ url: path, query, retries: 0, oldFormErrors: true }),
            new Promise((_, rej) => { timer = setTimeout(() => rej({ status: 0, timeout: true }), this.timeoutMs); }),
          ]);
          this.noteLatency(Date.now() - t0);
          return { status: r?.status || 200, body: r?.body };
        } catch (e) {
          return { status: e?.status || 0, body: e?.body, net: !e?.status };
        } finally { clearTimeout(timer); }
      }
      return { status: 0, body: null };
    },

    async request(path, query, signal) {
      for (let attempt = 0; attempt < 4; attempt++) {
        if (signal.aborted) return null;
        await this.waitOnline(signal);
        await this.waitForQuiet(signal);
        if (signal.aborted) return null;
        this.stats.requests++;
        const r = await this.api(path, query);
        if (r.net || (r.status >= 500 && r.status < 600)) {
          // Bad connection or Discord hiccup: wait longer each time (2s, 4s, 8s ... up to 2 min), nothing is lost.
          this.netFails++;
          const wait = Math.min(2000 * 2 ** Math.min(this.netFails - 1, 6), 120e3);
          this.stats.net = 'trouble';
          this.stats.lastError = r.net ? `Connection problem, retrying in ${Math.round(wait / 1000)}s`
            : `Discord server error ${r.status}, retrying in ${Math.round(wait / 1000)}s`;
          this.report(this.stats.state);
          await sleep(wait);
          continue;
        }
        if (this.netFails) {
          this.netFails = 0; this.stats.net = 'ok';
          if (/^(Connection problem|Discord server error)/.test(this.stats.lastError)) this.stats.lastError = '';
        }
        if (r.status === 429) {
          const wait = Math.ceil((r.body?.retry_after || 5) * 1000) + 500;
          this.interval = Math.min(this.interval * 1.5, 10000);
          this.stats.lastError = `Rate limited, waiting ${Math.round(wait / 1000)}s`;
          await sleep(wait);
          continue;
        }
        return r;
      }
      return null;
    },

    // Remember how far each channel was read, so a reload continues where it left off instead of starting over.
    loadSaved() {
      try {
        const s = JSON.parse(LS?.getItem('dkw-scan-v1') || 'null');
        if (!s || !Array.isArray(s.c) || Date.now() - (s.at || 0) > 7 * 864e5) return;
        for (const [id, cur] of s.c) if (typeof id === 'string' && typeof cur === 'string' && cur !== '0') this.resume.set(id, cur);
      } catch (_) {}
    },
    savedAt: 0,
    saveState(force) {
      if (!LS || (!force && Date.now() - this.savedAt < 60e3)) return;
      this.savedAt = Date.now();
      try {
        const m = new Map(this.resume);
        for (const [id, cur] of this.cursors) if (cur !== '0') m.set(id, cur);
        LS.setItem('dkw-scan-v1', JSON.stringify({ at: Date.now(), c: [...m].slice(-8000) }));
      } catch (_) {}
    },

    async scanChannel(t, signal) {
      const first = !this.cursors.has(t.id);
      const floor = first ? this.resume.get(t.id) || null : null; // read up to here before this page load
      const cutoff = Math.min(this.startedAt - this.lookbackMs, Date.now() - this.lookbackMs);
      let msgs = [];
      // Known newest message is older than the look-back window / already read: no request needed.
      const lm = this.latestMsg.get(t.id) || t.channel?.last_message_id || t.channel?.lastMessageId || t.lastMsg;
      if (first && lm && (floor ? cmpId(lm, floor) <= 0 : snowTime(lm) < cutoff)) {
        this.cursors.set(t.id, floor && cmpId(floor, lm) > 0 ? floor : lm);
        this.resume.delete(t.id);
        t.checkedLast = t.lastMsg;
        this.stats.skipped++;
        return false;
      }

      if (first) {
        // Walk back up to 3 pages, as far as the look-back window reaches.
        let before;
        for (let page = 0; page < 3; page++) {
          const r = await this.request(`/channels/${t.id}/messages`, before ? { limit: 100, before } : { limit: 100 }, signal);
          if (!this.ok(r, t)) return true;
          const got = r.body;
          msgs.push(...got);
          if (got.length < 100) break;
          const oldest = got.reduce((a, m) => (cmpId(m.id, a) < 0 ? m.id : a), got[0].id);
          if (snowTime(oldest) < cutoff || (floor && cmpId(oldest, floor) <= 0)) break;
          before = oldest;
          await sleep(this.gap());
        }
      } else {
        const r = await this.request(`/channels/${t.id}/messages`, { limit: 100, after: this.cursors.get(t.id) }, signal);
        if (!this.ok(r, t)) return true;
        msgs = r.body;
      }

      msgs.sort((a, b) => cmpId(a.id, b.id));
      if (msgs.length) {
        const newest = msgs[msgs.length - 1].id;
        if (!this.cursors.has(t.id) || cmpId(newest, this.cursors.get(t.id)) > 0) this.cursors.set(t.id, newest);
        this.noteActivity(t.id, newest);
      } else if (first) {
        this.cursors.set(t.id, floor || '0');
      } else if (this.hasNew(t)) {
        this.cursors.set(t.id, this.latestMsg.get(t.id) || t.lastMsg); // newest message was deleted: nothing to read
      }
      this.resume.delete(t.id);
      if (msgs.length && t.lastMsg && cmpId(msgs[msgs.length - 1].id, t.lastMsg) > 0) t.lastMsg = msgs[msgs.length - 1].id;
      t.checkedLast = t.lastMsg;

      const batch = [];
      // A forum post / thread itself (title + tags + opening message), once, if created within the window.
      if (first && !floor && t.thread && snowTime(t.id) >= cutoff) {
        const starter = msgs.find((m) => m.id === t.id) || t.starter;
        const p = threadPayload({ id: t.id, name: t.threadName, tags: t.tags, guildId: t.guildId, parentName: t.parent?.name, starter, via: 'scan' });
        if (p) batch.push(p);
      }
      for (const m of msgs) {
        // The look-back window only limits the first read of a channel; anything new after that is always checked.
        if ((first && snowTime(m.id) < cutoff) || (floor && cmpId(m.id, floor) <= 0)) continue;
        if (t.thread && m.id === t.id && first) continue; // already included in the post above
        if (m.thread?.id) this.addThread({ ...m.thread, guild_id: t.guildId }, t.guildId, t.channel); // thread started from this message
        if (m.type === 18 || m.type === 21) {             // "thread created" notice: list this channel's threads next
          if (m.type === 18 && !t.thread) this.lastRun.set(`l:${t.id}`, 0);
          continue;
        }
        const p = toPayload(m, t.guildId, t.id, 'scan', t.name);
        if (p) batch.push(p);
      }
      this.stats.messages += batch.length;
      if (batch.length) post('messages', batch);
      return true;
    },

    ok(r, t) {
      if (!r) return false;
      if (r.status === 403 || r.status === 404) { this.blocked.add(t.id); this.threads.delete(t.id); return false; }
      if (r.status < 200 || r.status >= 300 || !Array.isArray(r.body)) {
        this.stats.errors++; this.stats.lastError = `HTTP ${r.status} on #${t.name}`; return false;
      }
      return true;
    },

    async searchThreads(t, signal, big) {
      const r = await this.request(`/channels/${t.id}/threads/search`,
        { archived: 'false', sort_by: 'last_message_time', sort_order: 'desc', limit: big ? 25 : 10, offset: 0 }, signal);
      if (!r) return;
      if (r.status === 403 || r.status === 404) { if (t.forum) this.blocked.add(t.id); else this.noThreadSearch.add(t.id); return; }
      if (r.status === 400 || r.status === 405) { this.noThreadSearch.add(t.id); return; }
      if (r.status < 200 || r.status >= 300) { this.stats.errors++; this.stats.lastError = `HTTP ${r.status} listing threads in #${t.name}`; return; }
      if (t.forum) this.forumSeen.set(t.id, this.latestMsg.get(t.id));
      for (const th of r.body?.threads || []) this.addThread(th, t.guildId, t.channel);
      // first_messages: opening posts, included by Discord for forum listings
      for (const fm of r.body?.first_messages || []) {
        const th = this.threads.get(fm.channel_id || fm.id);
        if (th && !this.cursors.has(th.id)) th.starter = fm;
      }
      this.prune();
    },

    prune() {
      if (this.threads.size <= MAX_THREADS) return;
      const sorted = [...this.threads.keys()].sort((a, b) => (this.activity.get(a) || 0) - (this.activity.get(b) || 0));
      for (const id of sorted.slice(0, this.threads.size - MAX_THREADS)) this.threads.delete(id);
    },

    report(state) {
      if (state !== this.stats.state || Date.now() - (this.lastStatusAt || 0) > 60e3) {
        this.lastStatusAt = Date.now();
        setTimeout(() => status(), 0);
      }
      this.stats.state = state;
      this.stats.threads = this.threads.size;
      post('scan', { ...this.stats, interval: this.interval });
    },

    ready() {
      if (!M.GuildStore || !M.ChannelStore || (!M.rest && !M.auth)) findModules();
      const canCall = !!(M.rest || this.token());
      return canCall && (this.usingStores() || gw.guilds.size > 0 || !!this.token());
    },

    async loop(signal) {
      this.startedAt = Date.now();
      if (!this.loaded) { this.loaded = true; this.loadSaved(); }
      let houseAt = 0, n = 0;
      while (!signal.aborted) {
        if (!this.ready()) {
          this.stats.lastError = 'Waiting for Discord to finish loading (open the Discord tab once if this persists)…';
          this.report('waiting');
          await sleep(5000);
          continue;
        }
        // Housekeeping once a minute: server/channel lists, server events, statistics.
        if (Date.now() - houseAt > 60e3) {
          houseAt = Date.now();
          if (!this.usingStores()) {
            try { await this.refreshRest(signal, gw.guilds.size ? this.incompleteGuilds() : null); } catch (e) { noteErr('server list', e); this.stats.lastError = `Server list failed: ${e?.message || e}`; }
            if (!this.restTargets.length && !gw.guilds.size) { houseAt = 0; this.report('waiting'); await sleep(30000); continue; }
          }
          try { await this.scanEvents(signal); } catch (e) { noteErr('events', e); }
          this.updateStats(this.listTargets());
          this.saveState();
        }
        const all = this.listTargets();
        const job = this.pick(all);
        if (!job) { // everything is up to date
          this.interval = Math.max(this.baseInterval, this.interval * 0.9);
          this.report('idle');
          await sleep(1000);
          continue;
        }
        const now = Date.now(), prev = this.lastRun.get(job.key);
        if (prev !== undefined) this.lastGap.set(job.key, now - prev);
        this.lastRun.set(job.key, now);
        const runs = (this.runCount.get(job.key) || 0) + 1;
        this.runCount.set(job.key, runs);
        let requested = true;
        try {
          if (job.guild) await this.refreshGuildChannels(job.guild, signal);
          else if (job.list) await this.searchThreads(job.t, signal, runs % 4 === 1);
          else requested = await this.scanChannel(job.t, signal);
        } catch (e) { this.stats.errors++; this.stats.lastError = String(e?.message || e); }
        if (signal.aborted) break;
        if (++n % 10 === 0) this.report('scanning');
        if (requested) {
          this.interval = Math.max(this.baseInterval, this.interval * 0.995); // recover slowly after rate limits
          await sleep(this.gap());
        }
      }
      this.saveState(true);
      if (!this.enabled) this.report('off');
    },

    updateStats(all) {
      const now = Date.now();
      this.stats.channels = all.filter((t) => !t.thread).length;
      const cov = { text: 0, announcement: 0, forum: 0, media: 0, voice: 0, stage: 0, posts: 0, threads: 0 };
      for (const t of all) {
        if (t.thread) { cov[t.isPost ? 'posts' : 'threads']++; continue; }
        const ty = t.channel?.type;
        cov[ty === 5 ? 'announcement' : ty === 15 ? 'forum' : ty === 16 ? 'media' : ty === 2 ? 'voice' : ty === 13 ? 'stage' : 'text']++;
      }
      this.stats.coverage = cov;
      this.stats.servers = this.guildIds().length;
      this.stats.priority = all.filter((t) => this.isPriority(t)).length;
      // How fresh the checks really are.
      let pending = 0, oldest = 0, hotSum = 0, hotN = 0;
      for (const t of all) {
        if (t.forum) continue;
        const lr = this.lastRun.get(`m:${t.id}`);
        if (lr === undefined) { pending++; continue; }
        oldest = Math.max(oldest, now - lr);
        const g = this.lastGap.get(`m:${t.id}`);
        if (g && now - (this.activity.get(t.id) || 0) < 3600e3) { hotSum += g; hotN++; }
      }
      this.stats.pending = pending;
      this.stats.oldestMs = oldest;
      this.stats.hotEveryMs = hotN ? Math.round(hotSum / hotN) : 0;
      if (!pending) { this.stats.cycleMs = oldest; this.stats.lastCycleAt = this.stats.lastCycleAt || now; }
    },

    configure({ deepScan, interval, lookbackMin }) {
      this.baseInterval = Math.max(500, Number(interval) || 1000);
      this.interval = this.baseInterval;
      if (lookbackMin) this.lookbackMs = Math.max(5, Number(lookbackMin)) * 60e3;
      if (deepScan && !this.enabled) {
        this.enabled = true;
        this.abort = new AbortController();
        const signal = this.abort.signal;
        this.report('queued');
        const run = async () => {
          // Never let one unexpected error stop monitoring: restart the loop after a pause.
          while (!signal.aborted) {
            try { await this.loop(signal); } catch (e) { noteErr('scan loop', e); this.stats.lastError = String(e?.message || e); this.report('waiting'); await sleep(15000); }
          }
        };
        // Only one Discord tab scans at a time; others wait their turn.
        if (navigator.locks?.request) {
          navigator.locks.request('dkw-deep-scan', { signal }, run).catch(() => {});
        } else run();
      } else if (!deepScan && this.enabled) {
        this.enabled = false;
        this.abort?.abort();
        this.report('off');
      }
    },
  };

  // ---- DOM fallback (only sees what is on screen) ---------------------------
  let stopDom = () => {};
  function startDomFallback() {
    mode = 'dom';
    status();
    const seen = new Set();
    const scan = (root) => {
      const items = root.matches?.('li[id^="chat-messages-"]') ? [root]
        : root.querySelectorAll?.('li[id^="chat-messages-"]') || [];
      const batch = [];
      for (const li of items) {
        const mm = li.id.match(/^chat-messages-(\d+)-(\d+)$/);
        if (!mm || seen.has(mm[2])) continue;
        seen.add(mm[2]);
        const guildId = location.pathname.split('/')[2];
        if (!guildId || guildId === '@me') continue;
        const text = li.querySelector('[id^="message-content-"]')?.innerText || '';
        const embeds = [...li.querySelectorAll('article')].map((a) => a.innerText).join('\n');
        batch.push({
          id: mm[2], guildId, channelId: mm[1], via: 'screen',
          guildName: document.querySelector('nav header h1, nav header h2')?.innerText || '',
          channelName: '',
          author: li.querySelector('[id^="message-username-"]')?.innerText || '',
          text: `${text}\n${embeds}`.trim(),
          timestamp: li.querySelector('time')?.getAttribute('datetime') || new Date().toISOString(),
        });
      }
      if (batch.length) post('messages', batch);
    };
    scan(document);
    let queue = [], pending = null;
    const obs = new MutationObserver((muts) => {
      for (const mu of muts) for (const n of mu.addedNodes) if (n.nodeType === 1) queue.push(n);
      if (queue.length > 2000) queue = queue.slice(-2000);
      if (!pending) pending = setTimeout(() => { pending = null; const q = queue; queue = []; for (const n of q) scan(n); }, 500);
    });
    obs.observe(document.body, { childList: true, subtree: true });
    stopDom = () => { try { obs.disconnect(); } catch (_) {} queue = []; stopDom = () => {}; };
  }

  // ---- messages from the extension ------------------------------------------
  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data?.source !== 'dkw-bridge') return;
    const d = e.data;
    if (d.type === 'navigate' && typeof d.path === 'string' && /^\/(channels|events)\//.test(d.path)) {
      history.pushState(null, '', d.path);
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    } else if (d.type === 'config' && d.config) {
      scanner.configure(d.config);
    } else if (d.type === 'wake') {
      waiters.get(d.id)?.();
    } else if (d.type === 'ping') {
      status();
    }
  });

  const found = () => ({ dispatcher: !!M.dispatcher, guilds: !!M.GuildStore, channels: !!M.ChannelStore, permissions: !!M.PermissionStore, api: !!(M.rest || M.auth), login: !!(M.auth || observedAuth) });
  const status = () => post('status', { mode, found: found(), diag: { ...diag, errors: [...diag.errors] },
    apiMode: !scanner.usingStores() && !scanner.usingGateway(), gatewayMode: scanner.usingGateway() });
  window.__dkwHello = () => { post('hello', {}); status(); scanner.report(scanner.stats.state); };

  // ---- startup --------------------------------------------------------------
  post('hello', {});
  let tries = 0;
  const bootAt = Date.now();
  const tick = () => {
    tries++;
    try { findModules(); } catch (e) { noteErr('modules', e); }
    if (M.dispatcher && !M.dispatcherSubscribed) {
      M.dispatcher.subscribe('MESSAGE_CREATE', onMessage);
      M.dispatcher.subscribe('MESSAGE_UPDATE', onMessage);
      M.dispatcher.subscribe('THREAD_CREATE', onThreadCreate);
      M.dispatcherSubscribed = true;
      stopDom();
      mode = 'live';
      status();
    }
    if (M.dispatcherSubscribed && M.GuildStore && M.ChannelStore) return;
    if (tries === 40 && !M.dispatcherSubscribed && mode !== 'gateway') startDomFallback();
    if (tries % 20 === 0) status(); // keeps diagnostics fresh
    const age = Date.now() - bootAt;
    if (age < 20 * 60e3) setTimeout(tick, age < 120e3 ? 1500 : 15000);
  };
  setTimeout(tick, 1500);
  try {
    window.addEventListener('pagehide', () => scanner.saveState(true));
    document.addEventListener?.('visibilitychange', () => { if (document.visibilityState === 'hidden') scanner.saveState(true); });
  } catch (_) {}
})();
