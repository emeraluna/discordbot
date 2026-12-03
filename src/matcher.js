// Shared keyword matcher (used by the background worker and the popup).
// Modes:
//   prefix   - keyword must start at a word boundary, may continue: "dev" matches "developer" (default)
//   word     - whole words only: "dev" does not match "developer"
//   contains - anywhere, even inside words: "act" matches "react"
// In any mode, "*" in a keyword matches any run of letters/digits: "develop*", "*script".
(function (root) {
  const W = '[\\p{L}\\p{N}_]';
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  function build(kw, mode) {
    const body = kw.split('*').map((p) => esc(p).replace(/\s+/g, '\\s+')).join(`${W}*`);
    const startsWord = /^[\p{L}\p{N}_*]/u.test(kw);
    const endsWord = /[\p{L}\p{N}_*]$/u.test(kw);
    let pre = '', post = '';
    if (mode !== 'contains') {
      if (startsWord) pre = `(?<!${W})`;
      if (mode === 'word' && endsWord) post = `(?!${W})`;
    }
    return new RegExp(pre + body + post, 'iu');
  }

  let cache = { key: '', list: [] };
  function matchers(keywords, mode = 'prefix') {
    const key = mode + '\u0001' + keywords.join('\u0000');
    if (cache.key !== key) {
      cache = { key, list: keywords.map((kw) => { try { return { kw, re: build(kw, mode) }; } catch (_) { return null; } }).filter(Boolean) };
    }
    return cache.list;
  }

  function findHits(text, keywords, mode) {
    if (!text || !keywords?.length) return [];
    return matchers(keywords, mode).filter((m) => m.re.test(text)).map((m) => m.kw);
  }

  // Global regex for highlighting all hits in a text.
  function highlightRegex(keywords, mode) {
    const list = matchers(keywords, mode);
    if (!list.length) return null;
    return new RegExp(list.map((m) => `(?:${m.re.source})`).join('|'), 'giu');
  }

  root.DKWMatch = { findHits, highlightRegex };
})(typeof self !== 'undefined' ? self : globalThis);
