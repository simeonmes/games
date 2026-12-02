'use strict';
// Message formatting for chat: **bold**, *italic* or _italic_, ~~strike~~, `code`,
// ||spoiler|| and @mentions. It builds DOM nodes directly (never HTML strings), so nothing
// anyone types can turn into markup or scripts.
window.ChatFormat = (() => {
  // Marker → element. Order matters: longer markers first so ** wins over *.
  const RULES = [
    { open: '`', tag: 'code', cls: 'md-code', raw: true },
    { open: '||', tag: 'span', cls: 'md-spoiler' },
    { open: '**', tag: 'b' },
    { open: '~~', tag: 's' },
    { open: '*', tag: 'i' },
    { open: '_', tag: 'i', word: true }
  ];
  const MENTION = /@[\p{L}\p{N}_.\-]+/u;

  function textNodes(text, parent) {
    // Splits plain text into text and @mention pieces.
    let rest = text;
    while (rest) {
      const m = rest.match(MENTION);
      if (!m) { parent.append(document.createTextNode(rest)); break; }
      if (m.index) parent.append(document.createTextNode(rest.slice(0, m.index)));
      const s = document.createElement('span');
      s.className = 'at';
      s.textContent = m[0];
      parent.append(s);
      rest = rest.slice(m.index + m[0].length);
    }
  }

  // Finds the earliest rule that opens here and has a matching close later on.
  function findNext(text, from) {
    let best = null;
    for (const r of RULES) {
      let i = text.indexOf(r.open, from);
      while (i !== -1) {
        // _italic_ only counts at word edges, so snake_case_names stay as they are.
        const okStart = !r.word || i === 0 || /[\s(]/.test(text[i - 1]);
        const end = text.indexOf(r.open, i + r.open.length);
        const inner = end === -1 ? '' : text.slice(i + r.open.length, end);
        const okEnd = end !== -1 && inner.length > 0 && inner.trim() === inner && (!r.word || end + 1 >= text.length || /[\s.,!?)]/.test(text[end + 1]));
        if (okStart && okEnd) {
          if (!best || i < best.i) best = { r, i, end };
          break;
        }
        i = text.indexOf(r.open, i + 1);
      }
    }
    return best;
  }

  function build(text, parent, depth) {
    let pos = 0;
    while (pos < text.length) {
      const hit = depth < 4 ? findNext(text, pos) : null;
      if (!hit) { textNodes(text.slice(pos), parent); return; }
      if (hit.i > pos) textNodes(text.slice(pos, hit.i), parent);
      const el = document.createElement(hit.r.tag);
      if (hit.r.cls) el.className = hit.r.cls;
      const inner = text.slice(hit.i + hit.r.open.length, hit.end);
      if (hit.r.raw) el.textContent = inner;
      else build(inner, el, depth + 1);
      if (hit.r.cls === 'md-spoiler') {
        el.title = 'Spoiler: click to show';
        el.tabIndex = 0;
        const show = () => el.classList.add('shown');
        el.addEventListener('click', show);
        el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') show(); });
      }
      parent.append(el);
      pos = hit.end + hit.r.open.length;
    }
  }

  return {
    render(text) {
      const frag = document.createDocumentFragment();
      build(String(text || ''), frag, 0);
      return frag;
    },
    // Plain text with the markers removed, for previews and notifications.
    plain(text) {
      return String(text || '').replace(/\|\|(.+?)\|\|/g, '[spoiler]').replace(/(\*\*|~~|`|\*)(.+?)\1/g, '$2');
    }
  };
})();
