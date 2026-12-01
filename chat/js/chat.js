'use strict';
// Chat page. Talks to the chat server in counter/chat.js (the same Cloudflare Worker as
// the view counter). Every rule (the filter, slow-downs, mutes, bans) is enforced there;
// this page only shows things and sends what you type.

(() => {
  const SERVER = 'games-live.simeonmeseret18.workers.dev';

  // For local testing only: ?server=127.0.0.1:8787 points at `wrangler dev`.
  const isLocal = h => /^(localhost|127\.\d+\.\d+\.\d+)(:\d+)?$/.test(h);
  const override = isLocal(location.host) ? new URLSearchParams(location.search).get('server') : null;
  const HOST = override || SERVER;
  const WS_BASE = (isLocal(HOST) ? 'ws://' : 'wss://') + HOST;
  const HTTP_BASE = (isLocal(HOST) ? 'http://' : 'https://') + HOST;
  const CONFIGURED = !HOST.includes('YOUR-SUBDOMAIN');

  const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;
  const STICKERS = new Map((window.STICKERS || []).map(s => [s.id, s]));

  // ---------- small helpers ----------
  const $ = id => document.getElementById(id);
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  const load = (k, def) => { try { const v = localStorage.getItem(k); return v == null ? def : JSON.parse(v); } catch (e) { return def; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
  const sload = k => { try { return sessionStorage.getItem(k); } catch (e) { return null; } };
  const ssave = (k, v) => { try { v == null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, v); } catch (e) {} };
  const fmtTime = ts => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const fmtAgo = ts => {
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' d ago';
  };
  const roomLabel = r => r === 'public' ? 'Public chat' : 'Room ' + r;

  function newUid() {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    return Array.from(crypto.getRandomValues(new Uint8Array(24)), b => chars[b % 36]).join('');
  }

  let uid = load('chat-uid', null);
  if (!/^[a-z0-9]{16,40}$/.test(uid || '')) save('chat-uid', uid = newUid());

  // ---------- state ----------
  const S = {
    name: load('chat-name', ''),
    rooms: load('chat-rooms', []).filter(r => r && CODE_RE.test(r.code)),
    room: 'public',
    ws: null,
    me: null,
    users: new Map(),
    slow: 0,
    locked: false,
    muted: 0,
    lastSent: 0,
    retries: 0,
    retryTimer: 0,
    pingTimer: 0,
    adminKey: sload('chat-admin'),
    lastPid: null,
    lastTs: 0,
    images: true,
    uploading: false
  };
  const saveRooms = () => save('chat-rooms', S.rooms);
  const isMod = () => S.me && (S.me.role === 'admin' || S.me.role === 'owner');

  // ---------- rooms sidebar ----------
  function renderRooms() {
    const nav = $('rooms');
    nav.replaceChildren();
    const add = (code, label, ico, removable) => {
      const b = el('button', 'room' + (S.room === code ? ' on' : ''));
      b.append(el('span', 'ico', ico));
      const nm = el('span', 'nm', label);
      if (code !== 'public') { nm.textContent = 'Room '; nm.append(el('span', 'code', code)); }
      b.append(nm);
      if (removable) {
        const x = el('span', 'x', '×');
        x.title = 'Leave and remove from this list';
        x.setAttribute('role', 'button');
        x.addEventListener('click', e => { e.stopPropagation(); forgetRoom(code); });
        b.append(x);
      }
      b.addEventListener('click', () => { if (S.room !== code || !S.ws) go(code); });
      nav.append(b);
    };
    add('public', 'Public chat', '🌐', false);
    for (const r of S.rooms) add(r.code, r.code, r.mine ? '⭐' : '🔒', true);
  }

  function rememberRoom(code, mine) {
    if (code === 'public') return;
    const had = S.rooms.find(r => r.code === code);
    if (had) { if (mine) had.mine = true; }
    else S.rooms.push({ code, mine: !!mine });
    saveRooms();
    renderRooms();
  }

  function forgetRoom(code) {
    S.rooms = S.rooms.filter(r => r.code !== code);
    saveRooms();
    if (S.room === code) go('public');
    else renderRooms();
  }

  // ---------- connection ----------
  function setStatus(text, kind) {
    const s = $('status');
    s.textContent = text;
    s.className = 'status ' + (kind || '');
  }

  function go(room) {
    S.room = room;
    save('chat-last', room);
    const url = new URL(location.href);
    if (room === 'public') url.searchParams.delete('room'); else url.searchParams.set('room', room);
    history.replaceState(null, '', url);
    renderRooms();
    resetRoomView();
    connect();
  }

  function resetRoomView() {
    S.me = null;
    S.users.clear();
    S.lastPid = null;
    $('log').replaceChildren();
    hideBanner();
    renderHead();
    renderUsers();
    updateComposer();
  }

  function disconnect() {
    clearTimeout(S.retryTimer);
    clearInterval(S.pingTimer);
    if (S.ws) {
      const old = S.ws;
      S.ws = null;
      old.onclose = old.onmessage = old.onerror = null;
      try { old.close(); } catch (e) {}
    }
  }

  function connect() {
    disconnect();
    if (!CONFIGURED) {
      showBanner("Chat isn't switched on yet. Check back soon!", [], 'info');
      setStatus('Offline', 'bad');
      return;
    }
    if (!S.name) { openName(); return; }
    setStatus('Connecting…', 'wait');
    let q = `room=${encodeURIComponent(S.room)}&uid=${uid}&name=${encodeURIComponent(S.name)}`;
    if (S.adminKey) q += '&admin=' + encodeURIComponent(S.adminKey);
    let ws;
    try { ws = new WebSocket(`${WS_BASE}/chat/ws?${q}`); } catch (e) { return retryLater(); }
    S.ws = ws;
    let refused = false;
    ws.onmessage = e => {
      if (e.data === 'pong') return;
      let m;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      if (m.t === 'refused') {
        refused = true;
        try { ws.close(1000); } catch (err) {}
      }
      handle(m);
    };
    ws.onclose = () => {
      if (S.ws !== ws) return;
      S.ws = null;
      clearInterval(S.pingTimer);
      updateComposer();
      if (!refused) retryLater();
    };
    ws.onopen = () => {
      S.pingTimer = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 30000);
    };
  }

  function retryLater() {
    const wait = Math.min(20000, 1000 * Math.pow(2, S.retries++));
    setStatus('Reconnecting…', 'wait');
    clearTimeout(S.retryTimer);
    S.retryTimer = setTimeout(connect, wait);
  }

  function send(obj) {
    if (S.ws && S.ws.readyState === 1) { S.ws.send(JSON.stringify(obj)); return true; }
    return false;
  }

  // ---------- server messages ----------
  function handle(m) {
    switch (m.t) {
      case 'hello':
        S.retries = 0;
        S.me = m.me;
        S.users = new Map(m.users.map(u => [u.pid, u]));
        S.slow = m.slow; S.locked = m.locked; S.muted = m.muted || 0;
        S.images = m.images !== false;
        if (m.room !== 'public') rememberRoom(m.room, m.me.role === 'owner');
        hideBanner();
        setStatus('Connected', 'ok');
        $('meSwatch').style.background = m.me.color;
        $('log').replaceChildren();
        S.lastPid = null;
        if (!m.msgs.length) showEmpty();
        for (const msg of m.msgs) addMsg(msg, false);
        scrollDown(true);
        renderHead(); renderUsers(); updateComposer();
        break;
      case 'msg': {
        const stick = nearBottom();
        $('log').querySelector('.empty')?.remove();
        addMsg(m.m, true);
        if (stick || m.m.pid === (S.me && S.me.pid)) scrollDown(true);
        else $('newMsgs').hidden = false;
        break;
      }
      case 'del':
        for (const id of m.ids) removeMsg(id);
        break;
      case 'clear':
        $('log').replaceChildren();
        S.lastPid = null;
        showEmpty();
        break;
      case 'join':
        S.users.set(m.u.pid, m.u);
        renderUsers();
        break;
      case 'leave':
        S.users.delete(m.pid);
        renderUsers();
        break;
      case 'settings':
        S.slow = m.slow; S.locked = m.locked;
        renderHead(); updateComposer();
        break;
      case 'sys': {
        const stick = nearBottom();
        $('log').append(el('div', 'sys', m.text));
        S.lastPid = null;
        if (stick) scrollDown(true);
        break;
      }
      case 'muted':
        S.muted = m.until;
        updateComposer();
        if (m.until) notice(`You've been muted until ${fmtTime(m.until)}.`);
        else notice('You can talk again.');
        break;
      case 'notice':
        onNotice(m);
        break;
      case 'refused':
        onRefused(m);
        break;
    }
  }

  function onNotice(m) {
    const texts = {
      slow: () => `Slow down a little. Try again in ${Math.ceil((m.wait || 1000) / 1000)}s.`,
      long: () => 'That message is too long. The limit is 300 characters.',
      dup: () => "You've already said that. Try something new.",
      filter: () => 'That message was blocked by the filter.',
      link: () => "Links aren't allowed in chat.",
      reported: () => 'Thanks. The mods can see your report.',
      muted: () => m.auto
        ? `Whoa, that's a lot of messages. You're muted until ${fmtTime(m.until)}.`
        : `You're muted until ${fmtTime(m.until)}.`
    };
    if (m.key === 'muted') { S.muted = m.until; updateComposer(); }
    if (m.key === 'filter' || m.key === 'link' || m.key === 'long' || m.key === 'dup') restoreDraft();
    notice((texts[m.key] || (() => 'Something went wrong.'))());
  }

  function onRefused(m) {
    setStatus('Not connected', 'bad');
    updateComposer();
    const here = roomLabel(S.room);
    const toPublic = { label: 'Go to public chat', fn: () => go('public') };
    const retry = { label: 'Try again', fn: () => { S.retries = 0; connect(); } };
    switch (m.reason) {
      case 'name':
        openName(m.detail || "That name isn't allowed.");
        break;
      case 'closed':
        showBanner('Chat is closed right now. Check back later.', [retry]);
        break;
      case 'banned':
        showBanner("You've been banned from chat.", []);
        break;
      case 'noroom':
      case 'expired':
        if (S.room !== 'public') S.rooms = S.rooms.filter(r => r.code !== S.room), saveRooms(), renderRooms();
        showBanner(`${here} doesn't exist anymore. Private rooms are deleted after a day with nobody in them.`, [toPublic]);
        break;
      case 'deleted':
        if (S.room !== 'public') S.rooms = S.rooms.filter(r => r.code !== S.room), saveRooms(), renderRooms();
        showBanner(`${here} was deleted.`, [toPublic]);
        break;
      case 'full':
        showBanner(`${here} is full right now.`, [retry, toPublic]);
        break;
      case 'locked':
        showBanner(`${here} is locked. Ask someone inside to unlock it.`, [retry, toPublic]);
        break;
      case 'kicked':
        showBanner(`You were kicked from ${here}.` + (m.until ? ` You can come back after ${fmtTime(m.until)}.` : ''), [toPublic]);
        break;
      case 'replaced':
        showBanner('Chat is open in too many tabs, so this one was disconnected.', [{ label: 'Use chat here', fn: () => { S.retries = 0; connect(); } }], 'info');
        break;
      default:
        showBanner('Something went wrong connecting.', [retry]);
    }
  }

  // ---------- message rendering ----------
  function nearBottom() {
    const log = $('log');
    return log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  }
  function scrollDown() {
    const log = $('log');
    log.scrollTop = log.scrollHeight;
    $('newMsgs').hidden = true;
  }
  function showEmpty() {
    const t = S.room === 'public' ? 'No messages yet. Say hi!' : 'This room is empty. Share the invite link to bring friends in.';
    $('log').append(el('div', 'empty', t));
  }

  function textWithMentions(text) {
    const frag = document.createDocumentFragment();
    const myName = S.me ? S.me.name.toLowerCase() : null;
    let mentioned = false;
    const parts = text.split(/(@[\p{L}\p{N}_.\-]+)/u);
    for (const p of parts) {
      if (p.startsWith('@') && p.length > 1) {
        frag.append(el('span', 'at', p));
        if (myName && myName.replace(/\s+/g, '') === p.slice(1).toLowerCase()) mentioned = true;
      } else if (p) {
        frag.append(document.createTextNode(p));
      }
    }
    return { frag, mentioned };
  }

  function addMsg(m) {
    const log = $('log');
    const first = m.pid !== S.lastPid || m.ts - S.lastTs > 5 * 60e3;
    S.lastPid = m.pid; S.lastTs = m.ts;
    const row = el('div', 'msg' + (first ? ' first' : '') + (S.me && m.pid === S.me.pid ? ' mine' : ''));
    row.dataset.id = m.id;
    row.dataset.pid = m.pid;

    if (first) {
      const av = el('div', 'av', (m.name[0] || '?').toUpperCase());
      av.style.background = m.color;
      row.append(av);
      const who = el('div', 'who');
      const name = el('button', 'name', m.name);
      name.style.color = m.color;
      name.addEventListener('click', e => openUserMenu(e.currentTarget, { pid: m.pid, name: m.name, role: m.role }));
      who.append(name);
      if (m.role === 'admin') who.append(el('span', 'badge admin', 'MOD'));
      if (m.role === 'owner') who.append(el('span', 'badge owner', 'OWNER'));
      const time = el('span', 'time', fmtTime(m.ts));
      time.title = new Date(m.ts).toLocaleString();
      who.append(time);
      row.append(who);
    } else {
      row.title = fmtTime(m.ts);
    }

    if (m.kind === 'sticker') {
      row.append(stickerEl(m.body));
    } else if (m.kind === 'image') {
      row.append(imageEl(m.body));
    } else {
      const t = el('div', 'text');
      const { frag, mentioned } = textWithMentions(m.body);
      t.append(frag);
      if (mentioned && S.me && m.pid !== S.me.pid) row.classList.add('mentioned');
      row.append(t);
    }

    if (S.me && S.me.pid !== m.pid) {
      const acts = el('div', 'acts');
      if (isMod()) {
        const del = el('button', '', '🗑');
        del.title = 'Delete message';
        del.addEventListener('click', () => send({ t: 'del', id: m.id }));
        const more = el('button', '', '⋯');
        more.title = 'Mod actions';
        more.addEventListener('click', e => openUserMenu(e.currentTarget, { pid: m.pid, name: m.name, role: m.role }));
        acts.append(del, more);
      } else if (m.role !== 'admin') {
        const rep = el('button', '', '⚑ Report');
        rep.title = 'Report this message to the mods';
        rep.addEventListener('click', () => {
          if (confirm(`Report this message from ${m.name}? Messages reported by 3 people are removed.`)) send({ t: 'report', id: m.id });
        });
        acts.append(rep);
      }
      if (acts.children.length) row.append(acts);
    }
    log.append(row);
  }

  function removeMsg(id) {
    const row = $('log').querySelector(`.msg[data-id="${+id}"]`);
    if (!row) return;
    // Keep the name header on the next message from the same person.
    const next = row.nextElementSibling;
    if (row.classList.contains('first') && next && next.classList.contains('msg') && !next.classList.contains('first') && next.dataset.pid === row.dataset.pid) {
      const av = row.querySelector('.av'), who = row.querySelector('.who');
      next.classList.add('first');
      next.removeAttribute('title');
      next.prepend(av, who);
    }
    row.remove();
  }

  function stickerEl(id) {
    const s = STICKERS.get(id) || { e: '❓', label: id, bg: '#444' };
    const d = el('div', 'sticker');
    d.style.background = s.bg;
    d.append(el('span', 'e', s.e), el('span', 'l', s.label));
    return d;
  }

  const imgUrl = (room, id) => `${HTTP_BASE}/chat/img/${room}/${id}`;

  function imageEl(id) {
    const b = el('button', 'imgmsg');
    b.type = 'button';
    b.title = 'Click to view full size';
    const img = new Image();
    img.alt = 'Image';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = imgUrl(S.room, id);
    // Images arrive after the text, so keep the chat pinned to the bottom while they load.
    const stick = nearBottom();
    img.addEventListener('load', () => { if (stick || nearBottom()) scrollDown(); });
    img.addEventListener('error', () => {
      b.replaceChildren(document.createTextNode('Image removed'));
      b.className = 'imgmsg gone';
      b.disabled = true;
    });
    b.append(img);
    b.addEventListener('click', () => {
      if (b.disabled) return;
      $('lightImg').src = img.src;
      $('lightbox').hidden = false;
    });
    return b;
  }

  // ---------- sending images ----------
  const IMG_TYPES = /^image\/(png|jpeg|gif|webp)$/;
  const GIF_MAX = 1024 * 1024;
  const STILL_MAX = 450 * 1024;

  // Photos are shrunk to at most 1280px and re-saved as WebP so they upload fast and stay
  // small. GIFs are sent as they are, so animations keep working, but must be under 1 MB.
  async function prepareImage(file) {
    if (!IMG_TYPES.test(file.type)) throw new Error('type');
    if (file.type === 'image/gif') {
      if (file.size > GIF_MAX) throw new Error('gifbig');
      return file;
    }
    const bmp = await createImageBitmap(file);
    let scale = Math.min(1, 1280 / Math.max(bmp.width, bmp.height));
    for (let tries = 0; tries < 6; tries++) {
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.width * scale));
      c.height = Math.max(1, Math.round(bmp.height * scale));
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      for (const q of [0.85, 0.72, 0.6]) {
        const blob = await new Promise(r => c.toBlob(r, 'image/webp', q));
        if (blob && blob.size <= STILL_MAX) return blob;
      }
      scale *= 0.75;
    }
    throw new Error('big');
  }

  async function sendImage(file) {
    if (!file) return;
    if (!S.images) return notice('Images are turned off right now.');
    if (S.uploading) return notice('Hang on, still sending your last image.');
    if (!S.ws || S.ws.readyState !== 1 || !S.me) return notice("You're not connected right now.");
    if (S.muted > Date.now()) return notice(`You're muted until ${fmtTime(S.muted)}.`);
    S.uploading = true;
    updateComposer();
    notice('Sending image…');
    const errors = {
      type: 'Only JPG, PNG, GIF or WebP images can be sent.',
      gifbig: 'GIFs need to be under 1 MB.',
      big: "That image is too big, even after shrinking it.",
      slow: w => `You can send another image in ${Math.ceil((w || 1000) / 1000)}s.`,
      muted: () => `You're muted until ${fmtTime(S.muted)}.`,
      off: 'Images are turned off right now.',
      offline: "You're not connected right now. Try again in a second.",
      banned: "You've been banned from chat.",
      closed: 'Chat is closed right now.',
      noroom: "This room doesn't exist anymore."
    };
    try {
      const blob = await prepareImage(file);
      const res = await fetch(`${HTTP_BASE}/chat/img?room=${encodeURIComponent(S.room)}&uid=${uid}`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: blob
      });
      let data = {};
      try { data = await res.json(); } catch (e) {}
      if (data.ok) {
        $('notice').hidden = true;
      } else {
        if (data.error === 'muted') S.muted = data.until;
        if (data.error === 'off') S.images = false;
        const e = errors[data.error];
        notice(typeof e === 'function' ? e(data.wait) : e || "Couldn't send that image. Try again.");
      }
    } catch (err) {
      const e = errors[err.message];
      notice(typeof e === 'string' ? e : err.message === 'Failed to fetch' ? "Couldn't reach the chat server." : "Couldn't read that image. Try a different one.");
    }
    S.uploading = false;
    updateComposer();
  }

  $('imgBtn').addEventListener('click', () => $('imgFile').click());
  $('imgFile').addEventListener('change', e => {
    const f = e.target.files[0];
    e.target.value = '';
    sendImage(f);
  });
  // Paste an image (for example a screenshot) straight into the message box.
  $('input').addEventListener('paste', e => {
    const item = [...(e.clipboardData ? e.clipboardData.items : [])].find(i => i.kind === 'file' && i.type.startsWith('image/'));
    if (!item) return;
    e.preventDefault();
    sendImage(item.getAsFile());
  });
  // Drag an image onto the chat.
  let dragDepth = 0;
  const hasFile = e => [...(e.dataTransfer ? e.dataTransfer.types : [])].includes('Files');
  $('main').addEventListener('dragenter', e => { if (!hasFile(e)) return; e.preventDefault(); dragDepth++; if (S.images && S.me) $('dropZone').hidden = false; });
  $('main').addEventListener('dragover', e => { if (hasFile(e)) e.preventDefault(); });
  $('main').addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropZone').hidden = true; } });
  $('main').addEventListener('drop', e => {
    if (!hasFile(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $('dropZone').hidden = true;
    sendImage([...e.dataTransfer.files].find(f => f.type.startsWith('image/')) || e.dataTransfer.files[0]);
  });

  // Full-size viewer
  const closeLightbox = () => { $('lightbox').hidden = true; $('lightImg').removeAttribute('src'); };
  $('lightbox').addEventListener('click', closeLightbox);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('lightbox').hidden) closeLightbox(); });

  // ---------- header / users ----------
  function renderHead() {
    const pub = S.room === 'public';
    const title = $('roomTitle');
    title.textContent = roomLabel(S.room);
    if (S.slow) title.append(el('span', 'tag', `Slow mode ${S.slow}s`));
    if (S.locked) title.append(el('span', 'tag', 'Locked'));
    $('roomSub').textContent = pub
      ? 'Everyone on the site can see this room.'
      : (S.me && S.me.role === 'owner' ? 'Your private room. Share the code or invite link to bring friends.' : 'Private room. Only people with the code can join.');
    $('inviteBtn').hidden = pub;
    $('toolsBtn').hidden = !isMod();
    $('lockBtn').hidden = pub;
    $('closeRoomBtn').hidden = pub;
    $('lockBtn').textContent = S.locked ? 'Unlock room' : 'Lock room';
    $('slowSel').value = String(S.slow);
    $('input').placeholder = pub ? 'Message the public chat' : `Message room ${S.room}`;
    $('meName').textContent = S.name || '…';
  }

  function renderUsers() {
    const list = $('userList');
    list.replaceChildren();
    const rank = { admin: 0, owner: 1, '': 2 };
    const users = [...S.users.values()].sort((a, b) => rank[a.role] - rank[b.role] || a.name.localeCompare(b.name));
    for (const u of users) {
      const li = el('li');
      const b = el('button');
      const sw = el('span', 'swatch');
      sw.style.background = u.color;
      b.append(sw, el('span', 'nm', u.name));
      if (u.role === 'admin') b.append(el('span', 'badge admin', 'MOD'));
      if (u.role === 'owner') b.append(el('span', 'badge owner', 'OWNER'));
      if (S.me && u.pid === S.me.pid) b.append(el('span', 'you', 'you'));
      b.addEventListener('click', e => openUserMenu(e.currentTarget, u));
      li.append(b);
      list.append(li);
    }
    $('userCount').textContent = users.length;
    $('peopleCount').textContent = users.length ? '· ' + users.length : '';
  }

  // ---------- menus ----------
  function closeMenus(except) {
    for (const id of ['userMenu', 'toolsMenu', 'stickers']) if (id !== except) $(id).hidden = true;
  }

  function openUserMenu(anchor, u) {
    const menu = $('userMenu');
    menu.replaceChildren();
    menu.append(el('div', 'menu-head', u.name));
    const item = (label, fn, cls) => {
      const b = el('button', 'menu-item' + (cls ? ' ' + cls : ''), label);
      b.addEventListener('click', () => { menu.hidden = true; fn(); });
      menu.append(b);
    };
    const me = S.me;
    if (!me || u.pid !== me.pid) item('Mention', () => mention(u.name));
    const canAct = me && u.pid !== me.pid && isMod() && u.role !== 'admin' && !(u.role === 'owner' && me.role !== 'admin');
    if (canAct) {
      menu.append(el('div', 'menu-sep'));
      item('Mute 5 minutes', () => send({ t: 'mute', pid: u.pid, mins: 5 }));
      item('Mute 1 hour', () => send({ t: 'mute', pid: u.pid, mins: 60 }));
      item('Unmute', () => send({ t: 'unmute', pid: u.pid }));
      item('Kick from room', () => send({ t: 'kick', pid: u.pid }), 'danger');
      if (me.role === 'admin') {
        item('Ban this device', () => {
          if (confirm(`Ban ${u.name} from all of chat? This also deletes their messages here.`)) send({ t: 'ban', pid: u.pid });
        }, 'danger');
        item('Ban whole network', () => {
          if (confirm(`Ban ${u.name}'s whole network?\n\nEveryone on the same Wi-Fi (for example, their entire school) will be banned too. Only use this if banning the device didn't work.`)) {
            send({ t: 'ban', pid: u.pid, network: true });
          }
        }, 'danger');
      }
    }
    if (menu.children.length === 1) menu.append(el('div', 'menu-item sub', "That's you!"));
    closeMenus('userMenu');
    menu.hidden = false;
    const r = anchor.getBoundingClientRect();
    const w = menu.offsetWidth, h = menu.offsetHeight;
    menu.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left)) + 'px';
    menu.style.top = (r.bottom + h + 8 > innerHeight ? Math.max(8, r.top - h - 6) : r.bottom + 6) + 'px';
  }

  function mention(name) {
    const input = $('input');
    const tag = '@' + name.replace(/\s+/g, '') + ' ';
    input.value = (input.value && !input.value.endsWith(' ') ? input.value + ' ' : input.value) + tag;
    input.focus();
    updateCount();
  }

  // ---------- composer ----------
  let draft = '';
  function restoreDraft() {
    const input = $('input');
    if (!input.value && draft) { input.value = draft; updateCount(); }
  }

  let slowTimer = 0;
  function updateComposer() {
    const input = $('input'), btn = $('sendBtn');
    const connected = !!(S.ws && S.ws.readyState === 1 && S.me);
    const now = Date.now();
    clearTimeout(slowTimer);
    $('imgBtn').hidden = !S.images;
    $('imgBtn').disabled = !connected || S.uploading || S.muted > now;
    $('imgBtn').classList.toggle('uploading', S.uploading);
    if (S.muted > now) {
      input.disabled = btn.disabled = $('stickerBtn').disabled = true;
      input.placeholder = `You're muted until ${fmtTime(S.muted)}`;
      slowTimer = setTimeout(updateComposer, Math.min(S.muted - now + 200, 60000));
      return;
    }
    input.disabled = $('stickerBtn').disabled = !connected;
    renderHead();
    const wait = S.slow && !isMod() ? S.lastSent + S.slow * 1000 - now : 0;
    if (wait > 0) {
      btn.disabled = true;
      btn.textContent = Math.ceil(wait / 1000) + 's';
      slowTimer = setTimeout(updateComposer, Math.min(wait, 1000));
    } else {
      btn.disabled = !connected;
      btn.textContent = 'Send';
    }
  }

  function updateCount() {
    const n = $('input').value.length;
    const c = $('count');
    c.textContent = n > 240 ? `${n}/300` : '';
    c.className = n >= 300 ? 'over' : '';
  }

  $('composer').addEventListener('submit', e => {
    e.preventDefault();
    const input = $('input');
    const text = input.value.trim();
    if (!text || $('sendBtn').disabled) return;
    if (send({ t: 'say', text })) {
      draft = text;
      input.value = '';
      S.lastSent = Date.now();
      updateCount();
      updateComposer();
      setTimeout(() => { draft = ''; }, 3000);
    }
  });
  $('input').addEventListener('input', updateCount);

  // Stickers
  const grid = $('stickers');
  for (const s of STICKERS.values()) {
    const b = el('button');
    b.type = 'button';
    b.title = s.label;
    b.append(stickerEl(s.id));
    b.addEventListener('click', () => {
      grid.hidden = true;
      if ($('sendBtn').disabled) return;
      if (send({ t: 'sticker', id: s.id })) { S.lastSent = Date.now(); updateComposer(); }
      $('input').focus();
    });
    grid.append(b);
  }
  $('stickerBtn').addEventListener('click', e => {
    e.stopPropagation();
    closeMenus('stickers');
    grid.hidden = !grid.hidden;
  });

  // ---------- notices, banner, toast ----------
  let noticeTimer = 0;
  function notice(text) {
    const n = $('notice');
    n.textContent = text;
    n.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { n.hidden = true; }, 5000);
  }

  function showBanner(text, actions, kind) {
    $('banner').className = kind || '';
    $('bannerText').textContent = text;
    const box = $('bannerActions');
    box.replaceChildren();
    for (const a of actions) {
      const b = el('button', 'btn ghost', a.label);
      b.addEventListener('click', a.fn);
      box.append(b);
    }
    $('banner').hidden = false;
  }
  function hideBanner() { $('banner').hidden = true; }

  let toastTimer = 0;
  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
  }

  // ---------- header buttons ----------
  $('inviteBtn').addEventListener('click', async () => {
    const link = `${location.origin}${location.pathname}?room=${S.room}${override ? '&server=' + encodeURIComponent(override) : ''}`;
    try { await navigator.clipboard.writeText(link); toast('Invite link copied'); }
    catch (e) { prompt('Copy this invite link:', link); }
  });
  $('usersBtn').addEventListener('click', () => $('app').classList.toggle('no-people'));
  $('toolsBtn').addEventListener('click', e => {
    e.stopPropagation();
    closeMenus('toolsMenu');
    $('toolsMenu').hidden = !$('toolsMenu').hidden;
  });
  $('slowSel').addEventListener('change', e => send({ t: 'slow', secs: +e.target.value }));
  $('lockBtn').addEventListener('click', () => { $('toolsMenu').hidden = true; send({ t: 'lock', on: !S.locked }); });
  $('clearBtn').addEventListener('click', () => {
    $('toolsMenu').hidden = true;
    if (confirm(`Delete every message in ${roomLabel(S.room)}?`)) send({ t: 'clear' });
  });
  $('closeRoomBtn').addEventListener('click', () => {
    $('toolsMenu').hidden = true;
    if (confirm(`Delete room ${S.room}? Everyone inside is disconnected and the messages are gone for good.`)) send({ t: 'close' });
  });
  $('newMsgs').addEventListener('click', scrollDown);
  $('log').addEventListener('scroll', () => { if (nearBottom()) $('newMsgs').hidden = true; });

  document.addEventListener('click', e => {
    if (!e.target.closest('.menu') && !e.target.closest('[aria-haspopup]') && !e.target.closest('.name') && !e.target.closest('#userList') && !e.target.closest('.acts')) closeMenus();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenus(); });

  // ---------- name dialog ----------
  function openName(err) {
    const dlg = $('nameDlg');
    const first = !S.name;
    $('nameTitle').textContent = first ? 'Welcome to chat' : 'Change your nickname';
    $('rules').hidden = !first && !err;
    $('nameOk').textContent = first ? 'Start chatting' : 'Save';
    $('nameCancel').hidden = first;
    $('nameInput').value = S.name || '';
    $('nameErr').textContent = err || '';
    if (!dlg.open) dlg.showModal();
    $('nameInput').focus();
    $('nameInput').select();
  }
  $('nameForm').addEventListener('submit', e => {
    e.preventDefault();
    const name = $('nameInput').value.replace(/\s+/g, ' ').trim();
    let err = '';
    if (name.length < 2 || name.length > 20) err = 'Names need 2 to 20 characters.';
    else if (!/^[\p{L}\p{N}][\p{L}\p{N} _.\-]*$/u.test(name)) err = 'Use letters, numbers, spaces, _ . or - only.';
    if (err) { $('nameErr').textContent = err; return; }
    S.name = name;
    save('chat-name', name);
    $('nameDlg').close();
    renderHead();
    resetRoomView();
    S.retries = 0;
    connect();
  });
  $('nameDlg').addEventListener('cancel', e => { if (!S.name) e.preventDefault(); });
  $('nameCancel').addEventListener('click', () => $('nameDlg').close());
  $('rename').addEventListener('click', () => openName());

  // ---------- new / join room ----------
  async function post(path, body) {
    const res = await fetch(HTTP_BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify(body)
    });
    let data = {};
    try { data = await res.json(); } catch (e) {}
    return { ok: res.ok, status: res.status, data };
  }

  $('newRoom').addEventListener('click', async () => {
    if (!CONFIGURED) return toast("Chat isn't switched on yet");
    if (!S.name) return openName();
    const btn = $('newRoom');
    btn.disabled = true;
    try {
      const { data } = await post('/chat/create', { uid });
      if (data.code) {
        rememberRoom(data.code, true);
        go(data.code);
        toast(`Room ${data.code} created`);
      } else {
        const why = {
          wait: `You just made a room. You can make another in ${data.wait}s.`,
          owned: 'You already have 3 open rooms. Delete one first (Room tools → Delete room).',
          busy: 'Lots of rooms were made on your network lately. Try again later.',
          full: 'There are too many rooms open right now. Try again later.',
          closed: 'Chat is closed right now.',
          banned: "You've been banned from chat."
        };
        notice(why[data.error] || "Couldn't make a room. Try again.");
      }
    } catch (e) {
      notice("Couldn't reach the chat server. Check your internet connection.");
    }
    btn.disabled = false;
  });

  $('joinRoom').addEventListener('click', () => {
    $('codeInput').value = '';
    $('joinErr').textContent = '';
    $('joinDlg').showModal();
  });
  $('joinForm').addEventListener('submit', e => {
    e.preventDefault();
    const code = $('codeInput').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!CODE_RE.test(code)) { $('joinErr').textContent = 'Codes are 6 letters and numbers, like K7QX2M.'; return; }
    $('joinDlg').close();
    go(code);
  });

  for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => b.closest('dialog').close());

  // ---------- mod tools ----------
  async function modCall(action, extra) {
    const { ok, data } = await post('/chat/admin', { key: S.adminKey, action, ...extra });
    if (!ok) throw new Error(data.error || 'error');
    return data;
  }

  function openMod() {
    $('modErr').textContent = '';
    $('modDlg').showModal();
    if (S.adminKey) { $('modLogin').hidden = true; $('modPanel').hidden = false; refreshMod(); }
    else { $('modLogin').hidden = false; $('modPanel').hidden = true; $('modKey').value = ''; $('modKey').focus(); }
  }

  async function refreshMod(action, extra) {
    try {
      renderMod(await modCall(action || 'status', extra));
    } catch (e) {
      if (e.message === 'key') {
        ssave('chat-admin', S.adminKey = null);
        $('modLogin').hidden = false; $('modPanel').hidden = true;
        $('modErr').textContent = 'The admin key stopped working. Enter it again.';
      } else toast("Couldn't reach the chat server");
    }
  }

  function renderMod(st) {
    $('modState').textContent = st.enabled ? 'on' : 'off';
    const tog = $('modToggle');
    tog.textContent = st.enabled ? 'Turn chat off' : 'Turn chat on';
    tog.className = 'btn' + (st.enabled ? ' danger' : '');
    tog.onclick = () => {
      if (st.enabled && !confirm('Turn off chat for everyone? All rooms disconnect until you turn it back on.')) return;
      refreshMod('enable', { on: !st.enabled });
    };

    $('modImgState').textContent = st.images ? 'on' : 'off';
    const itog = $('modImgToggle');
    itog.textContent = st.images ? 'Turn images off' : 'Turn images on';
    itog.onclick = () => refreshMod('images', { on: !st.images });

    const reps = $('modReports');
    reps.replaceChildren();
    $('modReportCount').textContent = `· ${st.reports.length}`;
    if (!st.reports.length) {
      const tr = el('tr', 'none'); const td = el('td', '', 'Nothing reported.'); td.colSpan = 5; tr.append(td); reps.append(tr);
    }
    for (const r of st.reports) {
      const tr = el('tr');
      const what = el('td', 'rtext');
      if (r.kind === 'image') {
        const a = el('a');
        a.href = imgUrl(r.room, r.body);
        a.target = '_blank';
        a.rel = 'noopener';
        const im = new Image();
        im.className = 'thumb';
        im.alt = 'Reported image';
        im.src = a.href;
        a.append(im);
        what.append(a);
      } else if (r.kind === 'sticker') {
        what.textContent = `[sticker: ${r.body}]`;
      } else {
        what.textContent = r.body;
      }
      tr.append(el('td', '', r.name || '?'), what, el('td', r.room === 'public' ? '' : 'code', r.room === 'public' ? 'Public' : r.room), el('td', '', String(r.n)));
      const td = el('td');
      const open = el('button', 'btn ghost', 'Open');
      open.addEventListener('click', () => { $('modDlg').close(); go(r.room); });
      const del = el('button', 'btn danger', 'Delete');
      del.addEventListener('click', () => refreshMod('delmsg', { room: r.room, id: r.id }));
      const ok = el('button', 'btn ghost', 'Dismiss');
      ok.title = "It's fine; remove the report";
      ok.addEventListener('click', () => refreshMod('dismiss', { room: r.room, id: r.id }));
      td.append(open, del, ok);
      tr.append(td);
      reps.append(tr);
    }

    const rooms = $('modRooms');
    rooms.replaceChildren();
    $('modRoomCount').textContent = `· ${st.rooms.length}`;
    if (!st.rooms.length) {
      const tr = el('tr', 'none'); const td = el('td', '', 'No private rooms right now.'); td.colSpan = 4; tr.append(td); rooms.append(tr);
    }
    for (const r of st.rooms) {
      const tr = el('tr');
      tr.append(el('td', 'code', r.code), el('td', '', String(r.users)), el('td', '', fmtAgo(r.active)));
      const td = el('td');
      const open = el('button', 'btn ghost', 'Open');
      open.addEventListener('click', () => { $('modDlg').close(); go(r.code); });
      const clear = el('button', 'btn ghost', 'Clear');
      clear.addEventListener('click', () => { if (confirm(`Delete all messages in room ${r.code}?`)) refreshMod('clear', { code: r.code }); });
      const del = el('button', 'btn danger', 'Delete');
      del.addEventListener('click', () => { if (confirm(`Delete room ${r.code}? Everyone inside is disconnected.`)) refreshMod('delete', { code: r.code }); });
      td.append(open, clear, del);
      tr.append(td);
      rooms.append(tr);
    }

    const bans = $('modBans');
    bans.replaceChildren();
    $('modBanCount').textContent = `· ${st.bans.length}`;
    if (!st.bans.length) {
      const tr = el('tr', 'none'); const td = el('td', '', 'Nobody is banned.'); td.colSpan = 4; tr.append(td); bans.append(tr);
    }
    for (const b of st.bans) {
      const tr = el('tr');
      tr.append(el('td', '', b.name || '(unknown)'), el('td', '', b.kind === 'network' ? 'Whole network' : 'Device'), el('td', '', fmtAgo(b.created)));
      const td = el('td');
      const un = el('button', 'btn ghost', 'Unban');
      un.addEventListener('click', () => refreshMod('unban', { target: b.target }));
      td.append(un);
      tr.append(td);
      bans.append(tr);
    }
  }

  $('modBtn').addEventListener('click', () => {
    if (!CONFIGURED) return toast("Chat isn't switched on yet");
    openMod();
  });
  $('modForm').addEventListener('submit', async e => {
    e.preventDefault();
    const key = $('modKey').value;
    if (!key) return;
    try {
      const { ok, status, data } = await post('/chat/admin', { key, action: 'status' });
      if (!ok) {
        $('modErr').textContent = data.error === 'nokey' ? "The server doesn't have an admin key set (CHAT_ADMIN_KEY)."
          : status === 403 ? 'Wrong key. (Too many wrong tries locks mod tools for 15 minutes.)' : 'Something went wrong.';
        return;
      }
      ssave('chat-admin', S.adminKey = key);
      $('modLogin').hidden = true; $('modPanel').hidden = false;
      renderMod(data);
      connect(); // rejoin as a mod
    } catch (err) {
      $('modErr').textContent = "Couldn't reach the chat server.";
    }
  });
  $('modRefresh').addEventListener('click', () => refreshMod());
  $('modPanel').addEventListener('click', e => {
    const open = e.target.closest('[data-open]'), clear = e.target.closest('[data-clear]');
    if (open) { $('modDlg').close(); go(open.dataset.open); }
    if (clear && confirm('Delete every message in the public chat?')) refreshMod('clear', { code: 'public' });
  });
  $('modLock').addEventListener('click', () => {
    ssave('chat-admin', S.adminKey = null);
    $('modDlg').close();
    toast('Admin key forgotten');
    connect();
  });

  // ---------- start ----------
  // The people list sits beside the chat on wide screens and is tucked away on narrow ones.
  let wide = innerWidth >= 1000;
  if (!wide) $('app').classList.add('no-people');
  addEventListener('resize', () => {
    const now = innerWidth >= 1000;
    if (now !== wide) $('app').classList.toggle('no-people', !now);
    wide = now;
  });
  const fromLink = (new URLSearchParams(location.search).get('room') || '').toUpperCase();
  const last = load('chat-last', 'public');
  const start = CODE_RE.test(fromLink) ? fromLink : (last === 'public' || S.rooms.some(r => r.code === last) ? last : 'public');
  S.room = start;
  renderRooms();
  renderHead();
  updateComposer();
  if (CODE_RE.test(fromLink)) S.room = fromLink;
  connect();
})();
