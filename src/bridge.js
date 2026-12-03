// Isolated-world content script: relays between the page hook and the extension.
(() => {
  if (window.__dkwBridge) window.__dkwBridge.dispose();

  const alive = () => { try { return !!chrome.runtime?.id; } catch (_) { return false; } };
  const send = (msg) => {
    if (!alive()) return dispose();
    try { chrome.runtime.sendMessage(msg).catch(() => {}); } catch (_) { dispose(); }
  };
  const toPage = (msg) => window.postMessage({ source: 'dkw-bridge', ...msg }, location.origin);

  async function pushConfig() {
    if (!alive()) return;
    const { settings } = await chrome.storage.local.get('settings');
    const s = settings || {};
    toPage({ type: 'config', config: { deepScan: s.monitoring !== false && !!s.deepScan, interval: s.scanInterval || 1000, lookbackMin: s.lookbackMin || 1440 } });
  }

  // Un-throttled timer: the service worker answers each wait with a wake-up message.
  let port = null;
  function timerPort() {
    if (port) return port;
    if (!alive()) return null;
    try {
      port = chrome.runtime.connect({ name: 'dkw-timer' });
      port.onMessage.addListener((m) => { if (m?.wake) toPage({ type: 'wake', id: m.wake }); });
      port.onDisconnect.addListener(() => { port = null; }); // worker restarted: reconnect on next wait
    } catch (_) { port = null; }
    return port;
  }

  let lastScanSent = 0;
  function onWindowMessage(e) {
    if (e.source !== window || e.data?.source !== 'dkw-hook') return;
    const { type, data } = e.data;
    if (type === 'messages') send({ type: 'discord-messages', data });
    else if (type === 'status') send({ type: 'hook-status', data });
    else if (type === 'hello') pushConfig();
    else if (type === 'sleep') { try { timerPort()?.postMessage({ id: data.id, ms: data.ms }); } catch (_) { port = null; } }
    else if (type === 'scan') {
      const now = Date.now();
      if (now - lastScanSent > 2000 || data.state !== 'scanning') { lastScanSent = now; send({ type: 'scan-status', data }); }
    }
  }

  function onRuntimeMessage(msg, _sender, reply) {
    if (msg?.type === 'navigate') {
      toPage({ type: 'navigate', path: msg.path });
      reply({ ok: true });
    }
  }

  function onStorage(changes, area) {
    if (area === 'local' && changes.settings) pushConfig();
  }

  function dispose() {
    try { port?.disconnect(); } catch (_) {}
    window.removeEventListener('message', onWindowMessage);
    try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch (_) {}
    try { chrome.storage.onChanged.removeListener(onStorage); } catch (_) {}
  }

  window.addEventListener('message', onWindowMessage);
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  chrome.storage.onChanged.addListener(onStorage);
  window.__dkwBridge = { dispose };
  pushConfig();
  toPage({ type: 'ping' });
})();
