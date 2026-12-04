'use strict';
// Chat page, set up like Discord: servers (joined with a 6-character code) with channels,
// categories, custom roles and private channels; friends, DMs and group DMs; replies,
// reactions, pins, search, polls, slash commands, a trivia bot, game invites, "Playing …"
// status and leaderboards from the site's games.
//
// Talks to the chat server in counter/chat.js (the same Cloudflare Worker as the view counter).
// Every rule is enforced there; this page only shows things and sends what you type.
//
// Connections: one to your own profile (server list, friends, DMs) and one to each server and
// group DM you're in, so unread badges and who's online stay live everywhere.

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
  const UID_RE = /^[a-z0-9]{16,40}$/;
  const STICKERS = new Map((window.STICKERS || []).map(s => [s.id, s]));
  const F = window.ChatFormat;
  // Keep in step with EMOJI, COLORS and REACTS in counter/chat.js.
  const EMOJI = ['🎮', '👾', '🐱', '🐶', '🦊', '🐸', '🐼', '🦄', '🐲', '🐙', '🦈', '🐝', '🍕', '🍩', '🌮', '🍉', '⚽', '🏀', '🏈', '🎸', '🎧', '🎨', '📚', '🚀', '🌙', '⭐', '🔥', '🌈', '💎', '👑', '🤖', '👻', '💀', '🎃', '🍀', '🌊', '⚡', '❄️', '🍔', '🧃'];
  const COLORS = ['#ff8a80', '#ffb74d', '#ffd54f', '#aed581', '#4dd0e1', '#64b5f6', '#a5b4ff', '#ce93d8', '#f48fb1', '#80cbc4', '#e6c39a', '#9be7ff'];
  const ROLE_COLORS = ['#ff5d6c', '#ff9a3c', '#ffc53d', '#4ccf86', '#2ec4b6', '#6fd3ff', '#4f8cff', '#a5b4ff', '#c77dff', '#ff7ab6', '#e6c39a', '#c9d1e8'];
  const REACTS = [['up', '👍'], ['heart', '❤️'], ['lol', '😂'], ['wow', '😮'], ['sad', '😢'], ['fire', '🔥'], ['skull', '💀'], ['eyes', '👀']];
  const P = { CHANNELS: 1, MESSAGES: 2, MEMBERS: 4, ROLES: 8, SERVER: 16 };
  const STATUS = { online: ['Online', 'on'], away: ['Away', 'away'], dnd: ['Do not disturb', 'dnd'] };
  // Game folders → names on the site, for "Playing …".
  const GAME_NAMES = { 'rocket-league': 'Sideswipe', 'brawl-arena': 'Brawl Arena', 'mount-veil': 'Celeste', 'skyward': 'Skyward', 'idle-miner': 'Idle Miner', 'pack-rips': 'Pack Rips', 'krillion': 'Krillion', 'squint': 'Squint' };
  const INVITE_GAMES = {
    squint: { name: 'Squint', thumb: '../squint/thumb.jpg', url: c => `../squint/index.html?room=${c}` },
    krillion: { name: 'Krillion', thumb: '../krillion/thumb.jpg', url: c => `../krillion/index.html?room=${c}` }
  };
  const BOARDS = [
    ['trivia', 'Trivia', 'points'],
    ['krillion', 'Krillion', 'best dive'],
    ['skyward', 'Skyward', 'metres climbed'],
    ['idleminer', 'Idle Miner', 'lifetime cash'],
    ['mountveil', 'Celeste', 'strawberries']
  ];
  const HELP = 'Commands: /roll 2d6 · /flip · /8ball your question · /poll Question | Option | Option · /trivia (and /trivia stop) · /ask a question for the AI Chatbot (add an image to ask about it)';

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
  const dayKey = ts => new Date(ts).toDateString();
  function fmtDay(ts) {
    const d = new Date(ts), today = new Date(), y = new Date(Date.now() - 864e5);
    if (d.toDateString() === today.toDateString()) return 'Today';
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
  }
  const fmtAgo = ts => {
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' d ago';
  };
  const fmtNum = n => n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e4 ? (n / 1e3).toFixed(1) + 'k' : String(n);
  const parse = s => { try { return JSON.parse(s); } catch (e) { return {}; } };

  function newUid() {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    return Array.from(crypto.getRandomValues(new Uint8Array(24)), b => chars[b % 36]).join('');
  }
  let uid = load('chat-uid', null);
  if (!UID_RE.test(uid || '')) save('chat-uid', uid = newUid());
  try { localStorage.removeItem('chat-rooms'); } catch (e) {}

  // ---------- state ----------
  const S = {
    me: null,                         // your profile
    user: sock(),                     // connection to your own profile
    servers: new Map(),               // code → server or group state (see newServer)
    order: [],                        // codes in the order you joined them
    dms: new Map(),                   // pid → DM conversation
    blocked: new Map(),               // pid → name
    friends: new Map(),               // pid → friend
    requests: [],                     // friend requests, in and out
    view: { kind: 'home', code: null, ch: null, dm: null, friends: false },
    list: [],                         // the messages on screen
    more: false,                      // older messages exist
    newer: false,                     // newer messages exist (after jumping back)
    atEnd: true,                      // showing the latest messages
    loadingOlder: false,
    loadingNewer: false,
    reply: null,
    editing: null,
    typing: new Map(),                // view key → Map(pid → { name, ts })
    dmMuted: 0,
    adminKey: sload('chat-admin'),
    spokesKey: sload('chat-spokes'),
    uploading: false,
    lastSent: 0,
    pendingGo: null,
    pendingJump: null,
    pendingInvite: null,
    banner: null,
    notify: load('chat-notify', { sound: true, desktop: false }),
    mutedSrv: new Set(load('chat-muted', [])),
    collapsed: new Set(load('chat-collapsed', [])),
    lb: null,
    lbTab: 'trivia',
    call: null,                       // the call you're in: { code, ch, sid, call (voice.js), users, joining }
    vcMuted: new Set(load('chat-vc-muted', [])), // people you muted for yourself in calls
    callFocus: null                   // the tile shown big in the call view
  };

  function sock() { return { ws: null, ready: false, retries: 0, timer: 0, ping: 0, refused: false }; }

  function newServer(code, name, icon, kind) {
    const srv = Object.assign(sock(), {
      code, name: name || code, icon: icon || '', kind: kind || 'server', joining: false, viewOnly: false,
      info: null, me: null, channels: [], cats: [], roles: [], members: new Map(), reads: {}, mentions: {},
      muted: 0, images: true, problem: null, trivia: null,
      voice: false, vc: {}            // calls switched on; voice channel id → who's in it
    });
    srv.reconnect = () => connectServer(srv);
    srv.onDown = () => { if (isView(srv)) { renderStatus(); updateComposer(); } };
    S.servers.set(code, srv);
    return srv;
  }

  const cur = () => S.view.kind === 'srv' ? S.servers.get(S.view.code) : null;
  const isView = srv => S.view.kind === 'srv' && S.view.code === srv.code;
  const isGroup = srv => !!srv && srv.kind === 'group';
  const curChannel = () => { const srv = cur(); return srv ? srv.channels.find(c => c.id === S.view.ch) : null; };
  const myRole = srv => (srv && srv.me && srv.me.role) || '';
  const viewKey = () => S.view.kind === 'srv' ? S.view.code + ':' + S.view.ch : S.view.dm ? 'dm:' + S.view.dm : '';
  const adminQ = () => S.adminKey ? '&admin=' + encodeURIComponent(S.adminKey) : '';
  const spokesQ = () => S.spokesKey ? '&spokes=' + encodeURIComponent(S.spokesKey) : '';

  // ---------- roles and permissions (the server checks all of this again) ----------
  const roleById = (srv, id) => srv.roles.find(r => r.id === id);
  function topRole(srv, u) {
    if (!srv || !u || !u.roles) return null;
    let best = null;
    for (const id of u.roles) { const r = roleById(srv, id); if (r && (!best || r.pos > best.pos)) best = r; }
    return best;
  }
  function levelOf(srv, u) {
    if (!u) return 0;
    if (u.role === 'admin') return 1e7;
    if (u.role === 'owner') return 1e6;
    const t = topRole(srv, u);
    return t ? t.pos + 1000 : 0;
  }
  const meIn = srv => srv && S.me && (srv.members.get(S.me.pid) || srv.me);
  function myPerms(srv) {
    if (!srv) return 0;
    const r = myRole(srv);
    if (r === 'owner' || r === 'admin') return 31;
    const me = meIn(srv);
    let p = 0;
    for (const id of (me && me.roles) || []) { const role = roleById(srv, id); if (role) p |= role.perms; }
    return p;
  }
  const can = (srv, perm) => !!(myPerms(srv) & perm);
  const isStaff = srv => myPerms(srv) !== 0;
  const isOwner = srv => myRole(srv) === 'owner' || myRole(srv) === 'admin';
  const outranks = (srv, u) => levelOf(srv, meIn(srv)) > levelOf(srv, u);

  // ---------- connections ----------
  function openSock(h, url, onMsg) {
    closeSock(h);
    let ws;
    try { ws = new WebSocket(url); } catch (e) { return schedule(h); }
    h.ws = ws;
    h.refused = false;
    ws.onopen = () => { h.ping = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 40000); };
    ws.onmessage = e => {
      if (e.data === 'pong') return;
      let m;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      if (m.t === 'refused') { h.refused = true; try { ws.close(1000); } catch (err) {} }
      onMsg(m);
    };
    ws.onclose = () => {
      if (h.ws !== ws) return;
      h.ws = null;
      h.ready = false;
      clearInterval(h.ping);
      if (h.onDown) h.onDown();
      if (!h.refused) schedule(h);
    };
  }
  function schedule(h) {
    const wait = Math.min(20000, 1000 * Math.pow(2, h.retries++));
    clearTimeout(h.timer);
    h.timer = setTimeout(() => h.reconnect(), wait);
  }
  function closeSock(h) {
    clearTimeout(h.timer);
    clearInterval(h.ping);
    if (h.ws) {
      const old = h.ws;
      h.ws = null;
      old.onclose = old.onmessage = old.onerror = null;
      try { old.close(); } catch (e) {}
    }
    h.ready = false;
  }
  const sendTo = (h, obj) => {
    if (h && h.ws && h.ws.readyState === 1) { h.ws.send(JSON.stringify(obj)); return true; }
    return false;
  };

  S.user.reconnect = connectUser;
  S.user.onDown = () => { renderMe(); renderStatus(); updateComposer(); };

  function connectUser() {
    if (!CONFIGURED) {
      showBanner("Chat isn't switched on yet. Check back soon!", [], 'info');
      return;
    }
    renderStatus();
    openSock(S.user, `${WS_BASE}/chat/ws/user?uid=${uid}${adminQ()}`, handleUser);
  }

  function connectServer(srv) {
    if (!S.me) return;
    const q = `code=${srv.code}&uid=${uid}${srv.joining ? '&join=1' : ''}${adminQ() || spokesQ()}`;
    openSock(srv, `${WS_BASE}/chat/ws/srv?${q}`, m => handleSrv(srv, m));
    if (isView(srv)) renderStatus();
  }

  function reconnectAll() {
    S.user.retries = 0;
    connectUser();
    for (const srv of S.servers.values()) { srv.retries = 0; srv.problem = null; connectServer(srv); }
  }

  // ---------- best scores from the games' own saves (same website, so this page can read them) ----------
  function readScores() {
    const get = k => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } };
    const s = {};
    const kr = get('krillion.v1');
    if (kr) s.krillion = Math.max(kr.bestClassic || 0, kr.bestDaily || 0, kr.bestInfinite || 0, kr.bestNoillirk || 0);
    const sk = get('skyward.save.v1');
    if (sk) s.skyward = Math.floor(sk.best || 0);
    const im = get('idleminer-fan-v1');
    if (im && im.mine) s.idleminer = Math.floor(im.mine.lifetime || 0);
    const mv = get('mountVeil.save.v1');
    if (mv && Array.isArray(mv.collected)) s.mountveil = mv.collected.length;
    for (const k of Object.keys(s)) if (!(s[k] > 0)) delete s[k];
    return s;
  }
  const sendScores = () => { if (S.me) sendTo(S.user, { t: 'scores', s: readScores() }); };

  // ---------- notifications ----------
  let audio = null;
  function beep() {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const t = audio.currentTime;
      [880, 1320].forEach((f, i) => {
        const o = audio.createOscillator(), g = audio.createGain();
        o.frequency.value = f;
        o.type = 'sine';
        g.gain.setValueAtTime(0.0001, t + i * 0.09);
        g.gain.exponentialRampToValueAtTime(0.12, t + i * 0.09 + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.09 + 0.18);
        o.connect(g).connect(audio.destination);
        o.start(t + i * 0.09);
        o.stop(t + i * 0.09 + 0.2);
      });
    } catch (e) {}
  }
  function notify(title, body, open) {
    if (!S.me || S.me.status === 'dnd') return;
    if (S.notify.sound) beep();
    if (S.notify.desktop && document.visibilityState !== 'visible' && 'Notification' in window && Notification.permission === 'granted') {
      try {
        const n = new Notification(title, { body: body.slice(0, 120), tag: 'games-chat' });
        n.onclick = () => { window.focus(); open(); n.close(); };
      } catch (e) {}
    }
  }
  const msgPreview = m => m.kind === 'text' ? F.plain(m.body) : m.kind === 'image' ? 'sent an image' : m.kind === 'sticker' ? 'sent a sticker' : m.kind === 'invite' ? 'sent a game invite' : m.kind === 'poll' ? 'made a poll' : 'sent a message';

  // ---------- your profile connection ----------
  function handleUser(m) {
    switch (m.t) {
      case 'hello':
        S.user.retries = 0;
        S.user.ready = true;
        S.me = m.me;
        setBlocked(m.blocked);
        setDms(m.dms);
        setFriends(m);
        if (S.banner === 'user') hideBanner();
        if (!S.me) openProfile(true);
        else { syncServers(m.servers); start(); sendScores(); }
        renderAll();
        break;
      case 'me': {
        const first = !S.me;
        S.me = m.me;
        renderMe();
        if (first) { start(); sendScores(); }
        break;
      }
      case 'servers': {
        syncServers(m.list);
        if (m.removed && !m.list.some(s => s.code === m.removed)) {
          const why = { deleted: 'was deleted', expired: 'was deleted after 30 days without anyone using it' };
          if (m.reason && why[m.reason]) toast(`A server ${why[m.reason]}`);
        }
        break;
      }
      case 'dms':
        setDms(m.list);
        renderRail(); renderSide(); renderTitle();
        if (S.view.kind === 'home' && !S.view.dm) renderAll();
        break;
      case 'dm': {
        if (m.conv) S.dms.set(m.pid, m.conv);
        clearTyping('dm:' + m.pid, m.m.mine ? S.me.pid : m.pid);
        const viewing = S.view.kind === 'home' && S.view.dm === m.pid;
        if (viewing) {
          const stick = nearBottom();
          const msg = dmMsg(m.pid, m.m);
          S.list.push(msg);
          appendMsg(msg);
          if (stick || m.m.mine) scrollDown(); else $('newMsgs').hidden = false;
          markRead();
        }
        if (!m.m.mine && (!viewing || document.visibilityState !== 'visible')) {
          const c = S.dms.get(m.pid);
          notify(c ? c.name : 'New message', msgPreview(m.m), () => goHome(m.pid));
        }
        renderRail(); renderSide(); renderTitle();
        break;
      }
      case 'dm-hist':
        if (S.view.kind === 'home' && S.view.dm === m.pid) gotHistory(m.msgs.map(x => dmMsg(m.pid, x)), { more: m.more, before: m.before });
        break;
      case 'dm-edit':
        if (S.view.kind === 'home' && S.view.dm === m.pid) {
          const msg = S.list.find(x => x.mid === m.mid);
          if (msg) { msg.body = m.body; msg.edited = m.edited; replaceMsg(msg); }
        }
        break;
      case 'dm-del':
        if (S.view.kind === 'home' && S.view.dm === m.pid) {
          S.list = S.list.filter(x => x.mid !== m.mid);
          renderLog(true);
        }
        break;
      case 'dm-typing': {
        const c = S.dms.get(m.pid);
        setTyping('dm:' + m.pid, m.pid, c ? c.name : 'Someone');
        break;
      }
      case 'dm-opened':
        if (S.pendingInvite && S.pendingInvite.pid === m.pid) {
          const inv = S.pendingInvite;
          S.pendingInvite = null;
          sendTo(S.user, { t: 'dm-invite', pid: m.pid, game: inv.game, code: inv.code });
          toast('Invite sent');
        }
        goHome(m.pid);
        break;
      case 'friends':
        setFriends(m);
        renderRail(); renderSide(); renderTitle();
        if (S.view.friends) renderFriends();
        break;
      case 'friend-online': {
        const f = S.friends.get(m.pid);
        if (f) { f.online = m.on; if (S.view.friends) renderFriends(); }
        break;
      }
      case 'group-made':
        S.pendingGo = m.code;
        if (!S.servers.has(m.code)) connectServer(newServer(m.code, 'Group', '👥', 'group'));
        else if (S.servers.get(m.code).ready) { S.pendingGo = null; go(m.code); }
        break;
      case 'blocked':
        setBlocked(m.list);
        setDms(m.dms);
        renderAll();
        renderBlocked();
        break;
      case 'notice':
        onNotice(m);
        break;
      case 'refused':
        onRefused(m, null);
        break;
    }
  }

  function setBlocked(list) { S.blocked = new Map((list || []).map(b => [b.pid, b.name])); }
  function setDms(list) { S.dms = new Map((list || []).filter(Boolean).map(c => [c.pid, c])); }
  function setFriends(m) {
    if (m.friends) S.friends = new Map(m.friends.map(f => [f.pid, f]));
    if (m.requests) S.requests = m.requests;
  }

  // Makes the open connections match your list of servers and groups.
  function syncServers(list) {
    S.order = list.map(s => s.code);
    for (const s of list) {
      let srv = S.servers.get(s.code);
      if (!srv) { srv = newServer(s.code, s.name, s.icon, s.kind); connectServer(srv); }
      srv.viewOnly = false;
      srv.kind = s.kind || srv.kind;
      if (!srv.info) { srv.name = s.name; srv.icon = s.icon; }
    }
    for (const [code, srv] of S.servers) {
      if (!S.order.includes(code) && !srv.joining && !srv.viewOnly && S.pendingGo !== code) dropServer(code);
    }
    renderRail();
    renderSide();
    if (S.view.kind === 'home' && !S.view.dm) renderAll();
  }

  function dropServer(code) {
    const srv = S.servers.get(code);
    if (!srv) return;
    closeSock(srv);
    if (S.call && S.call.code === code) endCall();
    S.servers.delete(code);
    for (const k of [...S.typing.keys()]) if (k.startsWith(code + ':')) S.typing.delete(k);
    if (S.view.kind === 'srv' && S.view.code === code) goHome();
    renderRail();
    renderSide();
    renderTitle();
  }

  // ---------- server and group connections ----------
  function handleSrv(srv, m) {
    switch (m.t) {
      case 'hello': {
        srv.retries = 0;
        srv.ready = true;
        srv.problem = null;
        srv.joining = false;
        srv.info = m.srv;
        srv.name = m.srv.name;
        srv.icon = m.srv.icon;
        srv.kind = m.srv.kind || 'server';
        srv.me = m.me;
        srv.channels = m.channels;
        srv.cats = m.cats || [];
        srv.roles = m.roles || [];
        srv.members = new Map(m.members.map(u => [u.pid, u]));
        srv.reads = m.reads || {};
        srv.muted = m.muted || 0;
        srv.images = m.images !== false;
        srv.trivia = m.trivia;
        srv.voice = !!m.voice;
        srv.vc = m.vc || {};
        // Back after the connection dropped: the server took us out of the call, so join again.
        if (S.call && S.call.code === srv.code) {
          const vch = srv.channels.find(c => c.id === S.call.ch && c.voice);
          endCall();
          if (vch && srv.voice) joinVoice(srv, vch);
        }
        renderRail();
        renderSide();
        renderTitle();
        renderVoicePanel();
        if ($('shareDlg').open) renderShare();
        if (S.pendingGo === srv.code) {
          S.pendingGo = null;
          if ($('addDlg').open) $('addDlg').close();
          go(srv.code);
          break;
        }
        if (isView(srv)) {
          if (S.banner === srv.code) hideBanner();
          if (!srv.channels.some(c => c.id === S.view.ch)) S.view.ch = pickChannel(srv);
          renderSide(); renderHead(); renderMembers(); updateComposer();
          requestHistory();
        }
        break;
      }
      case 'channels': {
        srv.channels = m.channels;
        srv.cats = m.cats || srv.cats;
        if (isView(srv)) {
          if (!srv.channels.some(c => c.id === S.view.ch)) go(srv.code);
          else { renderSide(); renderHead(); updateComposer(); }
        }
        renderRail();
        break;
      }
      case 'roles':
        srv.roles = m.roles;
        if (isView(srv)) { renderSide(); renderMembers(); renderHead(); updateComposer(); renderLog(true); }
        if ($('srvDlg').open && isView(srv)) renderRoles();
        break;
      case 'role-made':
        if ($('srvDlg').open) toast('Role made. Give it to people from their name in the member list.');
        break;
      case 'srv':
        srv.info = m.srv; srv.name = m.srv.name; srv.icon = m.srv.icon;
        renderRail(); renderSide();
        if (isView(srv)) renderHead();
        break;
      case 'member': {
        const had = srv.members.get(m.u.pid);
        srv.members.set(m.u.pid, m.u);
        if (S.me && m.u.pid === S.me.pid && srv.me) srv.me.roles = m.u.roles;
        if (isView(srv)) {
          renderMembers();
          // Your own roles changed what you're allowed to do.
          if (S.me && m.u.pid === S.me.pid && (!had || String(had.roles) !== String(m.u.roles))) { renderSide(); renderHead(); updateComposer(); renderLog(true); }
        }
        break;
      }
      case 'presence': {
        const u = srv.members.get(m.pid);
        if (u) { u.online = m.online; if (isView(srv)) renderMembers(); }
        break;
      }
      case 'gone':
        srv.members.delete(m.pid);
        if (isView(srv)) renderMembers();
        break;
      case 'role':
        srv.me.role = m.role;
        if (isView(srv)) { renderSide(); renderHead(); renderMembers(); renderLog(true); updateComposer(); }
        break;
      case 'msg': {
        const msg = m.m;
        const ch = srv.channels.find(c => c.id === msg.ch);
        if (ch) ch.last = Math.max(ch.last || 0, msg.id);
        clearTyping(srv.code + ':' + msg.ch, msg.pid);
        const mine = S.me && msg.pid === S.me.pid;
        if (mine) srv.reads[msg.ch] = Math.max(srv.reads[msg.ch] || 0, msg.id);
        const viewing = isView(srv) && S.view.ch === msg.ch;
        if (viewing && S.atEnd) {
          const stick = nearBottom();
          S.list.push(msg);
          appendMsg(msg);
          if (stick || mine) scrollDown(); else $('newMsgs').hidden = false;
          markRead();
        } else if (viewing && mine) {
          // You sent something while looking at older messages: jump back to the present.
          requestHistory();
        }
        const pings = !mine && (isGroup(srv) ? msg.kind !== 'join' : mentionsMe(msg));
        if (!mine && !viewing && pings) srv.mentions[msg.ch] = (srv.mentions[msg.ch] || 0) + 1;
        if (pings && !S.mutedSrv.has(srv.code) && (!viewing || document.visibilityState !== 'visible')) {
          notify(isGroup(srv) ? srv.name : `${msg.name} in ${srv.name}`, (isGroup(srv) ? msg.name + ': ' : '') + msgPreview(msg), () => go(srv.code, msg.ch));
        }
        renderRail();
        renderSide();
        renderTitle();
        break;
      }
      case 'hist':
        if (isView(srv) && S.view.ch === m.ch) gotHistory(m.msgs, m);
        break;
      case 'edit':
        if (isView(srv)) {
          const msg = S.list.find(x => x.id === m.id);
          if (msg) { msg.body = m.body; msg.edited = m.edited; replaceMsg(msg); }
        }
        break;
      case 'del':
        if (isView(srv)) {
          const gone = new Set(m.ids);
          const before = S.list.length;
          S.list = S.list.filter(x => x.sys || !gone.has(x.id));
          let touched = S.list.length !== before;
          for (const x of S.list) if (x.reply && gone.has(x.reply) && !(x.rp && x.rp.gone)) { x.rp = { gone: true }; touched = true; }
          if (touched) renderLog(true);
          if (S.reply && gone.has(S.reply.id)) setReply(null);
          if (S.editing && gone.has(S.editing.id)) setEditing(null);
        }
        break;
      case 'reacts':
      case 'votes':
      case 'pin':
        if (isView(srv)) {
          const msg = S.list.find(x => x.id === m.id);
          if (msg) {
            if (m.t === 'reacts') msg.r = m.r;
            else if (m.t === 'votes') msg.v = m.v;
            else msg.pinned = m.on;
            replaceMsg(msg);
          }
        }
        break;
      case 'pins':
        if (isView(srv)) renderList('pins', m.msgs);
        break;
      case 'search':
        if (isView(srv)) renderList('search', m.msgs, m.q);
        break;
      case 'lb':
        S.lb = m;
        renderLb();
        break;
      case 'trivia':
        srv.trivia = m.on ? m.ch : null;
        break;
      case 'typing': {
        const u = srv.members.get(m.pid);
        setTyping(srv.code + ':' + m.ch, m.pid, u ? u.name : m.name || 'Someone');
        break;
      }
      case 'sys':
        if (isView(srv) && (S.view.ch === m.ch || !m.ch) && S.atEnd) {
          const stick = nearBottom();
          const x = { sys: true, text: m.text, ts: m.ts };
          S.list.push(x);
          appendMsg(x);
          if (stick) scrollDown();
        }
        break;
      case 'clear':
        if (isView(srv)) { S.list = []; renderLog(); }
        break;
      case 'muted':
        srv.muted = m.until;
        if (isView(srv)) {
          updateComposer();
          notice(m.until ? `You've been muted here until ${fmtTime(m.until)}.` : 'You can talk again.');
        }
        break;
      case 'bans':
        renderSrvBans(m.list);
        break;
      case 'chan-made':
        if (isView(srv)) go(srv.code, m.ch);
        break;
      case 'vc': {
        if (m.users.length) srv.vc[m.ch] = m.users; else delete srv.vc[m.ch];
        if (inCall(srv, m.ch)) {
          const c = S.call;
          if (c.call) {
            // A sound when someone comes into or leaves your call.
            const had = new Set(c.users.map(u => u.sid)), now = new Set(m.users.map(u => u.sid));
            if (m.users.some(u => !had.has(u.sid) && u.sid !== c.sid)) blip(true);
            else if (c.users.some(u => !now.has(u.sid) && u.sid !== c.sid)) blip(false);
            c.call.sync(m.users);
          }
          c.users = m.users;
        }
        renderVoice();
        break;
      }
      case 'vc-joined':
        startCall(srv, m);
        break;
      case 'vc-sig':
        if (S.call && S.call.code === srv.code && S.call.call) S.call.call.signal(m.from, m.data);
        break;
      case 'vc-end':
        if (inCall(srv, m.ch)) {
          endCall();
          blip(false);
          const why = { kicked: 'A moderator disconnected you from voice.', moved: 'You joined the call in another tab.', gone: "You can't be in that voice channel anymore.", off: 'Calls were turned off by the site mods.' }[m.reason];
          if (why) toast(why);
        }
        break;
      case 'voice':
        srv.voice = !!m.on;
        renderVoice();
        break;
      case 'notice':
        if (isView(srv) || /^vc/.test(m.key)) onNotice(m, srv);
        if (/^vc/.test(m.key) && S.call && S.call.code === srv.code && S.call.joining) endCall();
        break;
      case 'refused':
        onRefused(m, srv);
        break;
    }
  }

  // ---------- voice channels and calls (the connections themselves are in voice.js) ----------
  const VC_PREFS = load('chat-vc', { mute: false, deaf: false }); // your mute and deafen, kept between calls
  const VC_SIZE = 6;
  const vcUsers = (srv, chId) => (srv && srv.vc && srv.vc[chId]) || [];
  const inCall = (srv, chId) => !!(srv && S.call && S.call.code === srv.code && (chId == null || S.call.ch === chId));
  const callSrv = () => S.call ? S.servers.get(S.call.code) : null;
  const callUser = sid => S.call ? S.call.users.find(u => u.sid === sid) : null;
  const smOn = u => !!u && u.sm > Date.now();
  // Not heard or seen: people a server mod muted, and people you blocked. "Mute for me" only silences.
  const hiddenInCall = u => !u || smOn(u) || S.blocked.has(u.pid);
  const silenced = sid => { const u = callUser(sid); return hiddenInCall(u) || S.vcMuted.has(u.pid); };
  const viewingVoice = () => { const ch = curChannel(); return !!(ch && ch.voice); };

  // A short rising tone when someone joins your call, a falling one when they leave.
  function blip(up) {
    if (!S.notify.sound) return;
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const t = audio.currentTime, o = audio.createOscillator(), g = audio.createGain();
      o.type = 'sine';
      o.frequency.setValueAtTime(up ? 520 : 700, t);
      o.frequency.exponentialRampToValueAtTime(up ? 780 : 440, t + 0.14);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.08, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
      o.connect(g).connect(audio.destination);
      o.start(t);
      o.stop(t + 0.22);
    } catch (e) {}
  }

  async function joinVoice(srv, ch) {
    if (inCall(srv, ch.id)) return;
    if (!window.ChatVoice || !ChatVoice.supported()) return toast("This browser can't make calls. Try an up-to-date Chrome, Edge, Firefox or Safari.");
    if (!srv.voice) return toast('Calls are turned off right now.');
    if (S.call) leaveVoice(true);
    const c = S.call = { code: srv.code, ch: ch.id, sid: null, call: null, users: [], joining: true, mic: null };
    renderVoice();
    let mic = null;
    try { mic = await ChatVoice.getMic(); }
    catch (e) { toast("Your microphone is blocked or missing, so you can listen but not talk. Allow it from the browser's address bar to talk."); }
    if (S.call !== c) { if (mic) mic.stop(); return; } // left (or switched) while the browser was asking
    c.mic = mic;
    if (!sendTo(srv, { t: 'vc-join', ch: ch.id, mic: !!mic && !VC_PREFS.mute && !VC_PREFS.deaf })) {
      endCall();
      toast('Not connected to the server. Try again in a moment.');
    }
  }

  // The server let us in: connect to everyone already in the channel.
  function startCall(srv, m) {
    const c = S.call;
    if (!c || c.code !== srv.code || c.ch !== m.ch || c.call) { sendTo(srv, { t: 'vc-leave', ch: m.ch }); return; }
    c.joining = false;
    c.sid = m.sid;
    const call = c.call = new ChatVoice.Call({
      sid: m.sid, ice: m.ice, relay: m.relay,
      send: (to, data) => sendTo(srv, { t: 'vc-sig', to, data }),
      onChange: () => renderVoice(),
      onSpeaking: showTalking
    });
    call.silenced = silenced;
    call.onEnded = () => { sendVoiceState(); renderVoice(); }; // the browser's own "Stop sharing"
    call.start(c.mic, m.peers);
    c.mic = null;
    if (VC_PREFS.deaf) call.setDeaf(true);
    if (VC_PREFS.mute || VC_PREFS.deaf) call.setMic(false);
    // Server mutes run out by themselves, so look again every few seconds.
    c.tick = setInterval(() => { call.applyAudioAll(); renderVoice(); }, 5000);
    if (!c.users.length) c.users = vcUsers(srv, c.ch);
    blip(true);
    renderVoice();
  }

  function sendVoiceState() {
    const c = S.call;
    if (!c || !c.call) return;
    const l = c.call.local;
    sendTo(callSrv(), { t: 'vc-state', mic: c.call.micOn, cam: !!l.cam, scr: !!l.scr, deaf: c.call.deaf });
  }

  function leaveVoice(quiet) {
    const c = S.call;
    if (!c) return;
    const srv = callSrv();
    if (srv) sendTo(srv, { t: 'vc-leave', ch: c.ch });
    endCall();
    if (!quiet) blip(false);
  }

  // Hangs up here, without telling the server (it already knows, or will when we leave).
  function endCall() {
    const c = S.call;
    if (!c) return;
    clearInterval(c.tick);
    if (c.call) c.call.leave();
    if (c.mic) c.mic.stop();
    S.call = null;
    S.callFocus = null;
    renderVoice();
  }

  async function voiceButton(what) {
    if (what === 'leave') return leaveVoice();
    const c = S.call;
    if (!c || !c.call) return;
    const call = c.call;
    try {
      if (what === 'mic') {
        if (!call.local.mic) {
          // Listening only so far: ask for the microphone again.
          let mic;
          try { mic = await ChatVoice.getMic(); }
          catch (e) { toast("Your microphone is blocked or missing. Allow it from the browser's address bar, then try again."); return; }
          if (S.call !== c) { mic.stop(); return; }
          call.useMic(mic);
          call.setDeaf(false);
        } else if (call.deaf) {
          call.setDeaf(false);
          call.setMic(true);
        } else {
          call.setMic(!call.micOn);
        }
        VC_PREFS.mute = !call.micOn;
        VC_PREFS.deaf = call.deaf;
      } else if (what === 'deaf') {
        const on = !call.deaf;
        call.setDeaf(on);
        // Deafening mutes you too; undeafening puts your mic back how it was.
        call.setMic(!on && !VC_PREFS.mute);
        VC_PREFS.deaf = on;
      } else if (what === 'cam') {
        await call.setCam(!call.local.cam);
      } else if (what === 'scr') {
        await call.setScreen(!call.local.scr);
        if (call.local.scr) S.callFocus = c.sid + ':scr';
      }
    } catch (e) {
      if (what === 'cam') toast("Couldn't start your camera. Allow it from the browser's address bar, and check no other app is using it.");
      else if (what === 'scr') toast(e && e.name === 'NotAllowedError' ? 'Screen sharing was cancelled.' : "Couldn't share your screen.");
    }
    save('chat-vc', VC_PREFS);
    sendVoiceState();
    renderVoice();
  }
  document.querySelectorAll('[data-vc]').forEach(b => b.addEventListener('click', () => voiceButton(b.dataset.vc)));
  $('vpInfo').addEventListener('click', () => { if (S.call) go(S.call.code, S.call.ch); });

  // Everything that shows calls: the sidebar lists, the voice panel and the call view.
  function renderVoice() {
    const srv = cur();
    if (srv && !isGroup(srv)) renderChannels(srv);
    renderVoicePanel();
    if (viewingVoice()) { renderCallView(); renderHead(); }
  }

  function showTalking(talking) {
    for (const e of document.querySelectorAll('[data-vsid]')) e.classList.toggle('talking', talking.has(e.dataset.vsid));
  }

  // Who's in a voice channel, under it in the sidebar.
  function vcList(srv, ch) {
    const users = inCall(srv, ch.id) && S.call.users.length ? S.call.users : vcUsers(srv, ch.id);
    if (!users.length) return null;
    const talking = S.call && S.call.call ? S.call.call.talking : new Set();
    const box = el('div', 'vc-users');
    for (const u of users) {
      const b = el('button', 'vc-user' + (talking.has(u.sid) ? ' talking' : ''));
      b.dataset.vsid = u.sid;
      b.append(avatarEl(u, 'xs'), el('span', 'nm', u.name));
      if (u.scr) b.append(el('span', 'vc-ico', '🖥️'));
      if (u.cam) b.append(el('span', 'vc-ico', '📷'));
      if (u.deaf) b.append(el('span', 'vc-ico', '🙉'));
      else if (!u.mic || smOn(u)) b.append(el('span', 'vc-ico', '🔇'));
      b.addEventListener('click', e => { e.stopPropagation(); openUserMenu(e.currentTarget, srv.members.get(u.pid) || u); });
      box.append(b);
    }
    return box;
  }

  function renderVoicePanel() {
    const c = S.call;
    $('voicePanel').hidden = !c;
    if (!c) return;
    const srv = callSrv();
    const ch = srv && srv.channels.find(x => x.id === c.ch);
    const call = c.call;
    const waiting = !call || [...call.peers.values()].some(p => p.state !== 'connected');
    const st = $('vpState');
    st.textContent = c.joining ? 'Joining…' : waiting ? 'Connecting…' : 'Voice connected';
    st.classList.toggle('wait', waiting);
    $('vpWhere').textContent = `🔊 ${ch ? ch.name : '…'} / ${srv ? srv.name : ''}`;
    for (const b of document.querySelectorAll('[data-vc]')) {
      const k = b.dataset.vc;
      b.disabled = !call && k !== 'leave';
      if (k === 'mic') {
        const off = !call || !call.micOn;
        b.classList.toggle('off', off);
        b.title = call && !call.local.mic ? 'Turn on your microphone' : off ? 'Unmute' : 'Mute';
      } else if (k === 'deaf') {
        const on = !!call && call.deaf;
        b.classList.toggle('off', on);
        b.title = on ? 'Undeafen' : 'Deafen: hear nobody';
      } else if (k === 'cam') {
        const on = !!call && !!call.local.cam;
        b.classList.toggle('on', on);
        b.title = on ? 'Turn your camera off' : 'Turn your camera on';
      } else if (k === 'scr') {
        const on = !!call && !!call.local.scr;
        b.classList.toggle('on', on);
        b.hidden = !ChatVoice.canShare();
        b.title = on ? 'Stop sharing your screen' : 'Share your screen';
      }
    }
  }

  // The call view: a tile for each person (their camera, or their picture), and one for each
  // screen share. Tiles are kept between redraws so videos keep playing.
  const tiles = new Map(); // key → { el, video, over }
  function clearTiles() { for (const t of tiles.values()) t.el.remove(); tiles.clear(); }

  function renderCallView() {
    const srv = cur(), ch = curChannel();
    if (!srv || !ch) return;
    const c = S.call;
    const mine = inCall(srv, ch.id) && !!c.call;
    $('callBar').hidden = !mine;
    $('callJoin').hidden = mine;
    $('callGrid').hidden = !mine;
    if (!mine) {
      clearTiles();
      const users = vcUsers(srv, ch.id);
      const box = $('callJoin');
      box.replaceChildren(el('div', 'empty-ico', '🔊'), el('h2', '', ch.name));
      if (users.length) {
        const who = el('div', 'who');
        for (const u of users) { const a = avatarEl(u, ''); a.title = u.name; who.append(a); }
        box.append(who, el('p', 'sub', users.length === 1 ? `${users[0].name} is here.` : `${users.length} people are here.`));
      } else {
        box.append(el('p', 'sub', 'Nobody is here yet.'));
      }
      if (inCall(srv, ch.id)) box.append(el('p', '', 'Joining…'));
      else if (!srv.voice) box.append(el('p', 'sub', 'Calls are turned off right now.'));
      else if (users.length >= VC_SIZE && myRole(srv) !== 'admin') box.append(el('p', 'sub', `This call is full (${VC_SIZE} people).`));
      else if (!srv.members.has(S.me && S.me.pid) && myRole(srv) !== 'admin') box.append(el('p', 'sub', 'Only members of this server can join calls.'));
      else {
        const b = el('button', 'btn', S.call ? 'Switch to this call' : 'Join voice');
        b.addEventListener('click', () => joinVoice(srv, ch));
        box.append(b, el('p', 'sub', 'Your microphone turns on when you join. Your camera stays off until you turn it on.'));
      }
      return;
    }

    const call = c.call;
    const users = c.users.length ? c.users : [{ sid: c.sid, pid: S.me.pid, name: S.me.name, color: S.me.color, avatar: S.me.avatar }];
    const want = [];
    for (const u of users) {
      const me = u.sid === c.sid;
      if (me ? call.local.scr : u.scr && !hiddenInCall(u)) want.push({ key: u.sid + ':scr', u, me, scr: true });
    }
    for (const u of users) want.push({ key: u.sid, u, me: u.sid === c.sid, scr: false });
    const keep = new Set(want.map(w => w.key));
    for (const [k, t] of tiles) if (!keep.has(k)) { t.el.remove(); tiles.delete(k); }
    if (S.callFocus && !keep.has(S.callFocus)) S.callFocus = null;

    const grid = $('callGrid');
    for (const w of want) {
      let t = tiles.get(w.key);
      if (!t) {
        t = { el: el('div', 'tile' + (w.scr ? ' screen' : '')), video: document.createElement('video'), over: el('div', 'tile-over') };
        // Pictures only: everyone's sound plays from voice.js.
        t.video.autoplay = true;
        t.video.playsInline = true;
        t.video.muted = true;
        t.el.append(t.video, t.over);
        if (!w.scr) t.el.dataset.vsid = w.u.sid;
        const key = w.key;
        t.el.addEventListener('click', () => { S.callFocus = S.callFocus === key ? null : key; renderCallView(); });
        tiles.set(w.key, t);
      }
      const u = w.u;
      const blockedHere = !w.me && hiddenInCall(u);
      const camOn = w.me ? !!call.local.cam : u.cam;
      const stream = blockedHere ? null : w.scr ? call.video(u.sid, ChatVoice.SCR) : camOn ? call.video(u.sid, ChatVoice.CAM) : null;
      if (t.video.srcObject !== stream) t.video.srcObject = stream;
      t.video.hidden = !stream;
      t.video.classList.toggle('mirror', w.me && !w.scr);
      t.el.classList.toggle('focus', S.callFocus === w.key);
      t.el.classList.toggle('talking', !w.scr && call.talking.has(u.sid));

      const parts = [];
      if (!stream) parts.push(avatarEl(u, 'huge'));
      const name = el('div', 'tile-name');
      const micOff = w.me ? !call.micOn : !u.mic;
      const deaf = w.me ? call.deaf : u.deaf;
      if (!w.scr && deaf) name.append(el('span', '', '🙉'));
      else if (!w.scr && (micOff || smOn(u))) name.append(el('span', '', '🔇'));
      name.append(document.createTextNode(w.scr ? `🖥️ ${w.me ? 'Your' : u.name + "'s"} screen` : u.name + (w.me ? ' (you)' : '')));
      parts.push(name);
      let note = '';
      if (!w.me) {
        const st = call.peerState(u.sid);
        if (S.blocked.has(u.pid)) note = 'Blocked';
        else if (smOn(u)) note = 'Muted by a mod';
        else if (st === 'failed') note = 'Connection problem';
        else if (st !== 'connected') note = 'Connecting…';
        else if (!w.scr && S.vcMuted.has(u.pid)) note = 'Muted for you';
      }
      if (note) parts.push(el('div', 'tile-note', note));
      t.over.replaceChildren(...parts);
    }
    // Put tiles in order, only moving them when it changed (moving a video can pause it).
    const order = want.map(w => tiles.get(w.key).el);
    if (order.some((e, i) => grid.children[i] !== e) || grid.children.length !== order.length) {
      for (const e of order) grid.append(e);
      for (const e of order) { const v = e.querySelector('video'); if (v.srcObject && v.paused) v.play().catch(() => {}); }
    }
    grid.classList.toggle('focused', !!S.callFocus);
    grid.classList.toggle('solo', want.length === 1);
  }

  function pickChannel(srv) {
    const saved = load('chat-ch-' + srv.code, null);
    const list = orderedChannels(srv);
    const ch = list.find(c => c.id === saved);
    return ch && !ch.voice ? saved : (list.find(c => !c.voice) || list[0] || {}).id;
  }

  // Channels in sidebar order: ones without a category first, then each category in turn.
  function orderedChannels(srv) {
    const out = srv.channels.filter(c => !c.cat || !srv.cats.some(k => k.id === c.cat));
    for (const k of srv.cats) out.push(...srv.channels.filter(c => c.cat === k.id));
    return out;
  }

  // ---------- notices and refusals ----------
  function onNotice(m, srv) {
    const texts = {
      slow: () => `Slow down a little. Try again in ${Math.ceil((m.wait || 1000) / 1000)}s.`,
      long: () => 'That message is too long. The limit is 400 characters.',
      dup: () => "You've already said that. Try something new.",
      filter: () => 'That message was blocked by the filter.',
      link: () => "Links aren't allowed in chat.",
      reported: () => 'Thanks. The site mods can see your report.',
      readonly: () => 'Only staff can post in this channel.',
      maxchan: () => 'A server can have at most 15 channels.',
      maxcat: () => 'A server can have at most 8 categories.',
      maxroles: () => 'A server can have at most 15 roles.',
      maxpins: () => 'A channel can have at most 50 pinned messages. Unpin one first.',
      channame: () => m.detail || "That channel name isn't allowed.",
      catname: () => m.detail || "That category name isn't allowed.",
      rolename: () => m.detail || "That role name isn't allowed.",
      srvname: () => m.detail || "That name isn't allowed.",
      poll: () => m.detail || "That poll isn't allowed.",
      roll: () => 'Try /roll, /roll 20 or /roll 2d6 (up to 10 dice with up to 1000 sides).',
      eightball: () => 'Ask the 8-ball a question: /8ball will it rain tomorrow?',
      ask: () => 'Ask Chatbot something: /ask why is the sky blue? (up to 300 characters)',
      askoff: () => 'Chatbot is switched off right now.',
      askwait: () => `Chatbot needs a breather. Ask again in ${Math.ceil((m.wait || 1000) / 1000)}s.`,
      askmine: () => "You've used all your Chatbot questions for today. They come back at midnight UTC.",
      askfull: () => 'Chatbot has answered all it can for today. Try again tomorrow.',
      askerr: () => "Chatbot couldn't answer just now. Try again in a minute (it didn't count against your questions).",
      askimg: () => "Chatbot can't look at images right now. Ask without the image, or try again later.",
      askimgerr: () => "Chatbot couldn't look at that image just now. Try again in a minute (it didn't count against your questions).",
      triviaon: () => "There's already a trivia question going. Answer it, or use /trivia stop.",
      triviastop: () => 'Only whoever asked, or staff, can stop the question.',
      nocmd: () => "That's not a command. " + HELP,
      help: () => HELP,
      nodm: () => "You can't message them. You need to be friends or share a server, and they may have blocked you.",
      youblocked: () => "You've blocked them. Unblock them first (Profile → Blocked people).",
      nofriend: () => "You can't send them a friend request. You need to share a server, and they may have blocked you.",
      friendsfull: () => 'Friend lists can have at most 50 people.',
      friendsent: () => 'Friend request sent.',
      notfriend: () => 'You can only add friends to group DMs.',
      groupfull: () => 'Group DMs can have at most 10 people.',
      groupsize: () => 'Pick 1 to 9 friends for a group DM.',
      toomanygroups: () => 'That would be more than 20 group DMs for someone. They need to leave one first.',
      groupsite: () => 'There are too many group DMs on the site right now. Try again later.',
      vcmember: () => 'Only members of this server can join calls.',
      vcoff: () => 'Calls are turned off right now.',
      vcsetup: () => "Calls aren't set up on the chat server yet, so they can't start.",
      vcfull: () => `That call is full (${m.n || VC_SIZE} people).`,
      muted: () => m.auto
        ? `Whoa, that's a lot of messages. You're muted until ${fmtTime(m.until)}.`
        : `You're muted until ${fmtTime(m.until)}.`
    };
    if (m.key === 'muted') {
      if (srv) srv.muted = m.until; else S.dmMuted = m.until;
      updateComposer();
    }
    if (['filter', 'link', 'long', 'dup', 'slow', 'nocmd', 'roll', 'eightball', 'poll', 'ask', 'askoff', 'askwait', 'askmine', 'askfull'].includes(m.key)) restoreDraft();
    if ($('groupDlg').open && ['notfriend', 'groupfull', 'groupsize', 'toomanygroups', 'groupsite', 'srvname'].includes(m.key)) {
      $('groupErr').textContent = (texts[m.key] || (() => ''))();
      return;
    }
    notice((texts[m.key] || (() => 'Something went wrong.'))());
  }

  function onRefused(m, srv) {
    const retry = h => ({ label: 'Try again', fn: () => { h.retries = 0; h.reconnect(); hideBanner(); } });
    if (!srv) {
      if (m.reason === 'closed') showBanner('Chat is closed right now. Check back later.', [retry(S.user)], '', 'user');
      else if (m.reason === 'banned') { showBanner("You've been banned from chat.", [], '', 'user'); for (const s of S.servers.values()) closeSock(s); }
      else if (m.reason === 'replaced') showBanner('Chat is open in too many tabs, so this one was disconnected.', [{ label: 'Use chat here', fn: () => { hideBanner(); reconnectAll(); } }], 'info', 'user');
      else showBanner('Something went wrong connecting.', [retry(S.user)], '', 'user');
      renderStatus();
      return;
    }
    const name = srv.name && srv.name !== srv.code ? srv.name : isGroup(srv) ? 'That group' : 'That server';
    const wasJoining = srv.joining;
    const drop = text => {
      dropServer(srv.code);
      if (wasJoining && $('addDlg').open) $('joinErr').textContent = text;
      else if (wasJoining) notice(text);
      else toast(text);
    };
    switch (m.reason) {
      case 'noroom': return drop(wasJoining ? 'No server has that code. Check it and try again.' : `${name} doesn't exist anymore.`);
      case 'deleted': return drop(`${name} was deleted.`);
      case 'expired': return drop(`${name} was deleted after 30 days without anyone using it.`);
      case 'notmember': return drop(wasJoining ? 'That code is for a group DM. Ask someone in it to add you.' : `You're not in ${name} anymore.`);
      case 'left': return dropServer(srv.code);
      case 'kicked': return drop(isGroup(srv) ? `You were removed from ${name}.` : `You were kicked from ${name}.` + (m.until ? ` You can rejoin after ${fmtTime(m.until)}.` : ''));
      case 'sbanned': return drop(`You're banned from ${name}.`);
      case 'locked': return drop(`${name} is locked, so nobody new can join right now.`);
      case 'full': return drop(`${name} is full (100 members).`);
      case 'toomany': return drop("You're already in 10 servers. Leave one first.");
      case 'noprofile': return openProfile(true);
      case 'banned':
        showBanner("You've been banned from chat.", [], '', 'user');
        return;
      case 'closed':
        srv.problem = 'Chat is closed right now.';
        if (isView(srv)) showBanner('Chat is closed right now. Check back later.', [retry(srv)], '', srv.code);
        return;
      case 'replaced':
        srv.problem = 'Open in too many tabs.';
        if (isView(srv)) showBanner('This is open in too many tabs, so this one was disconnected.', [{ label: 'Use it here', fn: () => { hideBanner(); srv.retries = 0; connectServer(srv); } }], 'info', srv.code);
        return;
      default:
        if (isView(srv)) showBanner('Something went wrong connecting.', [retry(srv)], '', srv.code);
    }
  }

  // ---------- navigation ----------
  function go(code, ch, around) {
    const srv = S.servers.get(code);
    if (!srv) return goHome();
    S.view = { kind: 'srv', code, ch: ch || (srv.ready ? pickChannel(srv) : load('chat-ch-' + code, null)), dm: null, friends: false };
    if (S.view.ch) save('chat-ch-' + code, S.view.ch);
    save('chat-last', { kind: 'srv', code });
    S.pendingJump = around || null;
    resetView();
    if (srv.ready) requestHistory(around);
    else if (srv.problem) showBanner(srv.problem, [{ label: 'Try again', fn: () => { srv.retries = 0; srv.problem = null; connectServer(srv); hideBanner(); } }], '', code);
  }

  function goHome(dm) {
    S.view = { kind: 'home', code: null, ch: null, dm: dm || null, friends: false };
    save('chat-last', { kind: 'home', dm: dm || null });
    resetView();
    if (dm && !sendTo(S.user, { t: 'dm-hist', pid: dm })) showEmptyLog('Connecting…');
  }

  function goFriends() {
    S.view = { kind: 'home', code: null, ch: null, dm: null, friends: true };
    resetView();
  }

  function resetView() {
    S.list = [];
    S.more = S.newer = false;
    S.atEnd = true;
    S.loadingOlder = S.loadingNewer = false;
    setReply(null);
    setEditing(null);
    hideBanner();
    $('app').classList.remove('drawer');
    $('newMsgs').hidden = true;
    $('presentBar').hidden = true;
    $('notice').hidden = true;
    renderAll();
    if (S.view.kind === 'srv' || S.view.dm) showEmptyLog('Loading…');
  }

  function requestHistory(around) {
    if (!S.view.ch || viewingVoice()) return;
    S.list = [];
    S.more = S.newer = false;
    S.atEnd = true;
    $('presentBar').hidden = true;
    showEmptyLog('Loading…');
    sendTo(cur(), around ? { t: 'hist', ch: S.view.ch, around } : { t: 'hist', ch: S.view.ch });
  }

  function gotHistory(msgs, o) {
    const log = $('log');
    if (o.before) {
      const h = log.scrollHeight, top = log.scrollTop;
      S.list = msgs.concat(S.list);
      S.more = o.more;
      S.loadingOlder = false;
      renderLog();
      log.scrollTop = log.scrollHeight - h + top;
      return;
    }
    if (o.after) {
      const top = log.scrollTop;
      S.list = S.list.concat(msgs);
      S.newer = o.newer;
      S.atEnd = !o.newer;
      S.loadingNewer = false;
      renderLog();
      log.scrollTop = top;
      $('presentBar').hidden = S.atEnd;
      return;
    }
    S.list = msgs;
    S.more = !!o.more;
    S.newer = !!o.newer;
    S.atEnd = !o.newer;
    $('presentBar').hidden = S.atEnd;
    renderLog();
    if (o.around || S.pendingJump) {
      const id = o.around || S.pendingJump;
      S.pendingJump = null;
      requestAnimationFrame(() => flashMsg(id));
    } else {
      scrollDown();
      markRead();
    }
  }

  function loadOlder() {
    if (!S.more || S.loadingOlder) return;
    const oldest = S.list.find(x => !x.sys);
    if (!oldest) return;
    S.loadingOlder = true;
    if (S.view.kind === 'srv') sendTo(cur(), { t: 'hist', ch: S.view.ch, before: oldest.id });
    else sendTo(S.user, { t: 'dm-hist', pid: S.view.dm, before: oldest.id });
  }

  function loadNewer() {
    if (!S.newer || S.loadingNewer || S.view.kind !== 'srv') return;
    const newest = [...S.list].reverse().find(x => !x.sys);
    if (!newest) return;
    S.loadingNewer = true;
    sendTo(cur(), { t: 'hist', ch: S.view.ch, after: newest.id });
  }

  // Marks what's on screen as read, if you can actually see it.
  let readTimer = 0;
  function markRead() {
    clearTimeout(readTimer);
    readTimer = setTimeout(() => {
      if (document.visibilityState !== 'visible' || !nearBottom() || !S.atEnd) return;
      if (S.view.kind === 'srv') {
        const srv = cur(), ch = curChannel();
        if (!srv || !ch) return;
        if (srv.mentions[ch.id]) { srv.mentions[ch.id] = 0; renderRail(); renderTitle(); renderSide(); }
        if ((ch.last || 0) > (srv.reads[ch.id] || 0)) {
          srv.reads[ch.id] = ch.last;
          sendTo(srv, { t: 'read', ch: ch.id, id: ch.last });
          renderRail(); renderSide(); renderTitle();
        }
      } else if (S.view.dm) {
        const c = S.dms.get(S.view.dm);
        if (c && c.unread) {
          c.unread = 0;
          sendTo(S.user, { t: 'dm-read', pid: S.view.dm });
          renderRail(); renderSide(); renderTitle();
        }
      }
    }, 300);
  }

  // ---------- unread counts ----------
  const chUnread = (srv, ch) => (ch.last || 0) > (srv.reads[ch.id] || 0);
  const srvUnread = srv => srv.ready && srv.channels.some(c => chUnread(srv, c));
  const srvMentions = srv => Object.values(srv.mentions).reduce((a, b) => a + b, 0);
  const groups = () => [...S.servers.values()].filter(isGroup);
  const groupUnread = g => srvUnread(g) ? Math.max(1, srvMentions(g)) : 0;
  const homeCount = () => [...S.dms.values()].reduce((a, c) => a + (c.unread || 0), 0) + groups().reduce((a, g) => a + groupUnread(g), 0);
  const incoming = () => S.requests.filter(r => r.dir === 'in').length;

  function mentionsMe(m) {
    if (!S.me) return false;
    if (m.rp && m.rp.pid === S.me.pid) return true;
    if (m.kind !== 'text') return false;
    const tag = '@' + S.me.name.replace(/\s+/g, '').toLowerCase();
    return m.body.toLowerCase().split(/[^\p{L}\p{N}_.@\-]+/u).includes(tag);
  }

  function renderTitle() {
    let n = homeCount() + incoming();
    for (const srv of S.servers.values()) if (!isGroup(srv) && !S.mutedSrv.has(srv.code)) n += srvMentions(srv);
    document.title = (n ? `(${n}) ` : '') + 'Chat';
  }

  // ---------- rendering: rail, sidebar, header, members ----------
  function avatarEl(u, size, presence) {
    const a = el('span', 'av' + (size ? ' ' + size : '') + (u.avatar ? ' emoji' : ''));
    a.style.background = u.color || '#888';
    a.textContent = u.avatar || ((u.name || '?')[0] || '?').toUpperCase();
    if (presence) a.append(el('span', 'dot ' + presence));
    return a;
  }
  // Which dot to show: offline, or the person's chosen status.
  const presenceOf = u => !u.online ? 'off' : (STATUS[u.status] || STATUS.online)[1];

  function badgeFor(srv, u, role) {
    if (role === 'bot' || (u && u.role === 'bot')) return el('span', 'badge bot', 'BOT');
    if ((u && u.role === 'admin') || role === 'admin') return el('span', 'badge admin', 'SITE MOD');
    if ((u && u.role === 'owner') || role === 'owner') return el('span', 'badge owner', isGroup(srv) ? 'GROUP OWNER' : 'OWNER');
    if ((u && u.role === 'spokes') || role === 'spokes') return el('span', 'badge spokes', 'SPOKESPERSON');
    const t = topRole(srv, u);
    if (!t) return null;
    const b = el('span', 'badge role', t.name);
    b.style.background = t.color;
    return b;
  }

  function renderAll() {
    renderRail(); renderSide(); renderHead(); renderMembers(); renderMe(); renderStatus(); updateComposer(); renderTitle(); renderTyping();
    const home = S.view.kind === 'home';
    const welcome = home && !S.view.dm && !S.view.friends && !S.order.length && !S.dms.size && !!S.me;
    $('welcome').hidden = !welcome;
    $('friendsView').hidden = !(home && S.view.friends);
    const voice = viewingVoice();
    $('callView').hidden = !voice;
    $('typing').hidden = voice;
    $('log').hidden = welcome || (home && S.view.friends) || voice;
    if (voice) renderCallView(); else clearTiles();
    renderVoicePanel();
    if (home && S.view.friends) renderFriends();
    else if (home && !S.view.dm && !welcome) {
      showEmptyLog(S.dms.size || groups().length ? 'Pick a conversation on the left.' : "No DMs yet. Click someone's name in a server and choose Message, or add friends.", 'Direct messages');
    }
  }

  function renderRail() {
    const list = $('srvList');
    list.replaceChildren();
    const codes = [...S.order, ...[...S.servers.keys()].filter(c => !S.order.includes(c))];
    for (const code of codes) {
      const srv = S.servers.get(code);
      if (!srv || isGroup(srv)) continue;
      const b = el('button', 'rail-btn' + (isView(srv) ? ' on' : '') + (S.mutedSrv.has(code) ? ' muted' : ''));
      b.title = srv.name + (srv.viewOnly ? (myRole(srv) === 'spokes' ? ' (visiting as Spokesperson)' : ' (viewing as site mod)') : '') + (S.mutedSrv.has(code) ? ' (muted)' : '');
      b.append(el('span', 'ico', srv.icon || (srv.name || '?')[0].toUpperCase()));
      const pip = el('span', 'pip');
      pip.hidden = !srvUnread(srv);
      b.append(pip);
      const n = S.mutedSrv.has(code) ? 0 : srvMentions(srv);
      if (n) b.append(el('span', 'count', n > 99 ? '99+' : String(n)));
      b.addEventListener('click', () => go(code));
      list.append(b);
    }
    const homeOn = S.view.kind === 'home' || isGroup(cur());
    $('homeBtn').classList.toggle('on', homeOn);
    const dn = homeCount() + incoming();
    const c = $('homeBtn').querySelector('.count');
    c.hidden = !dn;
    c.textContent = dn > 99 ? '99+' : String(dn);
  }

  function renderSide() {
    const srv = cur();
    const server = srv && !isGroup(srv);
    $('chanWrap').hidden = !server;
    $('dmWrap').hidden = server;
    $('sideTitle').textContent = server ? srv.name : 'Direct messages';
    $('sideCaret').hidden = !server;
    $('addChanBtn').hidden = !(server && can(srv, P.CHANNELS));
    if (server) renderChannels(srv);
    else renderDmList();
  }

  function chanButton(srv, ch) {
    const b = el('button', 'chan' + (S.view.ch === ch.id ? ' on' : '') + (chUnread(srv, ch) ? ' unread' : ''));
    b.append(el('span', 'hash' + (ch.voice ? ' vc' : ''), ch.voice ? '🔊' : ch.readonly ? '📢' : '#'), el('span', 'nm', ch.name));
    if (ch.private) { const lock = el('span', 'lock', '🔒'); lock.title = 'Private channel'; b.append(lock); }
    const n = srv.mentions[ch.id];
    if (n && !S.mutedSrv.has(srv.code)) b.append(el('span', 'count', String(n)));
    if (can(srv, P.CHANNELS)) {
      const g = el('span', 'gear', '⚙');
      g.title = 'Channel settings';
      g.addEventListener('click', e => { e.stopPropagation(); openChannel(ch); });
      b.append(g);
    }
    // A voice channel: clicking opens the call and joins it.
    b.addEventListener('click', () => {
      go(srv.code, ch.id);
      if (ch.voice && srv.ready && srv.voice && !S.call && vcUsers(srv, ch.id).length < VC_SIZE) joinVoice(srv, ch);
    });
    return b;
  }
  // A channel's button, and for a voice channel, who's in it.
  function chanEls(srv, ch) {
    const b = chanButton(srv, ch);
    const list = ch.voice ? vcList(srv, ch) : null;
    return list ? [b, list] : [b];
  }

  function renderChannels(srv) {
    const nav = $('chanList');
    nav.replaceChildren();
    const loose = srv.channels.filter(c => !c.cat || !srv.cats.some(k => k.id === c.cat));
    for (const ch of loose) nav.append(...chanEls(srv, ch));
    for (const k of srv.cats) {
      const key = srv.code + ':' + k.id;
      const closed = S.collapsed.has(key);
      const inCat = srv.channels.filter(c => c.cat === k.id);
      const head = el('div', 'cat-head' + (closed ? ' closed' : ''));
      const t = el('button', 'cat-toggle');
      t.append(el('span', 'caret', '▾'), el('span', '', k.name));
      t.addEventListener('click', () => {
        if (S.collapsed.has(key)) S.collapsed.delete(key); else S.collapsed.add(key);
        save('chat-collapsed', [...S.collapsed]);
        renderChannels(srv);
      });
      head.append(t);
      if (can(srv, P.CHANNELS)) {
        const add = el('button', 'mini', '＋');
        add.title = 'Create a channel in ' + k.name;
        add.addEventListener('click', () => openChannel(null, k.id));
        const g = el('button', 'mini', '⚙');
        g.title = 'Category settings';
        g.addEventListener('click', () => openCat(k));
        head.append(add, g);
      }
      nav.append(head);
      for (const ch of inCat) {
        // A closed category still shows its open channel and any unread ones.
        if (closed && S.view.ch !== ch.id && !chUnread(srv, ch) && !vcUsers(srv, ch.id).length) continue;
        nav.append(...chanEls(srv, ch));
      }
    }
    if (!srv.channels.length) nav.append(el('p', 'side-hint', srv.ready ? 'No channels you can see.' : 'Connecting…'));
  }

  function renderDmList() {
    $('friendsBtn').classList.toggle('on', !!S.view.friends);
    const rc = $('reqCount');
    rc.hidden = !incoming();
    rc.textContent = String(incoming());
    const nav = $('dmList');
    nav.replaceChildren();
    // Group DMs first, then one-to-one DMs (newest first, as the server sends them).
    const items = [...groups().map(g => ({ g })), ...[...S.dms.values()].map(c => ({ c }))];
    for (const it of items) {
      if (it.g) {
        const g = it.g;
        const b = el('button', 'dm' + (isView(g) ? ' on' : '') + (srvUnread(g) ? ' unread' : ''));
        b.append(el('span', 'av sm emoji group-av', '👥'), el('span', 'nm', g.name));
        const n = groupUnread(g);
        if (n && !S.mutedSrv.has(g.code)) b.append(el('span', 'count', String(n)));
        b.title = g.ready ? `${g.members.size} people` : '';
        b.addEventListener('click', () => go(g.code));
        nav.append(b);
        continue;
      }
      const c = it.c;
      const b = el('button', 'dm' + (S.view.dm === c.pid ? ' on' : '') + (c.unread ? ' unread' : ''));
      const f = S.friends.get(c.pid);
      b.append(avatarEl(c, 'sm', f ? (f.online ? 'on' : 'off') : null), el('span', 'nm', c.name));
      if (c.unread) b.append(el('span', 'count', String(c.unread)));
      const x = el('span', 'x', '✕');
      x.title = 'Close conversation';
      x.addEventListener('click', e => {
        e.stopPropagation();
        sendTo(S.user, { t: 'dm-close', pid: c.pid });
        if (S.view.dm === c.pid) goHome();
      });
      b.append(x);
      b.addEventListener('click', () => goHome(c.pid));
      nav.append(b);
    }
    $('dmHint').hidden = items.length > 0;
  }

  function renderHead() {
    const srv = cur(), ch = curChannel();
    const title = $('title');
    title.replaceChildren();
    const tags = $('headTags');
    tags.replaceChildren();
    if (srv && isGroup(srv)) {
      title.append(el('span', 'hash', '👥'), document.createTextNode(srv.name));
      tags.append(el('span', 'sub', `${srv.members.size} people`));
    } else if (srv) {
      if (ch && ch.voice) {
        title.append(el('span', 'hash', '🔊'), document.createTextNode(ch.name));
        if (ch.private) tags.append(el('span', 'tag', 'Private'));
        const n = (inCall(srv, ch.id) && S.call.users.length ? S.call.users : vcUsers(srv, ch.id)).length;
        tags.append(el('span', 'sub vc-count', `${n} of ${VC_SIZE} in the call`));
      } else if (ch) {
        title.append(el('span', 'hash', ch.readonly ? '📢' : '#'), document.createTextNode(ch.name));
        if (ch.private) tags.append(el('span', 'tag', 'Private'));
        if (ch.slow) tags.append(el('span', 'tag', `Slow mode ${ch.slow}s`));
        if (ch.readonly) tags.append(el('span', 'tag', 'Announcements'));
      } else {
        title.textContent = srv.name;
      }
      if (srv.info && srv.info.locked) tags.append(el('span', 'tag', 'Locked'));
      if (srv.viewOnly) tags.append(el('span', 'tag', myRole(srv) === 'spokes' ? 'Visiting as Spokesperson' : 'Viewing as site mod'));
    } else if (S.view.dm) {
      const c = S.dms.get(S.view.dm);
      title.textContent = c ? '@ ' + c.name : 'Direct message';
    } else {
      title.textContent = S.view.friends ? 'Friends' : 'Direct messages';
    }
    $('chanToolsBtn').hidden = !(srv && ch && !isGroup(srv) && can(srv, P.CHANNELS));
    $('pinsBtn').hidden = !(srv && ch && !ch.voice);
    $('searchBtn').hidden = !srv;
    $('lbBtn').hidden = !srv || isGroup(srv);
    $('membersBtn').hidden = !srv;
    $('app').classList.toggle('home', !srv);
    $('people').hidden = !srv;
    $('memberCount').textContent = srv ? srv.members.size : 0;
  }

  function renderMembers() {
    const srv = cur();
    const box = $('memberList');
    box.replaceChildren();
    if (!srv) return;
    const all = [...srv.members.values()].sort((a, b) => levelOf(srv, b) - levelOf(srv, a) || a.name.localeCompare(b.name));
    const online = all.filter(u => u.online), offline = all.filter(u => !u.online);
    const used = new Set();
    const group = (label, list) => {
      if (!list.length) return;
      box.append(el('div', 'mem-group', `${label} — ${list.length}`));
      for (const u of list) { used.add(u.pid); box.append(memberEl(srv, u)); }
    };
    // People online are grouped under their highest role that's set to "show separately".
    for (const r of srv.roles.filter(r => r.hoist)) {
      group(r.name, online.filter(u => !used.has(u.pid) && (() => { const t = topHoisted(srv, u); return t && t.id === r.id; })()));
    }
    group('Online', online.filter(u => !used.has(u.pid)));
    group('Offline', offline);
    $('memberCount').textContent = srv.members.size;
  }

  function topHoisted(srv, u) {
    let best = null;
    for (const id of u.roles || []) { const r = roleById(srv, id); if (r && r.hoist && (!best || r.pos > best.pos)) best = r; }
    return best;
  }

  function memberEl(srv, u) {
    const b = el('button', 'mem' + (u.online ? '' : ' off'));
    b.append(avatarEl(u, '', presenceOf(u)));
    const text = el('span', 'mem-text');
    const nm = el('span', 'nm', u.name);
    nm.style.color = u.color;
    text.append(nm);
    if (u.online && u.game && GAME_NAMES[u.game]) text.append(el('span', 'mem-sub', '🎮 Playing ' + GAME_NAMES[u.game]));
    else if (u.online && u.status === 'away') text.append(el('span', 'mem-sub', 'Away'));
    else if (u.online && u.status === 'dnd') text.append(el('span', 'mem-sub', 'Do not disturb'));
    b.append(text);
    const badge = badgeFor(srv, u);
    if (badge) b.append(badge);
    if (S.me && u.pid === S.me.pid) b.append(el('span', 'you', 'you'));
    b.addEventListener('click', e => openUserMenu(e.currentTarget, u));
    return b;
  }

  function renderMe() {
    const me = S.me || { name: '…', color: '#66739a', avatar: '' };
    const av = $('meAv');
    av.replaceWith(avatarEl(me, '', S.user.ready ? (STATUS[me.status] || STATUS.online)[1] : 'off'));
    $('meBtn').querySelector('.av').id = 'meAv';
    $('meName').textContent = me.name;
    $('meStatus').textContent = !S.user.ready ? (S.user.ws ? 'Connecting…' : 'Offline') : (STATUS[me.status] || STATUS.online)[0];
  }

  function renderStatus() {
    const s = $('status');
    let text, kind;
    const srv = cur();
    if (srv) {
      if (srv.ready) { text = 'Connected'; kind = 'ok'; }
      else if (srv.ws) { text = 'Connecting…'; kind = 'wait'; }
      else { text = srv.problem ? 'Not connected' : 'Reconnecting…'; kind = srv.problem ? 'bad' : 'wait'; }
    } else if (S.user.ready) { text = 'Connected'; kind = 'ok'; }
    else if (S.user.ws || S.user.timer) { text = 'Connecting…'; kind = 'wait'; }
    else { text = 'Offline'; kind = 'bad'; }
    s.textContent = text;
    s.className = 'status ' + kind;
    renderMe();
  }

  // ---------- friends page ----------
  function personRow(p, buttons, presence) {
    const row = el('div', 'person');
    row.append(avatarEl(p, '', presence));
    const t = el('div', 'person-text');
    const nm = el('b', '', p.name);
    nm.style.color = p.color;
    t.append(nm);
    if (presence) t.append(el('span', 'sub', presence === 'on' ? 'Online' : 'Offline'));
    row.append(t);
    const box = el('div', 'person-btns');
    for (const [label, fn, cls] of buttons) {
      const b = el('button', 'btn ' + (cls || 'ghost'), label);
      b.type = 'button';
      b.addEventListener('click', fn);
      box.append(b);
    }
    row.append(box);
    return row;
  }

  function renderFriends() {
    const reqs = $('reqList');
    reqs.replaceChildren();
    const inReq = S.requests.filter(r => r.dir === 'in'), outReq = S.requests.filter(r => r.dir === 'out');
    if (inReq.length) {
      reqs.append(el('div', 'mem-group', `Friend requests — ${inReq.length}`));
      for (const r of inReq) {
        reqs.append(personRow(r, [
          ['Accept', () => sendTo(S.user, { t: 'friend-accept', pid: r.pid }), ''],
          ['Decline', () => sendTo(S.user, { t: 'friend-remove', pid: r.pid })]
        ]));
      }
    }
    if (outReq.length) {
      reqs.append(el('div', 'mem-group', `Sent — ${outReq.length}`));
      for (const r of outReq) reqs.append(personRow(r, [['Cancel', () => sendTo(S.user, { t: 'friend-remove', pid: r.pid })]]));
    }
    const list = $('friendList');
    list.replaceChildren();
    const friends = [...S.friends.values()].sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
    list.append(el('div', 'mem-group', `Friends — ${friends.length}`));
    if (!friends.length) list.append(el('p', 'sub', 'No friends yet. Click someone\'s name in a server and choose "Add friend".'));
    for (const f of friends) {
      list.append(personRow(f, [
        ['Message', () => startDm(f.pid), ''],
        ['Remove', () => { if (confirm(`Remove ${f.name} from your friends?`)) sendTo(S.user, { t: 'friend-remove', pid: f.pid }); }]
      ], f.online ? 'on' : 'off'));
    }
  }

  // ---------- rendering: messages ----------
  function nearBottom() {
    const log = $('log');
    return log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  }
  function scrollDown() {
    const log = $('log');
    log.scrollTop = log.scrollHeight;
    $('newMsgs').hidden = true;
  }

  function showEmptyLog(text, title) {
    const log = $('log');
    log.replaceChildren();
    const e = el('div', 'empty');
    if (title) e.append(el('b', '', title));
    e.append(document.createTextNode(text));
    log.append(e);
  }

  function emptyText() {
    const srv = cur();
    if (srv && isGroup(srv)) return { title: srv.name, text: 'This is the start of your group DM.' };
    if (srv) {
      const ch = curChannel();
      return { title: ch ? 'Welcome to #' + ch.name : 'Welcome', text: 'This is the start of the channel. Say hi! Type / for commands.' };
    }
    const c = S.dms.get(S.view.dm);
    return { title: c ? c.name : 'Direct message', text: 'This is the start of your conversation.' };
  }

  // Turns a DM from the server into the same shape as a channel message.
  function dmMsg(other, x) {
    const c = S.dms.get(other) || { name: '?', color: '#888' };
    const who = x.mine ? S.me : c;
    return { id: x.id, mid: x.mid, pid: x.mine ? S.me.pid : other, name: who.name, color: who.color, avatar: who.avatar, role: '', kind: x.kind, body: x.body, edited: x.edited, ts: x.ts, dm: true };
  }

  const keyOf = m => m.dm ? 'd' + m.mid : 'm' + m.id;

  function renderLog(keepBottom) {
    const log = $('log');
    const fromBottom = log.scrollHeight - log.scrollTop;
    log.replaceChildren();
    if (S.more) {
      const b = el('button', 'btn ghost more', 'Load older messages');
      b.addEventListener('click', loadOlder);
      log.append(b);
    }
    if (!S.list.length) {
      const t = emptyText();
      const e = el('div', 'empty');
      e.append(el('b', '', t.title), document.createTextNode(t.text));
      log.append(e);
    }
    let prev = null;
    for (const m of S.list) {
      if (!prev || dayKey(prev.ts) !== dayKey(m.ts)) log.append(el('div', 'day', fmtDay(m.ts)));
      log.append(msgEl(m, prev));
      prev = m;
    }
    if (S.newer) {
      const b = el('button', 'btn ghost more', 'Load newer messages');
      b.addEventListener('click', loadNewer);
      log.append(b);
    }
    if (keepBottom) log.scrollTop = log.scrollHeight - fromBottom;
  }

  function appendMsg(m) {
    const log = $('log');
    log.querySelector('.empty')?.remove();
    const prev = S.list[S.list.length - 2] || null;
    if (!prev || dayKey(prev.ts) !== dayKey(m.ts)) log.append(el('div', 'day', fmtDay(m.ts)));
    log.append(msgEl(m, prev));
  }

  function replaceMsg(m) {
    const old = $('log').querySelector(`[data-key="${keyOf(m)}"]`);
    if (!old) return;
    const i = S.list.indexOf(m);
    old.replaceWith(msgEl(m, i > 0 ? S.list[i - 1] : null));
  }

  // The body of a message, by kind.
  function contentEl(m, srv) {
    const d = parse(m.body);
    switch (m.kind) {
      case 'sticker': return stickerEl(m.body);
      case 'image': return imageEl(m.body);
      case 'invite': return inviteEl(m);
      case 'poll': return pollEl(m, srv);
      case 'roll': {
        const box = el('div', 'cmd-card');
        box.append(el('span', 'cmd-ico', '🎲'), el('span', '', `rolled ${d.spec}: `));
        box.append(el('b', '', d.rolls.length > 1 ? `${d.rolls.join(' + ')} = ${d.total}` : String(d.total)));
        return box;
      }
      case 'flip': {
        const box = el('div', 'cmd-card');
        box.append(el('span', 'cmd-ico', '🪙'), el('span', '', 'flipped a coin: '), el('b', '', d.r === 'heads' ? 'Heads' : 'Tails'));
        return box;
      }
      case '8ball': {
        const box = el('div', 'cmd-card col');
        box.append(el('span', 'sub', 'asked the 8-ball: ' + d.q));
        const a = el('div');
        a.append(el('span', 'cmd-ico', '🎱'), el('b', '', d.a));
        box.append(a);
        return box;
      }
      case 'trivia': {
        const box = el('div', 'cmd-card col trivia');
        box.append(el('span', 'sub', `❓ Trivia from ${d.by} · ${d.secs} seconds · type your answer in chat`), el('b', 'trivia-q', d.q));
        return box;
      }
      case 'trivia-win': {
        const box = el('div', 'cmd-card win');
        box.append(el('span', 'cmd-ico', '🎉'), el('b', '', d.name), el('span', '', ` got it! The answer was "${d.a}". ${d.name} has ${d.pts} trivia point${d.pts === 1 ? '' : 's'}.`));
        return box;
      }
      case 'ask': {
        const box = el('div', 'cmd-card col ask');
        box.append(el('span', 'sub', 'AI answer · it can be wrong'));
        const t = el('div', 'text');
        t.append(F.render(m.body));
        box.append(t);
        return box;
      }
      case 'trivia-end': {
        const box = el('div', 'cmd-card');
        box.append(el('span', 'cmd-ico', '⏰'), el('span', '', `Time's up! The answer was `), el('b', '', `"${d.a}"`), el('span', '', '.'));
        return box;
      }
      default: {
        const t = el('div', 'text');
        t.append(F.render(m.body));
        if (m.edited) { const e = el('span', 'edited', '(edited)'); e.title = 'Edited ' + new Date(m.edited).toLocaleString(); t.append(e); }
        return t;
      }
    }
  }

  function inviteEl(m) {
    const [game, code] = m.body.split(':');
    const g = INVITE_GAMES[game];
    const box = el('div', 'invite-card');
    if (!g) { box.textContent = 'Game invite'; return box; }
    const img = el('div', 'invite-thumb');
    img.style.backgroundImage = `url('${g.thumb}')`;
    const t = el('div', 'invite-text');
    t.append(el('span', 'sub', `${m.name} invited you to play`), el('b', '', g.name), el('span', 'sub', `Room ${code}`));
    const join = el('a', 'btn', 'Join');
    join.href = g.url(code);
    join.target = '_blank';
    join.rel = 'noopener';
    box.append(img, t, join);
    return box;
  }

  function pollEl(m, srv) {
    const d = parse(m.body);
    const v = m.v || {};
    const total = Object.values(v).reduce((a, l) => a + l.length, 0);
    const meP = S.me && S.me.pid;
    const box = el('div', 'poll');
    box.append(el('b', 'poll-q', '📊 ' + (d.q || '')));
    (d.o || []).forEach((opt, i) => {
      const n = (v[i] || []).length;
      const pct = total ? Math.round(n * 100 / total) : 0;
      const b = el('button', 'poll-opt' + ((v[i] || []).includes(meP) ? ' mine' : ''));
      b.type = 'button';
      const bar = el('span', 'poll-bar');
      bar.style.width = pct + '%';
      b.append(bar, el('span', 'poll-label', opt), el('span', 'poll-n', total ? `${n} · ${pct}%` : ''));
      b.title = (v[i] || []).map(p => (srv && srv.members.get(p) || {}).name || 'someone').slice(0, 12).join(', ');
      b.addEventListener('click', () => sendTo(srv, { t: 'vote', id: m.id, opt: i }));
      box.append(b);
    });
    box.append(el('span', 'sub', `${total} vote${total === 1 ? '' : 's'} · click to vote, again to take it back`));
    return box;
  }

  function msgEl(m, prev) {
    if (m.sys) return el('div', 'sys', m.text);
    const srv = cur();
    const meP = S.me && S.me.pid;
    const member = srv && srv.members.get(m.pid);
    const who = member || { pid: m.pid, name: m.name, color: m.color, avatar: m.avatar, role: m.role };

    if (m.kind === 'join') {
      const row = el('div', 'msg join');
      row.dataset.key = keyOf(m);
      row.dataset.id = m.id;
      row.append(el('span', 'arrow', '→'));
      const b = el('b', '', m.name);
      b.style.color = m.color;
      b.addEventListener('click', e => openUserMenu(e.currentTarget, who));
      row.append(b, document.createTextNode(isGroup(srv) ? ' joined the group. ' : ' joined the server. Say hi! '), el('span', 'time', fmtTime(m.ts)));
      return row;
    }

    const first = !prev || prev.sys || prev.kind === 'join' || prev.pid !== m.pid || m.ts - prev.ts > 5 * 60e3 || !!m.reply || dayKey(prev.ts) !== dayKey(m.ts);
    const row = el('div', 'msg' + (first ? ' first' : '') + (m.pid === meP ? ' mine' : '') + (m.reply ? ' has-reply' : '') + (m.pinned ? ' pinned' : '') + (m.role === 'bot' ? ' botmsg' : ''));
    if (m.pid !== meP && mentionsMe(m)) row.classList.add('mentioned');
    row.dataset.key = keyOf(m);
    if (m.id) row.dataset.id = m.id;

    if (m.reply) {
      const r = el('div', 'reply-to');
      if (m.rp && !m.rp.gone) {
        const nm = el('b', '', '@' + m.rp.name);
        nm.style.color = m.rp.color;
        r.append(nm, el('span', '', m.rp.kind === 'text' || m.rp.kind === 'ask' ? F.plain(m.rp.body) : m.rp.kind === 'image' ? 'Image' : m.rp.kind === 'sticker' ? 'Sticker' : 'Message'));
        r.addEventListener('click', () => jumpTo(m.reply));
      } else {
        r.append(el('span', '', 'Original message was deleted'));
      }
      row.append(r);
    }

    if (first) {
      const av = avatarEl({ ...who, name: m.name, color: m.color, avatar: m.avatar });
      if (m.role !== 'bot') av.addEventListener('click', e => openUserMenu(e.currentTarget, who));
      row.append(av);
      const head = el('div', 'who');
      const name = el('button', 'name', m.name);
      name.style.color = m.color;
      if (m.role !== 'bot') name.addEventListener('click', e => openUserMenu(e.currentTarget, who));
      head.append(name);
      const badge = m.dm ? null : badgeFor(srv, member, m.role);
      if (badge) head.append(badge);
      const time = el('span', 'time', fmtTime(m.ts));
      time.title = new Date(m.ts).toLocaleString();
      head.append(time);
      if (m.pinned) head.append(el('span', 'pin-mark', '📌'));
      row.append(head);
    } else {
      row.title = fmtTime(m.ts);
      if (m.pinned) row.append(el('span', 'pin-mark side', '📌'));
    }

    row.append(contentEl(m, srv));

    if (m.r && Object.keys(m.r).length) {
      const box = el('div', 'reacts');
      for (const [id, e] of REACTS) {
        const pids = m.r[id];
        if (!pids || !pids.length) continue;
        const b = el('button', 'react' + (pids.includes(meP) ? ' mine' : ''));
        b.append(document.createTextNode(e + ' '), el('b', '', String(pids.length)));
        b.title = pids.map(p => (srv && srv.members.get(p) || {}).name || 'someone').slice(0, 10).join(', ');
        b.addEventListener('click', () => sendTo(srv, { t: 'react', id: m.id, e: id }));
        box.append(b);
      }
      row.append(box);
    }

    const acts = el('div', 'acts');
    const act = (label, title, fn, cls) => {
      const b = el('button', cls || '', label);
      b.title = title;
      b.type = 'button';
      b.addEventListener('click', e => { e.stopPropagation(); fn(e.currentTarget); });
      acts.append(b);
    };
    const mine = m.pid === meP;
    if (!m.dm && srv) {
      act('😀', 'Add reaction', a => openReactMenu(a, m));
      act('↩', 'Reply', () => setReply(m));
      if (isGroup(srv) || can(srv, P.MESSAGES)) act('📌', m.pinned ? 'Unpin' : 'Pin', () => sendTo(srv, { t: m.pinned ? 'unpin' : 'pin', id: m.id }));
    }
    if (mine && m.kind === 'text') act('✏️', 'Edit', () => setEditing(m));
    const canDel = mine || (!m.dm && srv && can(srv, P.MESSAGES) && (m.role === 'bot' || levelOf(srv, meIn(srv)) > levelOf(srv, member || { role: m.role })));
    if (canDel) {
      act('🗑', 'Delete', () => {
        if (!confirm('Delete this message?')) return;
        if (m.dm) sendTo(S.user, { t: 'dm-del', pid: S.view.dm, mid: m.mid });
        else sendTo(srv, { t: 'del', id: m.id });
      }, 'danger');
    }
    if (!mine && m.role !== 'admin' && m.role !== 'bot' && !(srv && isStaff(srv))) {
      act('⚑', 'Report to the site mods', () => {
        if (!confirm(`Report this message from ${m.name} to the site mods?`)) return;
        if (m.dm) sendTo(S.user, { t: 'dm-report', pid: S.view.dm, mid: m.mid });
        else sendTo(srv, { t: 'report', id: m.id });
      });
    }
    if (!mine && m.role !== 'bot') act('⋯', 'More', a => openUserMenu(a, who));
    if (acts.children.length) row.append(acts);
    return row;
  }

  function flashMsg(id) {
    const row = $('log').querySelector(`.msg[data-id="${id}"]`);
    if (!row) return false;
    row.scrollIntoView({ block: 'center' });
    row.classList.remove('flash');
    void row.offsetWidth;
    row.classList.add('flash');
    return true;
  }

  // Scrolls to a message, loading the history around it if it isn't on screen.
  function jumpTo(id, ch) {
    const srv = cur();
    if (ch && srv && ch !== S.view.ch) return go(srv.code, ch, id);
    if (flashMsg(id)) return;
    if (srv) { S.pendingJump = id; requestHistory(id); }
  }

  function stickerEl(id) {
    const s = STICKERS.get(id) || { e: '❓', label: id, bg: '#444' };
    const d = el('div', 'sticker');
    d.style.background = s.bg;
    d.append(el('span', 'e', s.e), el('span', 'l', s.label));
    return d;
  }

  const imgUrl = (code, id) => `${HTTP_BASE}/chat/img/${code}/${id}`;

  function imageEl(id) {
    const b = el('button', 'imgmsg');
    b.type = 'button';
    b.title = 'Click to view full size';
    const img = new Image();
    img.alt = 'Image';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = imgUrl(S.view.code, id);
    const stick = nearBottom();
    img.addEventListener('load', () => { if (S.atEnd && (stick || nearBottom())) scrollDown(); });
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

  // ---------- typing (and the command hint) ----------
  let typingTimer = 0;
  function setTyping(key, pid, name) {
    if (S.me && pid === S.me.pid) return;
    let m = S.typing.get(key);
    if (!m) S.typing.set(key, m = new Map());
    m.set(pid, { name, ts: Date.now() });
    renderTyping();
  }
  function clearTyping(key, pid) {
    const m = S.typing.get(key);
    if (m && m.delete(pid)) renderTyping();
  }
  function renderTyping() {
    clearTimeout(typingTimer);
    const box = $('typing');
    box.replaceChildren();
    if (cur() && $('input').value.startsWith('/')) {
      box.append(el('span', 'hint', HELP));
      return;
    }
    const m = S.typing.get(viewKey());
    if (!m) return;
    const now = Date.now();
    for (const [pid, t] of m) if (now - t.ts > 6000) m.delete(pid);
    const names = [...m.values()].map(t => t.name);
    if (names.length === 1) box.append(el('b', '', names[0]), document.createTextNode(' is typing…'));
    else if (names.length === 2) box.append(el('b', '', names[0]), document.createTextNode(' and '), el('b', '', names[1]), document.createTextNode(' are typing…'));
    else if (names.length > 2) box.append(document.createTextNode('Several people are typing…'));
    if (names.length) typingTimer = setTimeout(renderTyping, 1000);
  }

  // ---------- menus ----------
  const MENUS = ['userMenu', 'srvMenu', 'reactMenu', 'stickers'];
  function closeMenus(except) { for (const id of MENUS) if (id !== except) $(id).hidden = true; }

  function placeMenu(menu, anchor) {
    menu.hidden = false;
    const r = anchor.getBoundingClientRect();
    const w = menu.offsetWidth, h = menu.offsetHeight;
    menu.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left)) + 'px';
    menu.style.top = Math.max(8, r.bottom + h + 8 > innerHeight ? r.top - h - 6 : r.bottom + 6) + 'px';
  }

  function menuItem(menu, label, fn, cls) {
    const b = el('button', 'menu-item' + (cls ? ' ' + cls : ''), label);
    b.type = 'button';
    b.addEventListener('click', () => { menu.hidden = true; fn(); });
    menu.append(b);
    return b;
  }

  // The profile card you get from clicking someone's name.
  function openUserMenu(anchor, u) {
    const menu = $('userMenu');
    menu.replaceChildren();
    const srv = cur();
    const member = (srv && srv.members.get(u.pid)) || null;
    const p = member || u;
    const card = el('div', 'card-head');
    card.append(avatarEl(p, 'big', member ? presenceOf(member) : null));
    const t = el('div', 'card-text');
    const nm = el('b', 'card-name', p.name);
    nm.style.color = p.color;
    t.append(nm);
    const badge = srv && member ? badgeFor(srv, member) : null;
    if (badge) t.append(badge);
    if (member) {
      if (!member.online) t.append(el('span', 'sub', 'Offline'));
      else if (member.game && GAME_NAMES[member.game]) t.append(el('span', 'card-game', '🎮 Playing ' + GAME_NAMES[member.game]));
      else t.append(el('span', 'sub', (STATUS[member.status] || STATUS.online)[0]));
    }
    card.append(t);
    menu.append(card);
    if (member && member.bio) menu.append(el('p', 'card-bio', member.bio));

    // Roles: shown to everyone; editable by people with the Roles permission.
    if (srv && member && !isGroup(srv)) {
      const editable = can(srv, P.ROLES) && member.role !== 'owner' && (u.pid === S.me.pid || outranks(srv, member) || isOwner(srv));
      const mine = levelOf(srv, meIn(srv));
      const list = srv.roles.filter(r => (member.roles || []).includes(r.id) || (editable && (isOwner(srv) || r.pos + 1000 < mine)));
      if (list.length) {
        const box = el('div', 'chip-list');
        for (const r of list) {
          const has = (member.roles || []).includes(r.id);
          const chip = el(editable ? 'button' : 'span', 'chip' + (has ? ' on' : ''));
          const dot = el('span', 'chip-dot');
          dot.style.background = r.color;
          chip.append(dot, document.createTextNode(r.name));
          if (editable && (isOwner(srv) || r.pos + 1000 < mine)) {
            chip.type = 'button';
            chip.title = has ? 'Click to remove this role' : 'Click to give this role';
            chip.addEventListener('click', () => { menu.hidden = true; sendTo(srv, { t: 'role-set', pid: u.pid, id: r.id, on: !has }); });
          }
          box.append(chip);
        }
        menu.append(box);
      }
    }

    menu.append(el('div', 'menu-sep'));
    const me = S.me;
    if (!me || u.pid === me.pid) {
      menuItem(menu, 'Edit your profile', () => openProfile(false));
    } else {
      const blocked = S.blocked.has(u.pid);
      if (!blocked) menuItem(menu, 'Message', () => startDm(u.pid));
      const friend = S.friends.has(u.pid);
      const req = S.requests.find(r => r.pid === u.pid);
      if (!blocked && !friend) {
        if (req && req.dir === 'in') menuItem(menu, 'Accept friend request', () => sendTo(S.user, { t: 'friend-accept', pid: u.pid }));
        else if (req) menuItem(menu, 'Friend request sent', () => {}, 'sub');
        else menuItem(menu, 'Add friend', () => sendTo(S.user, { t: 'friend-req', pid: u.pid }));
      }
      if (srv) menuItem(menu, 'Mention', () => mention(u.name));
      if (S.call && S.call.users.some(x => x.pid === u.pid)) {
        const off = S.vcMuted.has(u.pid);
        menuItem(menu, off ? 'Unmute for me' : 'Mute for me in calls', () => {
          if (off) S.vcMuted.delete(u.pid); else S.vcMuted.add(u.pid);
          save('chat-vc-muted', [...S.vcMuted]);
          if (S.call && S.call.call) S.call.call.applyAudioAll();
          renderVoice();
        });
      }
      menuItem(menu, blocked ? 'Unblock' : 'Block', () => {
        if (blocked) sendTo(S.user, { t: 'unblock', pid: u.pid });
        else if (confirm(`Block ${u.name}? They won't be able to DM you, they're removed from your friends, and your conversation with them is hidden.`)) {
          sendTo(S.user, { t: 'block', pid: u.pid, name: u.name });
          if (S.view.dm === u.pid) goHome();
        }
      });
      const target = member || u;
      const modOk = srv && outranks(srv, target) && (isGroup(srv) ? isOwner(srv) : can(srv, P.MEMBERS));
      if (modOk) {
        menu.append(el('div', 'menu-sep'));
        const ch = S.view.ch;
        menuItem(menu, 'Mute 5 minutes', () => sendTo(srv, { t: 'mute', pid: u.pid, mins: 5, ch }));
        menuItem(menu, 'Mute 1 hour', () => sendTo(srv, { t: 'mute', pid: u.pid, mins: 60, ch }));
        menuItem(menu, 'Unmute', () => sendTo(srv, { t: 'unmute', pid: u.pid, ch }));
        if (!isGroup(srv) && Object.values(srv.vc).some(list => list.some(x => x.pid === u.pid))) {
          menuItem(menu, 'Disconnect from voice', () => sendTo(srv, { t: 'vc-kick', pid: u.pid, ch }));
        }
        if (isGroup(srv)) {
          menuItem(menu, 'Remove from group', () => { if (confirm(`Remove ${u.name} from the group?`)) sendTo(srv, { t: 'kick', pid: u.pid, ch }); }, 'danger');
        } else {
          menuItem(menu, 'Kick from server', () => {
            if (confirm(`Kick ${u.name}? They can rejoin with the code after 10 minutes.`)) sendTo(srv, { t: 'kick', pid: u.pid, ch });
          }, 'danger');
          menuItem(menu, 'Ban from server', () => {
            if (confirm(`Ban ${u.name} from ${srv.name}? They can't rejoin until someone unbans them.`)) sendTo(srv, { t: 'sban', pid: u.pid, ch, purge: confirm('Also delete all of their messages in this server?') });
          }, 'danger');
        }
        if (myRole(srv) === 'admin') {
          menuItem(menu, 'Ban from all of chat (device)', () => {
            if (confirm(`Ban ${u.name} from all of chat? This also deletes their messages.`)) sendTo(srv, { t: 'ban', pid: u.pid, ch });
          }, 'danger');
          menuItem(menu, 'Ban whole network', () => {
            if (confirm(`Ban ${u.name}'s whole network?\n\nEveryone on the same Wi-Fi (for example, their entire school) will be banned too. Only use this if banning the device didn't work.`)) {
              sendTo(srv, { t: 'ban', pid: u.pid, network: true, ch });
            }
          }, 'danger');
        }
      }
    }
    closeMenus('userMenu');
    placeMenu(menu, anchor);
  }

  function openReactMenu(anchor, m) {
    const menu = $('reactMenu');
    menu.replaceChildren();
    for (const [id, e] of REACTS) {
      const b = el('button', '', e);
      b.type = 'button';
      b.addEventListener('click', () => { menu.hidden = true; sendTo(cur(), { t: 'react', id: m.id, e: id }); });
      menu.append(b);
    }
    closeMenus('reactMenu');
    placeMenu(menu, anchor);
  }

  function toggleMute(srv) {
    if (S.mutedSrv.has(srv.code)) { S.mutedSrv.delete(srv.code); toast(`${srv.name} unmuted`); }
    else { S.mutedSrv.add(srv.code); toast(`${srv.name} muted: no sounds, notifications or mention counts`); }
    save('chat-muted', [...S.mutedSrv]);
    renderRail(); renderSide(); renderTitle();
  }

  function openSrvMenu(anchor) {
    const srv = cur();
    if (!srv) return;
    const menu = $('srvMenu');
    menu.replaceChildren();
    if (isGroup(srv)) {
      if (isOwner(srv)) menuItem(menu, 'Rename group', () => {
        const n = prompt('New name for the group:', srv.name);
        if (n && n.trim()) sendTo(srv, { t: 'srv-edit', name: n.trim() });
      });
      menuItem(menu, 'Add a friend', () => openGroupDlg(srv));
      menuItem(menu, S.mutedSrv.has(srv.code) ? 'Unmute group' : 'Mute group', () => toggleMute(srv));
      menu.append(el('div', 'menu-sep'));
      menuItem(menu, 'Leave group', () => { if (confirm(`Leave ${srv.name}?`)) sendTo(srv, { t: 'leave' }); }, 'danger');
    } else {
      menuItem(menu, `Copy server code: ${srv.code}`, async () => {
        try { await navigator.clipboard.writeText(srv.code); toast('Server code copied'); }
        catch (e) { prompt('Copy this server code:', srv.code); }
      });
      menuItem(menu, S.mutedSrv.has(srv.code) ? 'Unmute server' : 'Mute server', () => toggleMute(srv));
      if (isOwner(srv) || can(srv, P.SERVER | P.ROLES | P.MEMBERS)) menuItem(menu, 'Server settings', openSrvSettings);
      if (can(srv, P.CHANNELS)) {
        menuItem(menu, 'Create channel', () => openChannel(null));
        menuItem(menu, 'Create category', () => openCat(null));
      }
      if (!srv.viewOnly && myRole(srv) !== 'owner' && myRole(srv) !== 'admin') {
        menu.append(el('div', 'menu-sep'));
        menuItem(menu, 'Leave server', () => {
          if (confirm(`Leave ${srv.name}? You can rejoin with the code ${srv.code}.`)) sendTo(srv, { t: 'leave' });
        }, 'danger');
      }
      if (srv.viewOnly) menuItem(menu, 'Close (stop viewing)', () => dropServer(srv.code));
    }
    closeMenus('srvMenu');
    placeMenu(menu, anchor);
  }

  function mention(name) {
    const input = $('input');
    const tag = '@' + name.replace(/\s+/g, '') + ' ';
    input.value = (input.value && !input.value.endsWith(' ') ? input.value + ' ' : input.value) + tag;
    input.focus();
    updateCount();
  }

  function startDm(pid) {
    if (S.dms.has(pid)) return goHome(pid);
    if (!sendTo(S.user, { t: 'dm-open', pid })) toast("You're not connected right now");
  }

  // ---------- composer ----------
  function setReply(m) {
    S.reply = m;
    if (m) setEditing(null, true);
    $('replyBar').hidden = !m && !S.editing;
    const t = $('replyText');
    t.replaceChildren();
    if (m) {
      t.append(document.createTextNode('Replying to '), el('b', '', m.name));
      $('input').focus();
    }
  }

  function setEditing(m, quiet) {
    S.editing = m;
    if (m) setReply(null);
    const t = $('replyText');
    if (m) {
      t.replaceChildren(document.createTextNode('Editing your message · Esc to cancel'));
      $('input').value = m.body;
      $('input').focus();
      updateCount();
    } else if (!quiet && !S.reply) {
      t.replaceChildren();
    }
    $('replyBar').hidden = !S.reply && !S.editing;
    updateComposer();
  }

  let draft = '';
  function restoreDraft() {
    const input = $('input');
    if (!input.value && draft) { input.value = draft; updateCount(); }
  }

  let slowTimer = 0;
  function updateComposer() {
    const input = $('input'), btn = $('sendBtn');
    clearTimeout(slowTimer);
    const srv = cur(), ch = curChannel();
    const dm = S.view.kind === 'home' && S.view.dm;
    const voice = !!(ch && ch.voice);
    $('composer').hidden = !(srv || dm) || voice;
    if (!(srv || dm) || voice) { $('replyBar').hidden = true; return; }
    const now = Date.now();
    const connected = srv ? !!(srv.ready && srv.ws && srv.ws.readyState === 1) : !!(S.user.ready && S.user.ws);
    const muted = srv ? srv.muted : S.dmMuted;
    $('imgBtn').hidden = !(srv && srv.images);
    $('pollBtn').hidden = !srv || myRole(srv) === 'spokes';
    for (const id of ['imgBtn', 'pollBtn']) $(id).disabled = !connected || muted > now;
    $('imgBtn').disabled = $('imgBtn').disabled || S.uploading;
    $('imgBtn').classList.toggle('uploading', S.uploading);
    const blocked = !!(srv && ch && ch.readonly && !isStaff(srv));
    if (muted > now) {
      input.disabled = btn.disabled = $('stickerBtn').disabled = true;
      input.placeholder = `You're muted until ${fmtTime(muted)}`;
      slowTimer = setTimeout(updateComposer, Math.min(muted - now + 200, 60000));
      return;
    }
    if (blocked) {
      input.disabled = btn.disabled = $('stickerBtn').disabled = $('imgBtn').disabled = $('pollBtn').disabled = true;
      input.placeholder = `Only staff can post in #${ch.name}`;
      return;
    }
    input.disabled = !connected;
    $('stickerBtn').disabled = !connected || !!S.editing;
    if (srv && isGroup(srv)) input.placeholder = `Message ${srv.name}`;
    else if (srv) input.placeholder = ch ? `Message #${ch.name}` : 'Message';
    else { const c = S.dms.get(S.view.dm); input.placeholder = c ? `Message @${c.name}` : 'Message'; }
    const slow = srv && ch && !isStaff(srv) ? ch.slow : 0;
    const wait = slow && !S.editing ? S.lastSent + slow * 1000 - now : 0;
    if (wait > 0) {
      btn.disabled = true;
      btn.textContent = Math.ceil(wait / 1000) + 's';
      slowTimer = setTimeout(updateComposer, Math.min(wait, 1000));
    } else {
      btn.disabled = !connected;
      btn.textContent = S.editing ? 'Save' : 'Send';
    }
  }

  function updateCount() {
    const n = $('input').value.length;
    const c = $('count');
    c.textContent = n > 320 ? `${n}/400` : '';
    c.className = n >= 400 ? 'over' : '';
  }

  let lastTyping = 0;
  $('composer').addEventListener('submit', e => {
    e.preventDefault();
    const input = $('input');
    const text = input.value.trim();
    if (!text || $('sendBtn').disabled) return;
    let ok;
    if (S.editing) {
      const m = S.editing;
      ok = m.dm ? sendTo(S.user, { t: 'dm-edit', pid: S.view.dm, mid: m.mid, text }) : sendTo(cur(), { t: 'edit', id: m.id, text });
      if (ok) { input.value = ''; setEditing(null); updateCount(); }
      return;
    }
    const pending = S.askImg;
    if (pending && (S.view.kind !== 'srv' || !cur() || pending.code !== cur().code || pending.ch !== S.view.ch)) setAskImg(null);
    else if (pending && ASK_RE.test(text)) { sendImage(pending.blob, text); return; }
    else if (pending) { setAskImg(null); sendImage(pending.blob); }
    if (S.view.kind === 'srv') ok = sendTo(cur(), { t: 'say', ch: S.view.ch, text, reply: S.reply ? S.reply.id : undefined });
    else ok = sendTo(S.user, { t: 'dm-say', pid: S.view.dm, text });
    if (ok) {
      draft = text;
      input.value = '';
      S.lastSent = Date.now();
      lastTyping = 0; // sending clears your "typing…", so the next keystroke shows it again
      setReply(null);
      updateCount();
      updateComposer();
      renderTyping();
      setTimeout(() => { draft = ''; }, 3000);
    }
  });

  $('input').addEventListener('input', () => {
    updateCount();
    renderTyping();
    const now = Date.now();
    const v = $('input').value.trim();
    if (!v || v.startsWith('/') || S.editing || now - lastTyping < 2500) return;
    lastTyping = now;
    if (S.view.kind === 'srv') sendTo(cur(), { t: 'typing', ch: S.view.ch });
    else if (S.view.dm) sendTo(S.user, { t: 'dm-typing', pid: S.view.dm });
  });
  $('input').addEventListener('keydown', e => {
    if (e.key === 'Escape' && (S.editing || S.reply)) {
      if (S.editing) $('input').value = '';
      setEditing(null);
      setReply(null);
      updateCount();
    }
    // Up arrow in an empty box edits your last message, like most chat apps.
    if (e.key === 'ArrowUp' && !$('input').value && !S.editing) {
      const last = [...S.list].reverse().find(m => !m.sys && S.me && m.pid === S.me.pid && m.kind === 'text');
      if (last) { e.preventDefault(); setEditing(last); }
    }
  });
  $('replyX').addEventListener('click', () => {
    if (S.editing) $('input').value = '';
    setEditing(null);
    setReply(null);
    updateCount();
  });

  // Stickers
  const grid = $('stickers');
  for (const s of STICKERS.values()) {
    const b = el('button');
    b.type = 'button';
    b.title = s.label;
    b.append(stickerEl(s.id));
    b.addEventListener('click', () => {
      grid.hidden = true;
      if ($('sendBtn').disabled && !S.editing) return;
      const ok = S.view.kind === 'srv'
        ? sendTo(cur(), { t: 'sticker', ch: S.view.ch, id: s.id, reply: S.reply ? S.reply.id : undefined })
        : sendTo(S.user, { t: 'dm-sticker', pid: S.view.dm, id: s.id });
      if (ok) { S.lastSent = Date.now(); setReply(null); updateComposer(); }
      $('input').focus();
    });
    grid.append(b);
  }
  $('stickerBtn').addEventListener('click', e => {
    e.stopPropagation();
    closeMenus('stickers');
    grid.hidden = !grid.hidden;
  });

  // ---------- polls ----------
  function pollOptInput(v) {
    const i = el('input');
    i.maxLength = 60;
    i.value = v || '';
    i.placeholder = 'Option ' + ($('pollOpts').children.length + 1);
    i.autocomplete = 'off';
    $('pollOpts').append(i);
    return i;
  }
  $('pollBtn').addEventListener('click', () => {
    $('pollQ').value = '';
    $('pollOpts').replaceChildren();
    pollOptInput(); pollOptInput();
    $('pollErr').textContent = '';
    $('pollAdd').hidden = false;
    $('pollDlg').showModal();
    $('pollQ').focus();
  });
  $('pollAdd').addEventListener('click', () => {
    if ($('pollOpts').children.length < 6) pollOptInput().focus();
    $('pollAdd').hidden = $('pollOpts').children.length >= 6;
  });
  $('pollForm').addEventListener('submit', e => {
    e.preventDefault();
    const q = $('pollQ').value.trim();
    const opts = [...$('pollOpts').children].map(i => i.value.trim()).filter(Boolean);
    if (!q) { $('pollErr').textContent = 'Ask a question.'; return; }
    if (opts.length < 2) { $('pollErr').textContent = 'Give at least 2 options.'; return; }
    if (sendTo(cur(), { t: 'poll', ch: S.view.ch, q, opts })) $('pollDlg').close();
  });

  // ---------- pins, search and leaderboards ----------
  function openList(kind) {
    const srv = cur();
    if (!srv) return;
    $('listTitle').textContent = kind === 'pins' ? `📌 Pinned in ${isGroup(srv) ? srv.name : '#' + ((curChannel() || {}).name || '')}` : `🔍 Search ${srv.name}`;
    $('searchForm').hidden = kind !== 'search';
    $('listBody').replaceChildren(el('p', 'sub', kind === 'pins' ? 'Loading…' : 'Type at least 2 letters.'));
    $('listDlg').showModal();
    if (kind === 'pins') sendTo(srv, { t: 'pins', ch: S.view.ch });
    else { $('searchInput').value = ''; $('searchInput').focus(); }
  }
  $('pinsBtn').addEventListener('click', () => openList('pins'));
  $('searchBtn').addEventListener('click', () => openList('search'));
  $('searchForm').addEventListener('submit', e => {
    e.preventDefault();
    const q = $('searchInput').value.trim();
    if (q.length < 2) return;
    $('listBody').replaceChildren(el('p', 'sub', 'Searching…'));
    sendTo(cur(), { t: 'search', q });
  });

  function renderList(kind, msgs, q) {
    if (!$('listDlg').open) return;
    const srv = cur();
    const body = $('listBody');
    body.replaceChildren();
    if (!msgs.length) {
      body.append(el('p', 'sub', kind === 'pins' ? 'Nothing is pinned here yet. Hover over a message and press 📌 to pin it.' : `Nothing found for "${q}".`));
      return;
    }
    for (const m of msgs) {
      const item = el('div', 'list-item');
      item.append(avatarEl(m, 'sm'));
      const t = el('div', 'list-text');
      const head = el('div', 'list-head');
      const nm = el('b', '', m.name);
      nm.style.color = m.color;
      const chName = (srv.channels.find(c => c.id === m.ch) || {}).name;
      head.append(nm, el('span', 'time', (kind === 'search' && chName && !isGroup(srv) ? '#' + chName + ' · ' : '') + fmtDay(m.ts) + ' ' + fmtTime(m.ts)));
      t.append(head, contentEl(m, srv));
      item.append(t);
      const box = el('div', 'list-btns');
      const jump = el('button', 'btn ghost', 'Jump');
      jump.type = 'button';
      jump.addEventListener('click', () => { $('listDlg').close(); jumpTo(m.id, m.ch); });
      box.append(jump);
      if (kind === 'pins' && (isGroup(srv) || can(srv, P.MESSAGES))) {
        const un = el('button', 'btn ghost', 'Unpin');
        un.type = 'button';
        un.addEventListener('click', () => { sendTo(srv, { t: 'unpin', id: m.id }); item.remove(); });
        box.append(un);
      }
      item.append(box);
      body.append(item);
    }
  }

  $('lbBtn').addEventListener('click', () => {
    S.lb = null;
    renderLb();
    $('lbDlg').showModal();
    sendScores();
    setTimeout(() => sendTo(cur(), { t: 'lb' }), 300);
  });
  function renderLb() {
    const tabs = $('lbTabs');
    tabs.replaceChildren();
    for (const [id, name] of BOARDS) {
      const b = el('button', 'tab' + (S.lbTab === id ? ' on' : ''), name);
      b.type = 'button';
      b.addEventListener('click', () => { S.lbTab = id; renderLb(); });
      tabs.append(b);
    }
    const list = $('lbList');
    list.replaceChildren();
    if (!S.lb) { list.append(el('li', 'sub', 'Loading…')); return; }
    const board = BOARDS.find(b => b[0] === S.lbTab);
    const rows = S.lbTab === 'trivia' ? S.lb.trivia : (S.lb.boards[S.lbTab] || []);
    if (!rows.length) {
      list.append(el('li', 'sub', S.lbTab === 'trivia' ? 'No trivia points yet. Type /trivia in a channel to start a question.' : `Nobody here has a ${board[1]} score yet. Play it, then open chat to share your best.`));
      return;
    }
    rows.forEach((r, i) => {
      const li = el('li', 'lb-row' + (S.me && r.pid === S.me.pid ? ' me' : ''));
      li.append(el('span', 'lb-rank', ['🥇', '🥈', '🥉'][i] || String(i + 1)), avatarEl(r, 'sm'));
      const nm = el('b', 'lb-name', r.name);
      nm.style.color = r.color;
      li.append(nm, el('span', 'lb-score', `${fmtNum(r.score)} ${board[2]}`));
      list.append(li);
    });
  }

  // ---------- sending images (servers only) ----------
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

  // An image added while the message starts with /ask waits above the box (S.askImg) and is sent
  // with the question, so Chatbot can look at it. Any other image is sent straight away.
  const ASK_RE = /^\/ask(\s|$)/i;
  function setAskImg(x) {
    if (S.askImg) URL.revokeObjectURL(S.askImg.url);
    S.askImg = x;
    $('askImgBar').hidden = !x;
    if (x) $('askImgThumb').src = x.url;
  }
  $('askImgX').addEventListener('click', () => { setAskImg(null); $('input').focus(); });

  // askText: send this image with that /ask question (the image is already prepared).
  async function sendImage(file, askText) {
    const srv = cur();
    if (!file || !srv) return;
    if (!srv.images) return notice(isGroup(srv) ? "Images can't be sent in group DMs." : 'Images are turned off right now.');
    if (S.uploading) return notice('Hang on, still sending your last image.');
    if (!srv.ready) return notice("You're not connected right now.");
    if (srv.muted > Date.now()) return notice(`You're muted until ${fmtTime(srv.muted)}.`);
    const asking = askText != null;
    const errors = {
      type: 'Only JPG, PNG, GIF or WebP images can be sent.',
      gifbig: 'GIFs need to be under 1 MB.',
      big: 'That image is too big, even after shrinking it.',
      slow: w => `You can send another image in ${Math.ceil((w || 1000) / 1000)}s.`,
      muted: () => `You're muted until ${fmtTime(srv.muted)}.`,
      off: 'Images are turned off right now.',
      readonly: 'Only staff can post in this channel.',
      offline: "You're not connected right now. Try again in a second.",
      banned: "You've been banned from chat.",
      closed: 'Chat is closed right now.',
      noroom: "This server doesn't exist anymore."
    };
    if (!asking && ASK_RE.test($('input').value.trim())) {
      try {
        const blob = await prepareImage(file);
        setAskImg({ blob, url: URL.createObjectURL(blob), code: srv.code, ch: S.view.ch });
        $('input').focus();
      } catch (err) {
        notice(typeof errors[err.message] === 'string' ? errors[err.message] : "Couldn't read that image. Try a different one.");
      }
      return;
    }
    S.uploading = true;
    updateComposer();
    notice(asking ? 'Sending your question to Chatbot…' : 'Sending image…');
    try {
      const blob = asking ? file : await prepareImage(file);
      const ask = asking ? '&ask=' + encodeURIComponent(askText) : '';
      const res = await fetch(`${HTTP_BASE}/chat/img?code=${srv.code}&ch=${S.view.ch}&uid=${uid}${ask}`, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: blob
      });
      let data = {};
      try { data = await res.json(); } catch (e) {}
      if (data.ok) {
        $('notice').hidden = true;
        if (asking) {
          setAskImg(null);
          if ($('input').value.trim() === askText) { $('input').value = ''; updateCount(); renderTyping(); }
        }
      } else {
        if (data.error === 'muted') srv.muted = data.until;
        if (data.error === 'off') srv.images = false;
        const e = errors[data.error];
        if (!e && /^(ask|filter|link)/.test(data.error || '')) onNotice({ t: 'notice', key: data.error, wait: data.wait }, srv);
        else notice(typeof e === 'function' ? e(data.wait) : e || "Couldn't send that image. Try again.");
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
  $('input').addEventListener('paste', e => {
    const item = [...(e.clipboardData ? e.clipboardData.items : [])].find(i => i.kind === 'file' && i.type.startsWith('image/'));
    if (!item || !cur()) return;
    e.preventDefault();
    sendImage(item.getAsFile());
  });
  let dragDepth = 0;
  const hasFile = e => [...(e.dataTransfer ? e.dataTransfer.types : [])].includes('Files');
  $('main').addEventListener('dragenter', e => {
    if (!hasFile(e)) return;
    e.preventDefault();
    dragDepth++;
    const srv = cur();
    if (srv && srv.images && srv.ready) $('dropZone').hidden = false;
  });
  $('main').addEventListener('dragover', e => { if (hasFile(e)) e.preventDefault(); });
  $('main').addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropZone').hidden = true; } });
  $('main').addEventListener('drop', e => {
    if (!hasFile(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $('dropZone').hidden = true;
    sendImage([...e.dataTransfer.files].find(f => f.type.startsWith('image/')) || e.dataTransfer.files[0]);
  });

  const closeLightbox = () => { $('lightbox').hidden = true; $('lightImg').removeAttribute('src'); };
  $('lightbox').addEventListener('click', closeLightbox);

  // ---------- notices, banner, toast ----------
  let noticeTimer = 0;
  function notice(text) {
    const n = $('notice');
    n.textContent = text;
    n.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { n.hidden = true; }, 6000);
  }

  function showBanner(text, actions, kind, owner) {
    S.banner = owner || null;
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
  function hideBanner() { $('banner').hidden = true; S.banner = null; }

  let toastTimer = 0;
  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2800);
  }

  // ---------- HTTP calls ----------
  async function post(path, body) {
    const res = await fetch(HTTP_BASE + path, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) });
    let data = {};
    try { data = await res.json(); } catch (e) {}
    return { ok: res.ok, status: res.status, data };
  }

  function pickGrid(box, items, current, onPick, isColor) {
    box.replaceChildren();
    for (const it of items) {
      const b = el('button', it === current ? 'on' : '');
      b.type = 'button';
      if (isColor) { b.style.background = it; b.title = it; }
      else b.textContent = it || 'Aa';
      if (!isColor && !it) b.title = 'Your first letter';
      b.addEventListener('click', () => {
        for (const x of box.children) x.classList.remove('on');
        b.classList.add('on');
        onPick(it);
      });
      box.append(b);
    }
  }

  // ---------- profile dialog ----------
  const PF = { avatar: '', color: '' };
  function renderPreview() {
    const name = $('nameInput').value.trim() || 'You';
    const av = $('pvAv');
    av.className = 'av big' + (PF.avatar ? ' emoji' : '');
    av.style.background = PF.color;
    av.textContent = PF.avatar || name[0].toUpperCase();
    $('pvName').textContent = name;
    $('pvName').style.color = PF.color;
  }

  function openProfile(first) {
    const dlg = $('profileDlg');
    const me = S.me;
    $('profileTitle').textContent = me ? 'Your profile' : 'Make your profile';
    $('rules').hidden = !!me;
    $('profileCancel').hidden = !me;
    $('accountSec').hidden = !me;
    $('profileOk').textContent = me ? 'Save' : 'Start chatting';
    $('nameInput').value = me ? me.name : load('chat-name', '');
    $('bioInput').value = me ? me.bio || '' : '';
    $('statusSel').value = me ? me.status || 'online' : 'online';
    $('showGame').checked = me ? me.showGame !== false : true;
    $('notifSound').checked = !!S.notify.sound;
    $('notifDesktop').checked = !!S.notify.desktop && 'Notification' in window && Notification.permission === 'granted';
    PF.avatar = me ? me.avatar || '' : EMOJI[Math.floor(Math.random() * EMOJI.length)];
    PF.color = me ? me.color : COLORS[Math.floor(Math.random() * COLORS.length)];
    pickGrid($('avatarGrid'), ['', ...EMOJI], PF.avatar, v => { PF.avatar = v; renderPreview(); });
    pickGrid($('colorGrid'), COLORS, PF.color, v => { PF.color = v; renderPreview(); }, true);
    $('profileErr').textContent = '';
    $('loginErr').textContent = '';
    $('loginCode').value = '';
    $('recCode').textContent = '•••• •••• •••• •••• •••• ••••';
    $('recShow').textContent = 'Show';
    renderBlocked();
    renderPreview();
    if (!dlg.open) dlg.showModal();
    if (first) $('nameInput').focus();
  }
  $('nameInput').addEventListener('input', renderPreview);
  $('profileDlg').addEventListener('cancel', e => { if (!S.me) e.preventDefault(); });
  $('profileCancel').addEventListener('click', () => $('profileDlg').close());
  $('notifSound').addEventListener('change', e => { S.notify.sound = e.target.checked; save('chat-notify', S.notify); if (e.target.checked) beep(); });
  $('notifDesktop').addEventListener('change', async e => {
    if (e.target.checked && 'Notification' in window && Notification.permission !== 'granted') {
      const p = await Notification.requestPermission().catch(() => 'denied');
      if (p !== 'granted') { e.target.checked = false; toast('Notifications are blocked in your browser settings'); }
    } else if (e.target.checked && !('Notification' in window)) {
      e.target.checked = false;
      toast("This browser can't show notifications");
    }
    S.notify.desktop = e.target.checked;
    save('chat-notify', S.notify);
  });
  $('profileForm').addEventListener('submit', async e => {
    e.preventDefault();
    const name = $('nameInput').value.replace(/\s+/g, ' ').trim();
    let err = '';
    if (name.length < 2 || name.length > 20) err = 'Names need 2 to 20 characters.';
    else if (!/^[\p{L}\p{N}][\p{L}\p{N} _.\-]*$/u.test(name)) err = 'Use letters, numbers, spaces, _ . or - only.';
    if (err) { $('profileErr').textContent = err; return; }
    if (!CONFIGURED) { $('profileErr').textContent = "Chat isn't switched on yet."; return; }
    $('profileOk').disabled = true;
    try {
      const { data } = await post('/chat/profile', {
        uid, name, color: PF.color, avatar: PF.avatar,
        bio: $('bioInput').value.trim(), status: $('statusSel').value, showGame: $('showGame').checked
      });
      if (data.me) {
        save('chat-name', name);
        const first = !S.me;
        S.me = data.me;
        $('profileDlg').close();
        renderMe();
        if (first) { start(); sendScores(); }
      } else {
        $('profileErr').textContent = data.detail || (data.error === 'banned' ? "You've been banned from chat." : data.error === 'closed' ? 'Chat is closed right now.' : "Couldn't save. Try again.");
      }
    } catch (err2) {
      $('profileErr').textContent = "Couldn't reach the chat server.";
    }
    $('profileOk').disabled = false;
  });

  const fmtCode = c => c.match(/.{1,4}/g).join('-');
  $('recShow').addEventListener('click', () => {
    const hidden = $('recShow').textContent === 'Show';
    $('recCode').textContent = hidden ? fmtCode(uid) : '•••• •••• •••• •••• •••• ••••';
    $('recShow').textContent = hidden ? 'Hide' : 'Show';
  });
  $('recCopy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(fmtCode(uid)); toast('Recovery code copied. Keep it secret!'); }
    catch (e) { prompt('Your recovery code (keep it secret):', fmtCode(uid)); }
  });
  $('loginForm').addEventListener('submit', e => {
    e.preventDefault();
    const code = $('loginCode').value.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!UID_RE.test(code)) { $('loginErr').textContent = "That doesn't look like a recovery code."; return; }
    if (code === uid) { $('loginErr').textContent = "That's the account you're already using."; return; }
    if (!confirm('Switch to that account on this device? Make sure you have your current recovery code saved first, or you lose this account.')) return;
    save('chat-uid', code);
    location.reload();
  });

  function renderBlocked() {
    const ul = $('blockedList');
    ul.replaceChildren();
    if (!S.blocked.size) { ul.append(el('li', 'none', 'Nobody.')); return; }
    for (const [pid, name] of S.blocked) {
      const li = el('li');
      li.append(el('span', '', name));
      const b = el('button', 'btn ghost', 'Unblock');
      b.type = 'button';
      b.addEventListener('click', () => sendTo(S.user, { t: 'unblock', pid }));
      li.append(b);
      ul.append(li);
    }
  }

  $('meBtn').addEventListener('click', () => { if (S.me || S.user.ready) openProfile(!S.me); });

  // ---------- create / join a server ----------
  let newIcon = '🎮';
  function openAdd(tab) {
    if (!CONFIGURED) return toast("Chat isn't switched on yet");
    if (!S.me) return openProfile(true);
    $('srvName').value = `${S.me.name}'s server`;
    newIcon = EMOJI[Math.floor(Math.random() * EMOJI.length)];
    pickGrid($('iconGrid'), EMOJI, newIcon, v => { newIcon = v; });
    $('createErr').textContent = '';
    $('codeInput').value = '';
    $('joinErr').textContent = '';
    setTab(tab || 'create');
    $('addDlg').showModal();
    (tab === 'join' ? $('codeInput') : $('srvName')).focus();
  }
  function setTab(tab) {
    for (const t of document.querySelectorAll('#addDlg .tab')) t.classList.toggle('on', t.dataset.tab === tab);
    for (const p of document.querySelectorAll('#addDlg [data-pane]')) p.hidden = p.dataset.pane !== tab;
  }
  for (const t of document.querySelectorAll('#addDlg .tab')) t.addEventListener('click', () => setTab(t.dataset.tab));
  $('addSrvBtn').addEventListener('click', () => openAdd('create'));
  for (const b of document.querySelectorAll('[data-add]')) b.addEventListener('click', () => openAdd(b.dataset.add));

  $('createForm').addEventListener('submit', async e => {
    e.preventDefault();
    const name = $('srvName').value.trim();
    if (name.length < 2) { $('createErr').textContent = 'Server names need 2 to 30 characters.'; return; }
    $('createOk').disabled = true;
    try {
      const { data } = await post('/chat/create', { uid, name, icon: newIcon });
      if (data.code) {
        $('addDlg').close();
        if (!S.servers.has(data.code)) connectServer(newServer(data.code, name, newIcon, 'server'));
        S.pendingGo = data.code;
        go(data.code);
        toast(`Server made. Its code is ${data.code}`);
      } else {
        const why = {
          name: data.detail,
          wait: `You just made a server. You can make another in ${data.wait}s.`,
          owned: 'You already own 3 servers. Delete one first (Server settings → Delete server).',
          toomany: "You're already in 10 servers. Leave one first.",
          busy: 'Lots of servers were made on your network lately. Try again later.',
          full: 'There are too many servers right now. Try again later.',
          closed: 'Chat is closed right now.',
          banned: "You've been banned from chat.",
          noprofile: 'Make your profile first.'
        };
        $('createErr').textContent = why[data.error] || "Couldn't make a server. Try again.";
      }
    } catch (err) {
      $('createErr').textContent = "Couldn't reach the chat server. Check your internet connection.";
    }
    $('createOk').disabled = false;
  });

  $('joinForm').addEventListener('submit', e => {
    e.preventDefault();
    const code = $('codeInput').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!CODE_RE.test(code)) { $('joinErr').textContent = 'Codes are 6 letters and numbers, like K7QX2M.'; return; }
    if (S.servers.has(code) && !S.servers.get(code).viewOnly) { $('addDlg').close(); return go(code); }
    $('joinErr').textContent = '';
    const srv = S.servers.get(code) || newServer(code, code, '', 'server');
    srv.joining = true;
    srv.viewOnly = false;
    S.pendingGo = code;
    // The dialog closes once the server says hello; refusals show their reason in it.
    connectServer(srv);
  });

  // ---------- group DMs ----------
  let groupFor = null; // the group a friend is being added to, or null for a new group
  function openGroupDlg(srv) {
    groupFor = srv || null;
    $('groupDlg').querySelector('h2').textContent = srv ? `Add a friend to ${srv.name}` : 'New group DM';
    $('groupName').hidden = !!srv;
    $('groupDlg').querySelector('label[for="groupName"]').hidden = !!srv;
    $('groupName').value = '';
    $('groupErr').textContent = '';
    const pick = $('groupPick');
    pick.replaceChildren();
    const friends = [...S.friends.values()].filter(f => !srv || !srv.members.has(f.pid));
    if (!friends.length) pick.append(el('p', 'sub', srv ? 'All your friends are already in this group.' : 'Add some friends first. Click someone\'s name in a server and choose "Add friend".'));
    for (const f of friends) {
      const chip = el('button', 'chip');
      chip.type = 'button';
      chip.dataset.pid = f.pid;
      chip.append(avatarEl(f, 'xs'), document.createTextNode(f.name));
      chip.addEventListener('click', () => {
        if (srv) for (const c of pick.children) if (c !== chip) c.classList.remove('on');
        chip.classList.toggle('on');
      });
      pick.append(chip);
    }
    $('groupDlg').showModal();
  }
  $('newGroupBtn').addEventListener('click', () => openGroupDlg(null));
  $('newGroupBtn2').addEventListener('click', () => openGroupDlg(null));
  $('groupForm').addEventListener('submit', e => {
    e.preventDefault();
    const pids = [...$('groupPick').querySelectorAll('.chip.on')].map(c => c.dataset.pid);
    if (!pids.length) { $('groupErr').textContent = 'Pick at least one friend.'; return; }
    if (groupFor) {
      sendTo(groupFor, { t: 'group-add', pid: pids[0] });
      $('groupDlg').close();
    } else {
      if (pids.length > 9) { $('groupErr').textContent = 'Group DMs can have at most 10 people.'; return; }
      sendTo(S.user, { t: 'group-new', pids, name: $('groupName').value.trim() });
      $('groupDlg').close();
    }
  });

  // ---------- server settings and roles ----------
  let editIcon = '';
  function openSrvSettings() {
    const srv = cur();
    if (!srv) return;
    const own = isOwner(srv);
    $('srvOwnerSec').hidden = !own;
    $('srvEditName').value = srv.name;
    editIcon = srv.icon;
    pickGrid($('srvIconGrid'), EMOJI, editIcon, v => { editIcon = v; });
    $('srvLocked').checked = !!(srv.info && srv.info.locked);
    $('srvLocked').closest('label').hidden = !can(srv, P.SERVER);
    $('srvDangerSec').hidden = !own;
    $('rolesSec').hidden = !can(srv, P.ROLES);
    $('srvBans').closest('section').hidden = !can(srv, P.MEMBERS);
    renderRoles();
    $('srvBans').replaceChildren(el('li', 'none', 'Loading…'));
    if (can(srv, P.MEMBERS)) sendTo(srv, { t: 'bans' });
    $('srvDlg').showModal();
  }
  $('srvForm').addEventListener('submit', e => {
    e.preventDefault();
    const srv = cur();
    if (!srv) return;
    if (isOwner(srv) && ($('srvEditName').value.trim() !== srv.name || editIcon !== srv.icon)) {
      sendTo(srv, { t: 'srv-edit', name: $('srvEditName').value.trim(), icon: editIcon });
    }
    const locked = $('srvLocked').checked;
    if (can(srv, P.SERVER) && locked !== !!(srv.info && srv.info.locked)) sendTo(srv, { t: 'lock', on: locked });
    $('srvDlg').close();
  });

  function renderRoles() {
    const srv = cur();
    const ul = $('roleList');
    ul.replaceChildren();
    if (!srv) return;
    if (!srv.roles.length) { ul.append(el('li', 'none', 'No roles yet.')); return; }
    const mine = levelOf(srv, meIn(srv));
    for (const r of srv.roles) {
      const li = el('li', 'role-row');
      const dot = el('span', 'chip-dot');
      dot.style.background = r.color;
      const count = [...srv.members.values()].filter(u => (u.roles || []).includes(r.id)).length;
      const name = el('span', 'role-name');
      name.append(dot, document.createTextNode(r.name), el('span', 'sub', ` · ${count} ${count === 1 ? 'person' : 'people'}`));
      li.append(name);
      if (isOwner(srv) || r.pos + 1000 < mine) {
        const box = el('span', 'role-btns');
        for (const [label, title, fn] of [['↑', 'Move up', () => sendTo(srv, { t: 'role-move', id: r.id, dir: -1 })], ['↓', 'Move down', () => sendTo(srv, { t: 'role-move', id: r.id, dir: 1 })], ['Edit', 'Edit role', () => openRole(r)]]) {
          const b = el('button', 'btn ghost', label);
          b.type = 'button';
          b.title = title;
          b.addEventListener('click', fn);
          box.append(b);
        }
        li.append(box);
      }
      ul.append(li);
    }
  }
  $('roleNew').addEventListener('click', () => openRole(null));

  let editingRole = null, roleColor = ROLE_COLORS[6];
  function openRole(r) {
    const srv = cur();
    editingRole = r;
    $('roleDlg').querySelector('h2').textContent = r ? `Edit ${r.name}` : 'New role';
    $('roleName').value = r ? r.name : '';
    roleColor = r ? r.color : ROLE_COLORS[Math.floor(Math.random() * ROLE_COLORS.length)];
    pickGrid($('roleColors'), ROLE_COLORS, ROLE_COLORS.includes(roleColor) ? roleColor : null, v => { roleColor = v; }, true);
    $('roleHoist').checked = r ? r.hoist : true;
    const mine = myPerms(srv);
    for (const cb of $('roleDlg').querySelectorAll('[data-perm]')) {
      const bit = +cb.dataset.perm;
      cb.checked = r ? !!(r.perms & bit) : false;
      cb.disabled = !(mine & bit); // can't hand out what you don't have
    }
    $('roleDel').hidden = !r;
    $('roleDlg').showModal();
    $('roleName').focus();
  }
  $('roleForm').addEventListener('submit', e => {
    e.preventDefault();
    let perms = 0;
    for (const cb of $('roleDlg').querySelectorAll('[data-perm]')) if (cb.checked) perms |= +cb.dataset.perm;
    const body = { name: $('roleName').value.trim() || 'New role', color: roleColor, perms, hoist: $('roleHoist').checked };
    sendTo(cur(), editingRole ? { t: 'role-edit', id: editingRole.id, ...body } : { t: 'role-new', ...body });
    $('roleDlg').close();
  });
  $('roleDel').addEventListener('click', () => {
    if (editingRole && confirm(`Delete the ${editingRole.name} role? Everyone loses it.`)) { sendTo(cur(), { t: 'role-del', id: editingRole.id }); $('roleDlg').close(); }
  });

  function renderSrvBans(list) {
    const ul = $('srvBans');
    ul.replaceChildren();
    if (!list.length) { ul.append(el('li', 'none', 'Nobody.')); return; }
    for (const b of list) {
      const li = el('li');
      li.append(el('span', '', b.name || 'Someone'));
      const u = el('button', 'btn ghost', 'Unban');
      u.type = 'button';
      u.addEventListener('click', () => sendTo(cur(), { t: 'unban', pid: b.pid }));
      li.append(u);
      ul.append(li);
    }
  }
  $('srvDelete').addEventListener('click', () => {
    const srv = cur();
    if (!srv) return;
    const typed = prompt(`This deletes ${srv.name}, every channel and every message, for everyone. It can't be undone.\n\nType the server code (${srv.code}) to confirm:`);
    if (typed && typed.toUpperCase().trim() === srv.code) { sendTo(srv, { t: 'srv-del' }); $('srvDlg').close(); }
  });

  // ---------- channel and category settings ----------
  let editingCh = null;
  function fillCats(sel, current) {
    const srv = cur();
    sel.replaceChildren();
    const none = el('option', '', 'No category');
    none.value = '';
    sel.append(none);
    for (const k of srv.cats) { const o = el('option', '', k.name); o.value = k.id; sel.append(o); }
    sel.value = current ? String(current) : '';
  }
  function openChannel(ch, catId) {
    const srv = cur();
    if (!srv || !can(srv, P.CHANNELS)) return;
    editingCh = ch;
    $('chanDlgTitle').textContent = ch ? `${ch.voice ? '🔊 ' : '#'}${ch.name} settings` : 'Create a channel';
    $('chanName').value = ch ? ch.name : '';
    $('chanMore').hidden = !ch;
    $('chanType').hidden = !!ch;
    $('chanForm').querySelector('input[name="chanType"][value="text"]').checked = true;
    for (const e of $('chanDlg').querySelectorAll('.text-only')) e.hidden = !!(ch && ch.voice);
    $('chanOk').textContent = ch ? 'Save' : 'Create';
    fillCats($('chanCat'), ch ? ch.cat : catId);
    if (ch) {
      $('chanReadonly').checked = ch.readonly;
      $('chanPrivate').checked = ch.private;
      $('chanSlow').value = String(ch.slow || 0);
      $('chanDel').disabled = !ch.voice && srv.channels.filter(c => !c.voice).length <= 1;
      const box = $('chanRoles');
      box.replaceChildren();
      if (!srv.roles.length) box.append(el('span', 'sub', 'Make roles in Server settings first.'));
      for (const r of srv.roles) {
        const chip = el('button', 'chip' + ((ch.roles || []).includes(r.id) ? ' on' : ''));
        chip.type = 'button';
        chip.dataset.role = r.id;
        const dot = el('span', 'chip-dot');
        dot.style.background = r.color;
        chip.append(dot, document.createTextNode(r.name));
        chip.addEventListener('click', () => chip.classList.toggle('on'));
        box.append(chip);
      }
      const sync = () => { box.hidden = !$('chanPrivate').checked; };
      $('chanPrivate').onchange = sync;
      sync();
    }
    $('chanDlg').showModal();
    $('chanName').focus();
  }
  $('chanForm').addEventListener('submit', e => {
    e.preventDefault();
    const srv = cur();
    if (!srv) return;
    const name = $('chanName').value;
    const cat = $('chanCat').value ? +$('chanCat').value : null;
    const voice = $('chanForm').querySelector('input[name="chanType"]:checked').value === 'voice';
    if (!editingCh) sendTo(srv, { t: 'chan-new', name, cat, voice });
    else {
      const ch = editingCh;
      const roles = [...$('chanRoles').querySelectorAll('.chip.on')].map(c => +c.dataset.role);
      sendTo(srv, { t: 'chan-edit', ch: ch.id, name, readonly: !ch.voice && $('chanReadonly').checked, cat, private: $('chanPrivate').checked, roles });
      const slow = +$('chanSlow').value;
      if (!ch.voice && slow !== (ch.slow || 0)) sendTo(srv, { t: 'slow', ch: ch.id, secs: slow });
    }
    $('chanDlg').close();
  });
  $('chanUp').addEventListener('click', () => editingCh && sendTo(cur(), { t: 'chan-move', ch: editingCh.id, dir: -1 }));
  $('chanDown').addEventListener('click', () => editingCh && sendTo(cur(), { t: 'chan-move', ch: editingCh.id, dir: 1 }));
  $('chanClear').addEventListener('click', () => {
    if (editingCh && confirm(`Delete every message in #${editingCh.name}?`)) { sendTo(cur(), { t: 'clear', ch: editingCh.id }); $('chanDlg').close(); }
  });
  $('chanDel').addEventListener('click', () => {
    const what = editingCh && (editingCh.voice ? `the voice channel ${editingCh.name}? Anyone in the call is disconnected.` : `#${editingCh.name} and all its messages?`);
    if (editingCh && confirm(`Delete ${what}`)) { sendTo(cur(), { t: 'chan-del', ch: editingCh.id }); $('chanDlg').close(); }
  });
  $('addChanBtn').addEventListener('click', () => openChannel(null));
  $('chanToolsBtn').addEventListener('click', () => { const ch = curChannel(); if (ch) openChannel(ch); });

  let editingCat = null;
  function openCat(k) {
    editingCat = k;
    $('catTitle').textContent = k ? `${k.name} settings` : 'New category';
    $('catName').value = k ? k.name : '';
    $('catMore').hidden = !k;
    $('catDlg').showModal();
    $('catName').focus();
  }
  $('catForm').addEventListener('submit', e => {
    e.preventDefault();
    const name = $('catName').value.trim();
    if (!name) return;
    sendTo(cur(), editingCat ? { t: 'cat-edit', id: editingCat.id, name } : { t: 'cat-new', name });
    $('catDlg').close();
  });
  $('catUp').addEventListener('click', () => editingCat && sendTo(cur(), { t: 'cat-move', id: editingCat.id, dir: -1 }));
  $('catDown').addEventListener('click', () => editingCat && sendTo(cur(), { t: 'cat-move', id: editingCat.id, dir: 1 }));
  $('catDel').addEventListener('click', () => {
    if (editingCat && confirm(`Delete the ${editingCat.name} category? Its channels stay, without a category.`)) { sendTo(cur(), { t: 'cat-del', id: editingCat.id }); $('catDlg').close(); }
  });

  // ---------- sharing a game invite (from a game's "Share to chat" button) ----------
  const shareParam = (() => {
    const v = new URLSearchParams(location.search).get('share') || '';
    const [game, code] = v.split(':');
    return INVITE_GAMES[game] && /^\d{6}$/.test(code || '') ? { game, code } : null;
  })();

  function finishShare() {
    $('shareDlg').close();
    const url = new URL(location.href);
    url.searchParams.delete('share');
    history.replaceState(null, '', url);
  }

  function renderShare() {
    const box = $('shareList');
    box.replaceChildren();
    const inv = shareParam;
    $('shareTitle').textContent = `Invite people to ${INVITE_GAMES[inv.game].name} (room ${inv.code})`;
    const row = (icon, label, sub, fn) => {
      const b = el('button', 'share-row');
      b.type = 'button';
      b.append(el('span', 'share-ico', icon));
      const t = el('span', 'share-text');
      t.append(el('b', '', label));
      if (sub) t.append(el('span', 'sub', sub));
      b.append(t);
      b.addEventListener('click', fn);
      box.append(b);
    };
    let any = false;
    for (const code of S.order) {
      const srv = S.servers.get(code);
      if (!srv || !srv.ready) continue;
      const post = orderedChannels(srv).filter(c => !c.readonly || isStaff(srv));
      for (const ch of isGroup(srv) ? post.slice(0, 1) : post) {
        any = true;
        row(isGroup(srv) ? '👥' : srv.icon || '#', isGroup(srv) ? srv.name : `${srv.name} · #${ch.name}`, isGroup(srv) ? 'Group DM' : '', () => {
          if (sendTo(srv, { t: 'invite', ch: ch.id, game: inv.game, code: inv.code })) { toast('Invite sent'); finishShare(); go(srv.code, ch.id); }
        });
      }
    }
    const people = new Map();
    for (const c of S.dms.values()) people.set(c.pid, c);
    for (const f of S.friends.values()) if (!people.has(f.pid)) people.set(f.pid, f);
    for (const p of people.values()) {
      any = true;
      row(p.avatar || '💬', p.name, 'Direct message', () => {
        if (S.dms.has(p.pid)) {
          if (sendTo(S.user, { t: 'dm-invite', pid: p.pid, game: inv.game, code: inv.code })) { toast('Invite sent'); finishShare(); goHome(p.pid); }
        } else {
          S.pendingInvite = { pid: p.pid, ...inv };
          sendTo(S.user, { t: 'dm-open', pid: p.pid });
          finishShare();
        }
      });
    }
    if (!any) box.append(el('p', 'sub', S.order.length ? 'Loading your servers…' : 'Join or create a server first, or add some friends.'));
  }

  // ---------- header and general buttons ----------
  $('homeBtn').addEventListener('click', () => goHome(S.view.kind === 'home' ? S.view.dm : null));
  $('friendsBtn').addEventListener('click', goFriends);
  $('srvMenuBtn').addEventListener('click', e => { e.stopPropagation(); const srv = cur(); if (srv && !isGroup(srv)) openSrvMenu($('srvMenuBtn')); });
  $('title').addEventListener('click', e => { const srv = cur(); if (srv && isGroup(srv)) { e.stopPropagation(); openSrvMenu($('title')); } });
  $('membersBtn').addEventListener('click', () => $('app').classList.toggle('no-people'));
  $('drawerBtn').addEventListener('click', () => $('app').classList.toggle('drawer'));
  $('scrim').addEventListener('click', () => $('app').classList.remove('drawer'));
  $('newMsgs').addEventListener('click', () => { scrollDown(); markRead(); });
  $('presentBar').addEventListener('click', () => requestHistory());
  $('log').addEventListener('scroll', () => {
    if (nearBottom()) {
      $('newMsgs').hidden = true;
      if (S.newer) loadNewer(); else markRead();
    }
    if ($('log').scrollTop < 60) loadOlder();
  });
  for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => b.closest('dialog').close());

  document.addEventListener('click', e => {
    if (!e.target.closest('.menu') && !e.target.closest('[aria-haspopup]') && !e.target.closest('.acts') && !e.target.closest('.name') && !e.target.closest('.mem') && !e.target.closest('.av') && !e.target.closest('.join b') && !e.target.closest('#title')) closeMenus();
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    closeMenus();
    if (!$('lightbox').hidden) closeLightbox();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    markRead();
    sendScores();
    // Phones drop connections in the background; reconnect straight away when you come back.
    if (!S.user.ws && !S.user.refused) { S.user.retries = 0; connectUser(); }
    for (const srv of S.servers.values()) if (!srv.ws && !srv.refused) { srv.retries = 0; connectServer(srv); }
  });
  addEventListener('focus', markRead);

  // ---------- site mod tools ----------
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

  // Opens any server as a site mod (or Spokesperson), without joining it.
  function modOpen(code, dlg = 'modDlg') {
    $(dlg).close();
    let srv = S.servers.get(code);
    if (!srv) { srv = newServer(code, code, '', 'server'); srv.viewOnly = true; connectServer(srv); }
    S.pendingGo = srv.ready ? null : code;
    go(code);
  }

  function emptyRow(tbody, text, cols) {
    const tr = el('tr', 'none'); const td = el('td', '', text); td.colSpan = cols; tr.append(td); tbody.append(tr);
  }

  function reportText(r) {
    const d = parse(r.body);
    if (r.kind === 'poll') return `[poll] ${d.q || ''} · ${(d.o || []).join(' / ')}`;
    if (r.kind === 'sticker') return `[sticker: ${r.body}]`;
    if (r.kind === 'invite') return `[game invite: ${r.body}]`;
    if (r.kind === '8ball') return `[8-ball] ${d.q || ''}`;
    return r.body;
  }

  // Messages from the feedback box (site.js), newest first. null means they couldn't be loaded.
  const FB_QS = { games: 'Games to add', site: 'Site ideas', add: 'Ideas for the game', bug: 'Bug', other: 'Other' };
  function renderFeedback(list) {
    const body = $('modFeedback');
    body.replaceChildren();
    $('modFbCount').textContent = list ? `· ${list.length}` : '';
    $('modFbClear').hidden = !(list && list.length);
    $('modFbClear').onclick = () => { if (confirm('Delete all feedback? This can\'t be undone.')) refreshMod('fbclear'); };
    if (!list) return emptyRow(body, "Couldn't load feedback. Try Refresh.", 5);
    if (!list.length) return emptyRow(body, 'No feedback yet.', 5);
    for (const f of list) {
      const folder = (f.path.match(/\/([a-z0-9-]+)\/$/) || [])[1];
      const page = GAME_NAMES[folder] || (folder === 'games' || f.path === '/' ? 'Main page' : f.path);
      const tr = el('tr');
      const text = el('td', 'rtext', f.text);
      if (f.rating) text.prepend(el('span', 'fb-stars', '★'.repeat(f.rating) + '☆'.repeat(5 - f.rating) + ' '));
      const when = el('td', '', fmtAgo(f.ts));
      when.title = new Date(f.ts).toLocaleString();
      const td = el('td');
      const del = el('button', 'btn ghost', 'Delete');
      del.addEventListener('click', () => refreshMod('fbdel', { id: f.id }));
      td.append(del);
      tr.append(when, el('td', '', page), el('td', '', FB_QS[f.q] || f.q), text, td);
      body.append(tr);
    }
  }

  function renderMod(st) {
    $('modState').textContent = st.enabled ? 'on' : 'off';
    const tog = $('modToggle');
    tog.textContent = st.enabled ? 'Turn chat off' : 'Turn chat on';
    tog.className = 'btn' + (st.enabled ? ' danger' : '');
    tog.onclick = () => {
      if (st.enabled && !confirm('Turn off chat for everyone? Every server disconnects until you turn it back on.')) return;
      refreshMod('enable', { on: !st.enabled });
    };
    $('modImgState').textContent = st.images ? 'on' : 'off';
    const itog = $('modImgToggle');
    itog.textContent = st.images ? 'Turn images off' : 'Turn images on';
    itog.onclick = () => refreshMod('images', { on: !st.images });
    $('modAskState').textContent = st.ask ? 'on' : 'off';
    $('modAskUse').textContent = `${st.asks || 0} of ${st.askMax || 0} answers used today (resets at midnight UTC).`;
    const atog = $('modAskToggle');
    atog.textContent = st.ask ? 'Turn Chatbot off' : 'Turn Chatbot on';
    atog.onclick = () => refreshMod('ask', { on: !st.ask });
    $('modVoiceState').textContent = st.voice ? 'on' : 'off';
    $('modVoiceNote').textContent = !st.voiceReady
      ? "Not set up: calls need the TURN_KEY_ID and TURN_KEY_API_TOKEN secrets (see counter/README.md)."
      : 'Turning them off ends every call. Calls go through a relay, so nobody sees anyone\'s IP address.';
    const vtog = $('modVoiceToggle');
    vtog.textContent = st.voice ? 'Turn calls off' : 'Turn calls on';
    vtog.onclick = () => refreshMod('voice', { on: !st.voice });

    const srvName = code => { const s = st.servers.find(x => x.code === code); return s ? s.name : code; };
    renderFeedback(st.feedback);
    const reps = $('modReports');
    reps.replaceChildren();
    $('modReportCount').textContent = `· ${st.reports.length}`;
    if (!st.reports.length) emptyRow(reps, 'Nothing reported.', 5);
    for (const r of st.reports) {
      const tr = el('tr');
      const what = el('td', 'rtext');
      if (r.kind === 'image' && r.srv !== 'dm') {
        const a = el('a');
        a.href = imgUrl(r.srv, r.body);
        a.target = '_blank';
        a.rel = 'noopener';
        const im = new Image();
        im.className = 'thumb';
        im.alt = 'Reported image';
        im.src = a.href;
        a.append(im);
        what.append(a);
      } else what.textContent = reportText(r);
      const isServer = r.srv !== 'dm' && st.servers.some(x => x.code === r.srv);
      const where = r.srv === 'dm' ? (r.ch || 'DM') : isServer ? `${srvName(r.srv)}${r.ch ? ' #' + r.ch : ''}` : (r.ch || 'Group DM');
      tr.append(el('td', '', r.name || '?'), what, el('td', '', where), el('td', '', String(r.n)));
      const td = el('td');
      if (r.srv !== 'dm') {
        if (isServer) {
          const open = el('button', 'btn ghost', 'Open');
          open.addEventListener('click', () => modOpen(r.srv));
          td.append(open);
        }
        const del = el('button', 'btn danger', 'Delete');
        del.addEventListener('click', () => refreshMod('delmsg', { rid: r.rid }));
        td.append(del);
      }
      if (r.pid) {
        const ban = el('button', 'btn danger', 'Ban');
        ban.title = 'Ban this person from all of chat (device ban)';
        ban.addEventListener('click', () => { if (confirm(`Ban ${r.name || 'this person'} from all of chat?`)) refreshMod('banpid', { rid: r.rid }); });
        td.append(ban);
      }
      const ok = el('button', 'btn ghost', 'Dismiss');
      ok.title = "It's fine; remove the report";
      ok.addEventListener('click', () => refreshMod('dismiss', { rid: r.rid }));
      td.append(ok);
      tr.append(td);
      reps.append(tr);
    }

    const srvs = $('modServers');
    srvs.replaceChildren();
    $('modSrvCount').textContent = `· ${st.servers.length} (plus ${st.groups || 0} group DMs)`;
    if (!st.servers.length) emptyRow(srvs, 'No servers yet.', 6);
    for (const s of st.servers) {
      const tr = el('tr');
      tr.append(el('td', '', s.name), el('td', 'code', s.code), el('td', '', String(s.members)), el('td', '', String(s.online)), el('td', '', fmtAgo(s.active)));
      const td = el('td');
      const open = el('button', 'btn ghost', 'Open');
      open.addEventListener('click', () => modOpen(s.code));
      const clear = el('button', 'btn ghost', 'Clear');
      clear.addEventListener('click', () => { if (confirm(`Delete every message in ${s.name}?`)) refreshMod('clear', { code: s.code }); });
      const del = el('button', 'btn danger', 'Delete');
      del.addEventListener('click', () => { if (confirm(`Delete ${s.name} (${s.code})? Everyone in it loses it.`)) refreshMod('delete', { code: s.code }); });
      td.append(open, clear, del);
      tr.append(td);
      srvs.append(tr);
    }

    const bans = $('modBans');
    bans.replaceChildren();
    $('modBanCount').textContent = `· ${st.bans.length}`;
    if (!st.bans.length) emptyRow(bans, 'Nobody is banned.', 4);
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
      reconnectAll(); // rejoin everything as a site mod
    } catch (err) {
      $('modErr').textContent = "Couldn't reach the chat server.";
    }
  });
  $('modRefresh').addEventListener('click', () => refreshMod());
  $('modLock').addEventListener('click', () => {
    ssave('chat-admin', S.adminKey = null);
    $('modDlg').close();
    toast('Admin key forgotten');
    if (!S.spokesKey) for (const [code, srv] of S.servers) if (srv.viewOnly) dropServer(code);
    reconnectAll();
  });

  // ---------- Spokesperson panel ----------
  // Its own key and its own panel: a list of servers to open and post in. Nothing else.
  function openSpokes() {
    $('spokesErr').textContent = '';
    $('spokesDlg').showModal();
    if (S.spokesKey) { $('spokesLogin').hidden = true; $('spokesPanel').hidden = false; refreshSpokes(); }
    else { $('spokesLogin').hidden = false; $('spokesPanel').hidden = true; $('spokesKey').value = ''; $('spokesKey').focus(); }
  }

  async function refreshSpokes() {
    try {
      const { ok, data } = await post('/chat/spokes', { key: S.spokesKey });
      if (ok) return renderSpokes(data);
      if (data.error === 'key') {
        ssave('chat-spokes', S.spokesKey = null);
        $('spokesLogin').hidden = false; $('spokesPanel').hidden = true;
        $('spokesErr').textContent = 'Your Spokesperson key stopped working. Enter it again.';
      } else toast("Couldn't reach the chat server");
    } catch (e) {
      toast("Couldn't reach the chat server");
    }
  }

  function renderSpokes(st) {
    const srvs = $('spokesServers');
    srvs.replaceChildren();
    $('spokesCount').textContent = `· ${st.servers.length}`;
    if (!st.servers.length) emptyRow(srvs, 'No servers yet.', 4);
    for (const s of st.servers) {
      const tr = el('tr');
      tr.append(el('td', '', s.name), el('td', '', String(s.members)), el('td', '', String(s.online)));
      const td = el('td');
      const open = el('button', 'btn ghost', 'Open');
      open.addEventListener('click', () => modOpen(s.code, 'spokesDlg'));
      td.append(open);
      tr.append(td);
      srvs.append(tr);
    }
  }

  $('spokesBtn').addEventListener('click', () => {
    if (!CONFIGURED) return toast("Chat isn't switched on yet");
    openSpokes();
  });
  $('spokesForm').addEventListener('submit', async e => {
    e.preventDefault();
    const key = $('spokesKey').value;
    if (!key) return;
    try {
      const { ok, status, data } = await post('/chat/spokes', { key });
      if (!ok) {
        $('spokesErr').textContent = data.error === 'nokey' ? "The server doesn't have a Spokesperson key set (CHAT_SPOKES_KEY)."
          : status === 403 ? 'Wrong key. (Too many wrong tries locks you out for 15 minutes.)' : 'Something went wrong.';
        return;
      }
      ssave('chat-spokes', S.spokesKey = key);
      $('spokesLogin').hidden = true; $('spokesPanel').hidden = false;
      renderSpokes(data);
    } catch (err) {
      $('spokesErr').textContent = "Couldn't reach the chat server.";
    }
  });
  $('spokesRefresh').addEventListener('click', () => refreshSpokes());
  $('spokesLock').addEventListener('click', () => {
    ssave('chat-spokes', S.spokesKey = null);
    $('spokesDlg').close();
    toast('Spokesperson key forgotten');
    if (!S.adminKey) for (const [code, srv] of S.servers) if (srv.viewOnly) dropServer(code);
    reconnectAll();
  });

  // ---------- start ----------
  // Runs once your profile exists: opens the last place you were.
  let started = false;
  function start() {
    if (started) return;
    started = true;
    const last = load('chat-last', null);
    if (last && last.kind === 'srv' && S.servers.has(last.code)) go(last.code);
    else if (last && last.kind === 'home' && last.dm && S.dms.has(last.dm)) goHome(last.dm);
    else if (S.order.some(c => !isGroup(S.servers.get(c)))) go(S.order.find(c => !isGroup(S.servers.get(c))));
    else goHome();
    if (shareParam) { renderShare(); $('shareDlg').showModal(); }
  }

  let wide = innerWidth > 1100;
  if (!wide) $('app').classList.add('no-people');
  addEventListener('resize', () => {
    const now = innerWidth > 1100;
    if (now !== wide) $('app').classList.toggle('no-people', !now);
    wide = now;
  });
  renderAll();
  connectUser();
})();
