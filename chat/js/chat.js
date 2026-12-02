'use strict';
// Chat page, set up like Discord: servers (joined with a 6-character code) with text channels,
// a member list, roles, replies, reactions and DMs. Talks to the chat server in counter/chat.js
// (the same Cloudflare Worker as the view counter). Every rule is enforced there; this page only
// shows things and sends what you type.
//
// Connections: one to your own profile (server list, DMs, blocks) and one to each server you're
// in, so unread badges and who's online stay live everywhere without asking the server.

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
  // Keep in step with EMOJI, COLORS and REACTS in counter/chat.js.
  const EMOJI = ['🎮', '👾', '🐱', '🐶', '🦊', '🐸', '🐼', '🦄', '🐲', '🐙', '🦈', '🐝', '🍕', '🍩', '🌮', '🍉', '⚽', '🏀', '🏈', '🎸', '🎧', '🎨', '📚', '🚀', '🌙', '⭐', '🔥', '🌈', '💎', '👑', '🤖', '👻', '💀', '🎃', '🍀', '🌊', '⚡', '❄️', '🍔', '🧃'];
  const COLORS = ['#ff8a80', '#ffb74d', '#ffd54f', '#aed581', '#4dd0e1', '#64b5f6', '#a5b4ff', '#ce93d8', '#f48fb1', '#80cbc4', '#e6c39a', '#9be7ff'];
  const REACTS = [['up', '👍'], ['heart', '❤️'], ['lol', '😂'], ['wow', '😮'], ['sad', '😢'], ['fire', '🔥'], ['skull', '💀'], ['eyes', '👀']];
  const REACT_E = new Map(REACTS);
  const RANK = { admin: 4, owner: 3, mod: 2, '': 1 };
  const BADGE = { admin: ['admin', 'SITE MOD'], owner: ['owner', 'OWNER'], mod: ['mod', 'MOD'] };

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
  const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');

  function newUid() {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    return Array.from(crypto.getRandomValues(new Uint8Array(24)), b => chars[b % 36]).join('');
  }
  let uid = load('chat-uid', null);
  if (!UID_RE.test(uid || '')) save('chat-uid', uid = newUid());
  // Left over from the old chat with rooms.
  try { localStorage.removeItem('chat-rooms'); } catch (e) {}

  // ---------- state ----------
  const S = {
    me: null,                         // your profile: { pid, name, color, avatar }
    user: sock(),                     // connection to your own profile
    servers: new Map(),               // code → server state (see newServer)
    order: [],                        // server codes in the order you joined them
    dms: new Map(),                   // pid → { pid, name, color, avatar, last, unread }
    blocked: new Map(),               // pid → name
    view: { kind: 'home', code: null, ch: null, dm: null },
    list: [],                         // the messages on screen
    more: false,
    loadingOlder: false,
    reply: null,                      // message being replied to
    editing: null,                    // message being edited
    typing: new Map(),                // view key → Map(pid → { name, ts })
    dmMuted: 0,
    adminKey: sload('chat-admin'),
    uploading: false,
    lastSent: 0,
    pendingGo: null,
    banner: null
  };

  function sock() { return { ws: null, ready: false, retries: 0, timer: 0, ping: 0, refused: false }; }

  function newServer(code, name, icon) {
    const srv = Object.assign(sock(), {
      code, name: name || code, icon: icon || '', joining: false, viewOnly: false,
      info: null, me: null, channels: [], members: new Map(), reads: {}, mentions: {},
      muted: 0, images: true, problem: null
    });
    srv.reconnect = () => connectServer(srv);
    srv.onDown = () => { if (isView(srv)) { renderStatus(); updateComposer(); } };
    S.servers.set(code, srv);
    return srv;
  }

  const cur = () => S.view.kind === 'srv' ? S.servers.get(S.view.code) : null;
  const isView = srv => S.view.kind === 'srv' && S.view.code === srv.code;
  const curChannel = () => { const srv = cur(); return srv ? srv.channels.find(c => c.id === S.view.ch) : null; };
  const myRole = srv => (srv && srv.me && srv.me.role) || '';
  const rankOf = role => RANK[role] || 1;
  const isMod = srv => rankOf(myRole(srv)) >= RANK.mod;
  const isOwner = srv => rankOf(myRole(srv)) >= RANK.owner;
  const viewKey = () => S.view.kind === 'srv' ? S.view.code + ':' + S.view.ch : S.view.dm ? 'dm:' + S.view.dm : '';
  const adminQ = () => S.adminKey ? '&admin=' + encodeURIComponent(S.adminKey) : '';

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
  // Sends to whatever is on screen: the open server, or your profile for DMs.
  const sendView = obj => S.view.kind === 'srv' ? sendTo(cur(), obj) : sendTo(S.user, obj);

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
    const q = `code=${srv.code}&uid=${uid}${srv.joining ? '&join=1' : ''}${adminQ()}`;
    openSock(srv, `${WS_BASE}/chat/ws/srv?${q}`, m => handleSrv(srv, m));
    if (isView(srv)) renderStatus();
  }

  function reconnectAll() {
    S.user.retries = 0;
    connectUser();
    for (const srv of S.servers.values()) { srv.retries = 0; srv.problem = null; connectServer(srv); }
  }

  // ---------- your profile connection ----------
  function handleUser(m) {
    switch (m.t) {
      case 'hello':
        S.user.retries = 0;
        S.user.ready = true;
        S.me = m.me;
        setBlocked(m.blocked);
        setDms(m.dms);
        if (S.banner === 'user') hideBanner();
        if (!S.me) {
          openProfile(true);
        } else {
          syncServers(m.servers);
          start();
        }
        renderAll();
        break;
      case 'me': {
        const first = !S.me;
        S.me = m.me;
        renderMe();
        if (first) { start(); }
        // Servers show your name and picture from when you connected, so reconnect to update them.
        for (const srv of S.servers.values()) { srv.retries = 0; connectServer(srv); }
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
        if (S.view.kind === 'home' && S.view.dm === m.pid) {
          const stick = nearBottom();
          const msg = dmMsg(m.pid, m.m);
          S.list.push(msg);
          appendMsg(msg);
          if (stick || m.m.mine) scrollDown(); else $('newMsgs').hidden = false;
          markRead();
        }
        renderRail(); renderSide(); renderTitle();
        break;
      }
      case 'dm-hist':
        if (S.view.kind === 'home' && S.view.dm === m.pid) gotHistory(m.msgs.map(x => dmMsg(m.pid, x)), m.more, m.before);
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
        goHome(m.pid);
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
  function setDms(list) { S.dms = new Map((list || []).map(c => [c.pid, c])); }

  // Makes the open connections match your list of servers.
  function syncServers(list) {
    S.order = list.map(s => s.code);
    for (const s of list) {
      let srv = S.servers.get(s.code);
      if (!srv) { srv = newServer(s.code, s.name, s.icon); connectServer(srv); }
      srv.viewOnly = false;
      if (!srv.info) { srv.name = s.name; srv.icon = s.icon; }
    }
    for (const [code, srv] of S.servers) {
      if (!S.order.includes(code) && !srv.joining && !srv.viewOnly) dropServer(code);
    }
    renderRail();
    if (S.view.kind === 'home' && !S.view.dm) renderAll();
  }

  function dropServer(code) {
    const srv = S.servers.get(code);
    if (!srv) return;
    closeSock(srv);
    S.servers.delete(code);
    for (const k of [...S.typing.keys()]) if (k.startsWith(code + ':')) S.typing.delete(k);
    if (S.view.kind === 'srv' && S.view.code === code) goHome();
    renderRail();
    renderTitle();
  }

  // ---------- server connections ----------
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
        srv.me = m.me;
        srv.channels = m.channels;
        srv.members = new Map(m.members.map(u => [u.pid, u]));
        srv.reads = m.reads || {};
        srv.muted = m.muted || 0;
        srv.images = m.images !== false;
        renderRail();
        renderTitle();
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
        if (isView(srv)) {
          if (!srv.channels.some(c => c.id === S.view.ch)) go(srv.code);
          else { renderSide(); renderHead(); updateComposer(); }
        }
        renderRail();
        break;
      }
      case 'srv':
        srv.info = m.srv; srv.name = m.srv.name; srv.icon = m.srv.icon;
        renderRail();
        if (isView(srv)) { renderSide(); renderHead(); }
        break;
      case 'member':
        srv.members.set(m.u.pid, m.u);
        if (isView(srv)) renderMembers();
        break;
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
        if (isView(srv) && S.view.ch === msg.ch) {
          const stick = nearBottom();
          S.list.push(msg);
          appendMsg(msg);
          if (stick || mine) scrollDown(); else $('newMsgs').hidden = false;
          markRead();
        } else if (!mine && mentionsMe(msg)) {
          srv.mentions[msg.ch] = (srv.mentions[msg.ch] || 0) + 1;
        }
        renderRail();
        if (isView(srv)) renderSide();
        renderTitle();
        break;
      }
      case 'hist':
        if (isView(srv) && S.view.ch === m.ch) gotHistory(m.msgs, m.more, m.before);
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
          for (const x of S.list) if (x.reply && gone.has(x.reply)) x.rp = { gone: true };
          if (S.list.length !== before || S.list.some(x => x.reply && gone.has(x.reply))) renderLog(true);
          if (S.reply && gone.has(S.reply.id)) setReply(null);
          if (S.editing && gone.has(S.editing.id)) setEditing(null);
        }
        break;
      case 'reacts':
        if (isView(srv)) {
          const msg = S.list.find(x => x.id === m.id);
          if (msg) { msg.r = m.r; replaceMsg(msg); }
        }
        break;
      case 'typing': {
        const u = srv.members.get(m.pid);
        setTyping(srv.code + ':' + m.ch, m.pid, u ? u.name : 'Someone');
        break;
      }
      case 'sys':
        if (isView(srv) && (S.view.ch === m.ch || !m.ch)) {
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
      case 'notice':
        if (isView(srv)) onNotice(m, srv);
        break;
      case 'refused':
        onRefused(m, srv);
        break;
    }
  }

  function pickChannel(srv) {
    const saved = load('chat-ch-' + srv.code, null);
    return srv.channels.some(c => c.id === saved) ? saved : (srv.channels[0] || {}).id;
  }

  // ---------- notices and refusals ----------
  function onNotice(m, srv) {
    const texts = {
      slow: () => `Slow down a little. Try again in ${Math.ceil((m.wait || 1000) / 1000)}s.`,
      long: () => 'That message is too long. The limit is 400 characters.',
      dup: () => "You've already said that. Try something new.",
      filter: () => 'That message was blocked by the filter.',
      link: () => "Links aren't allowed in chat.",
      reported: () => 'Thanks. The mods can see your report.',
      readonly: () => 'Only mods can post in this channel.',
      maxchan: () => 'A server can have at most 15 channels.',
      channame: () => m.detail || "That channel name isn't allowed.",
      srvname: () => m.detail || "That server name isn't allowed.",
      nodm: () => "You can't message them. You need to share a server, and they may have blocked you.",
      youblocked: () => "You've blocked them. Unblock them first (Profile → Blocked people).",
      muted: () => m.auto
        ? `Whoa, that's a lot of messages. You're muted until ${fmtTime(m.until)}.`
        : `You're muted until ${fmtTime(m.until)}.`
    };
    if (m.key === 'muted') {
      if (srv) srv.muted = m.until; else S.dmMuted = m.until;
      updateComposer();
    }
    if (['filter', 'link', 'long', 'dup', 'slow'].includes(m.key)) restoreDraft();
    notice((texts[m.key] || (() => 'Something went wrong.'))());
  }

  function onRefused(m, srv) {
    const retry = h => ({ label: 'Try again', fn: () => { h.retries = 0; h.reconnect(); hideBanner(); } });
    if (!srv) {
      // Your profile connection.
      if (m.reason === 'closed') showBanner('Chat is closed right now. Check back later.', [retry(S.user)], '', 'user');
      else if (m.reason === 'banned') { showBanner("You've been banned from chat.", [], '', 'user'); for (const s of S.servers.values()) closeSock(s); }
      else if (m.reason === 'replaced') showBanner('Chat is open in too many tabs, so this one was disconnected.', [{ label: 'Use chat here', fn: () => { hideBanner(); reconnectAll(); } }], 'info', 'user');
      else showBanner('Something went wrong connecting.', [retry(S.user)], '', 'user');
      renderStatus();
      return;
    }
    const name = srv.name && srv.name !== srv.code ? srv.name : 'That server';
    const wasJoining = srv.joining;
    const drop = text => {
      if (wasJoining || srv.viewOnly || !S.order.includes(srv.code)) {
        dropServer(srv.code);
        if (wasJoining) { const err = $('joinErr'); if ($('addDlg').open && err) err.textContent = text; else notice(text); }
        else notice(text);
      } else {
        srv.problem = text;
        dropServer(srv.code);
        toast(text);
      }
    };
    switch (m.reason) {
      case 'noroom': return drop(wasJoining ? 'No server has that code. Check it and try again.' : `${name} doesn't exist anymore.`);
      case 'deleted': return drop(`${name} was deleted.`);
      case 'expired': return drop(`${name} was deleted after 30 days without anyone using it.`);
      case 'notmember': return drop(`You're not in ${name} anymore.`);
      case 'left': return dropServer(srv.code);
      case 'kicked': return drop(`You were kicked from ${name}.` + (m.until ? ` You can rejoin after ${fmtTime(m.until)}.` : ''));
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
        if (isView(srv)) showBanner('This server is open in too many tabs, so this one was disconnected.', [{ label: 'Use it here', fn: () => { hideBanner(); srv.retries = 0; connectServer(srv); } }], 'info', srv.code);
        return;
      default:
        if (isView(srv)) showBanner('Something went wrong connecting.', [retry(srv)], '', srv.code);
    }
  }

  // ---------- navigation ----------
  function go(code, ch) {
    const srv = S.servers.get(code);
    if (!srv) return goHome();
    S.view = { kind: 'srv', code, ch: ch || (srv.ready ? pickChannel(srv) : load('chat-ch-' + code, null)), dm: null };
    if (S.view.ch) save('chat-ch-' + code, S.view.ch);
    save('chat-last', { kind: 'srv', code });
    resetView();
    if (srv.ready) requestHistory();
    else if (srv.problem) showBanner(srv.problem, [{ label: 'Try again', fn: () => { srv.retries = 0; srv.problem = null; connectServer(srv); hideBanner(); } }], '', code);
  }

  function goHome(dm) {
    S.view = { kind: 'home', code: null, ch: null, dm: dm || null };
    save('chat-last', { kind: 'home', dm: dm || null });
    resetView();
    if (dm) {
      if (!sendTo(S.user, { t: 'dm-hist', pid: dm })) showEmptyLog('Connecting…');
    }
  }

  function resetView() {
    S.list = [];
    S.more = false;
    S.loadingOlder = false;
    setReply(null);
    setEditing(null);
    hideBanner();
    $('app').classList.remove('drawer');
    $('newMsgs').hidden = true;
    $('notice').hidden = true;
    renderAll();
    if (S.view.kind === 'srv' || S.view.dm) showEmptyLog('Loading…');
  }

  function requestHistory() {
    if (!S.view.ch) return;
    S.list = [];
    S.more = false;
    showEmptyLog('Loading…');
    sendTo(cur(), { t: 'hist', ch: S.view.ch });
  }

  function gotHistory(msgs, more, before) {
    if (before) {
      const log = $('log');
      const h = log.scrollHeight, top = log.scrollTop;
      S.list = msgs.concat(S.list);
      S.more = more;
      S.loadingOlder = false;
      renderLog();
      log.scrollTop = log.scrollHeight - h + top;
    } else {
      S.list = msgs;
      S.more = more;
      renderLog();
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

  // Marks what's on screen as read, if you can actually see it.
  let readTimer = 0;
  function markRead() {
    clearTimeout(readTimer);
    readTimer = setTimeout(() => {
      if (document.visibilityState !== 'visible' || !nearBottom()) return;
      if (S.view.kind === 'srv') {
        const srv = cur(), ch = curChannel();
        if (!srv || !ch) return;
        if (srv.mentions[ch.id]) { srv.mentions[ch.id] = 0; renderRail(); renderTitle(); }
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
  const dmUnread = () => [...S.dms.values()].reduce((a, c) => a + (c.unread || 0), 0);

  function mentionsMe(m) {
    if (!S.me) return false;
    if (m.rp && m.rp.pid === S.me.pid) return true;
    if (m.kind !== 'text') return false;
    const tag = '@' + S.me.name.replace(/\s+/g, '').toLowerCase();
    return m.body.toLowerCase().split(/[^\p{L}\p{N}_.@\-]+/u).includes(tag);
  }

  function renderTitle() {
    let n = dmUnread();
    for (const srv of S.servers.values()) n += srvMentions(srv);
    document.title = (n ? `(${n}) ` : '') + 'Chat';
  }

  // ---------- rendering: rail, sidebar, header, members ----------
  function avatarEl(u, size, online) {
    const a = el('span', 'av' + (size ? ' ' + size : '') + (u.avatar ? ' emoji' : ''));
    a.style.background = u.color || '#888';
    a.textContent = u.avatar || ((u.name || '?')[0] || '?').toUpperCase();
    if (online != null) a.append(el('span', 'dot' + (online ? ' on' : '')));
    return a;
  }

  function renderAll() {
    renderRail(); renderSide(); renderHead(); renderMembers(); renderMe(); renderStatus(); updateComposer(); renderTitle(); renderTyping();
    const home = S.view.kind === 'home';
    const welcome = home && !S.view.dm && !S.order.length && !S.dms.size && !!S.me;
    $('welcome').hidden = !welcome;
    $('log').hidden = welcome;
    if (home && !S.view.dm && !welcome) {
      showEmptyLog(S.dms.size ? 'Pick a conversation on the left.' : "No DMs yet. Click someone's name in a server and choose Message.", 'Direct messages');
    }
  }

  function renderRail() {
    const list = $('srvList');
    list.replaceChildren();
    const codes = [...S.order, ...[...S.servers.keys()].filter(c => !S.order.includes(c))];
    for (const code of codes) {
      const srv = S.servers.get(code);
      if (!srv) continue;
      const b = el('button', 'rail-btn' + (isView(srv) ? ' on' : ''));
      b.title = srv.name + (srv.viewOnly ? ' (viewing as mod)' : '');
      b.append(el('span', 'ico', srv.icon || (srv.name || '?')[0].toUpperCase()));
      const pip = el('span', 'pip');
      pip.hidden = !srvUnread(srv);
      b.append(pip);
      const n = srvMentions(srv);
      if (n) b.append(el('span', 'count', n > 99 ? '99+' : String(n)));
      b.addEventListener('click', () => go(code));
      list.append(b);
    }
    $('homeBtn').classList.toggle('on', S.view.kind === 'home');
    const dn = dmUnread();
    const c = $('homeBtn').querySelector('.count');
    c.hidden = !dn;
    c.textContent = dn > 99 ? '99+' : String(dn);
  }

  function renderSide() {
    const srv = cur();
    $('chanWrap').hidden = !srv;
    $('dmWrap').hidden = !!srv;
    $('sideTitle').textContent = srv ? srv.name : 'Direct messages';
    $('sideCaret').hidden = !srv;
    $('addChanBtn').hidden = !(srv && isMod(srv));
    if (srv) {
      const nav = $('chanList');
      nav.replaceChildren();
      for (const ch of srv.channels) {
        const b = el('button', 'chan' + (S.view.ch === ch.id ? ' on' : '') + (chUnread(srv, ch) ? ' unread' : ''));
        b.append(el('span', 'hash', ch.readonly ? '📢' : '#'), el('span', 'nm', ch.name));
        const n = srv.mentions[ch.id];
        if (n) b.append(el('span', 'count', String(n)));
        if (isMod(srv)) {
          const g = el('span', 'gear', '⚙');
          g.title = 'Channel settings';
          g.addEventListener('click', e => { e.stopPropagation(); openChannel(ch); });
          b.append(g);
        }
        b.addEventListener('click', () => go(srv.code, ch.id));
        nav.append(b);
      }
      if (!srv.channels.length) nav.append(el('p', 'side-hint', srv.ready ? 'No channels.' : 'Connecting…'));
    } else {
      const nav = $('dmList');
      nav.replaceChildren();
      for (const c of S.dms.values()) {
        const b = el('button', 'dm' + (S.view.dm === c.pid ? ' on' : '') + (c.unread ? ' unread' : ''));
        b.append(avatarEl(c, 'sm'), el('span', 'nm', c.name));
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
      $('dmHint').hidden = S.dms.size > 0;
    }
  }

  function renderHead() {
    const srv = cur(), ch = curChannel();
    const title = $('title');
    title.replaceChildren();
    const tags = $('headTags');
    tags.replaceChildren();
    if (srv) {
      if (ch) {
        title.append(el('span', 'hash', ch.readonly ? '📢' : '#'), document.createTextNode(ch.name));
        if (ch.slow) tags.append(el('span', 'tag', `Slow mode ${ch.slow}s`));
        if (ch.readonly) tags.append(el('span', 'tag', 'Announcements'));
      } else {
        title.textContent = srv.name;
      }
      if (srv.info && srv.info.locked) tags.append(el('span', 'tag', 'Locked'));
      if (srv.viewOnly) tags.append(el('span', 'tag', 'Viewing as site mod'));
    } else if (S.view.dm) {
      const c = S.dms.get(S.view.dm);
      title.textContent = c ? '@ ' + c.name : 'Direct message';
    } else {
      title.textContent = 'Direct messages';
    }
    $('chanToolsBtn').hidden = !(srv && ch && isMod(srv));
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
    const order = u => -rankOf(u.role);
    const all = [...srv.members.values()].sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
    const on = all.filter(u => u.online), off = all.filter(u => !u.online);
    const group = (label, list, online) => {
      if (!list.length) return;
      box.append(el('div', 'mem-group', `${label} — ${list.length}`));
      for (const u of list) {
        const b = el('button', 'mem' + (online ? '' : ' off'));
        b.append(avatarEl(u, '', online));
        const nm = el('span', 'nm', u.name);
        nm.style.color = u.color;
        b.append(nm);
        if (BADGE[u.role]) b.append(el('span', 'badge ' + BADGE[u.role][0], BADGE[u.role][1]));
        if (S.me && u.pid === S.me.pid) b.append(el('span', 'you', 'you'));
        b.addEventListener('click', e => openUserMenu(e.currentTarget, u));
        box.append(b);
      }
    };
    group('Online', on, true);
    group('Offline', off, false);
    $('memberCount').textContent = srv.members.size;
  }

  function renderMe() {
    const me = S.me || { name: '…', color: '#66739a', avatar: '' };
    const av = $('meAv');
    av.className = 'av' + (me.avatar ? ' emoji' : '');
    av.style.background = me.color;
    av.textContent = me.avatar || (me.name[0] || '?').toUpperCase();
    $('meName').textContent = me.name;
    $('meStatus').textContent = S.user.ready ? 'Online' : S.user.ws ? 'Connecting…' : 'Offline';
  }

  function renderStatus() {
    const s = $('status');
    let text, kind;
    const srv = cur();
    if (srv) {
      if (srv.ready) { text = 'Connected'; kind = 'ok'; }
      else if (srv.ws) { text = 'Connecting…'; kind = 'wait'; }
      else { text = srv.problem ? 'Not connected' : 'Reconnecting…'; kind = srv.problem ? 'bad' : 'wait'; }
    } else {
      if (S.user.ready) { text = 'Connected'; kind = 'ok'; }
      else if (S.user.ws || S.user.timer) { text = 'Connecting…'; kind = 'wait'; }
      else { text = 'Offline'; kind = 'bad'; }
    }
    s.textContent = text;
    s.className = 'status ' + kind;
    renderMe();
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
    if (S.view.kind === 'srv') {
      const ch = curChannel();
      return { title: ch ? 'Welcome to #' + ch.name : 'Welcome', text: 'This is the start of the channel. Say hi!' };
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

  function textWithMentions(text) {
    const frag = document.createDocumentFragment();
    for (const p of text.split(/(@[\p{L}\p{N}_.\-]+)/u)) {
      if (p.startsWith('@') && p.length > 1) frag.append(el('span', 'at', p));
      else if (p) frag.append(document.createTextNode(p));
    }
    return frag;
  }

  function msgEl(m, prev) {
    if (m.sys) return el('div', 'sys', m.text);
    const srv = cur();
    const meP = S.me && S.me.pid;
    const who = { pid: m.pid, name: m.name, color: m.color, avatar: m.avatar, role: m.role };

    if (m.kind === 'join') {
      const row = el('div', 'msg join');
      row.dataset.key = keyOf(m);
      row.append(el('span', 'arrow', '→'));
      const b = el('b', '', m.name);
      b.style.color = m.color;
      b.addEventListener('click', e => openUserMenu(e.currentTarget, who));
      row.append(b, document.createTextNode(' joined the server. Say hi! '), el('span', 'time', fmtTime(m.ts)));
      return row;
    }

    const first = !prev || prev.sys || prev.kind === 'join' || prev.pid !== m.pid || m.ts - prev.ts > 5 * 60e3 || !!m.reply || dayKey(prev.ts) !== dayKey(m.ts);
    const row = el('div', 'msg' + (first ? ' first' : '') + (m.pid === meP ? ' mine' : '') + (m.reply ? ' has-reply' : ''));
    if (m.pid !== meP && mentionsMe(m)) row.classList.add('mentioned');
    row.dataset.key = keyOf(m);
    if (m.id) row.dataset.id = m.id;

    if (m.reply) {
      const r = el('div', 'reply-to');
      if (m.rp && !m.rp.gone) {
        const nm = el('b', '', '@' + m.rp.name);
        nm.style.color = m.rp.color;
        r.append(nm, el('span', '', m.rp.kind === 'text' ? m.rp.body : m.rp.kind === 'image' ? 'Image' : m.rp.kind === 'sticker' ? 'Sticker' : ''));
        r.addEventListener('click', () => jumpTo(m.reply));
      } else {
        r.append(el('span', '', 'Original message was deleted'));
      }
      row.append(r);
    }

    if (first) {
      const av = avatarEl(who);
      av.addEventListener('click', e => openUserMenu(e.currentTarget, who));
      row.append(av);
      const head = el('div', 'who');
      const name = el('button', 'name', m.name);
      name.style.color = m.color;
      name.addEventListener('click', e => openUserMenu(e.currentTarget, who));
      head.append(name);
      if (BADGE[m.role]) head.append(el('span', 'badge ' + BADGE[m.role][0], BADGE[m.role][1]));
      const time = el('span', 'time', fmtTime(m.ts));
      time.title = new Date(m.ts).toLocaleString();
      head.append(time);
      row.append(head);
    } else {
      row.title = fmtTime(m.ts);
    }

    if (m.kind === 'sticker') row.append(stickerEl(m.body));
    else if (m.kind === 'image') row.append(imageEl(m.body));
    else {
      const t = el('div', 'text');
      t.append(textWithMentions(m.body));
      if (m.edited) { const e = el('span', 'edited', '(edited)'); e.title = 'Edited ' + new Date(m.edited).toLocaleString(); t.append(e); }
      row.append(t);
    }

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
    }
    if (mine && m.kind === 'text') act('✏️', 'Edit', () => setEditing(m));
    if (mine || (!m.dm && canModerate(srv, m.role))) {
      act('🗑', 'Delete', () => {
        if (!confirm('Delete this message?')) return;
        if (m.dm) sendTo(S.user, { t: 'dm-del', pid: S.view.dm, mid: m.mid });
        else sendTo(srv, { t: 'del', id: m.id });
      }, 'danger');
    }
    if (!mine && m.role !== 'admin' && !(srv && isMod(srv))) {
      act('⚑', 'Report to the site mods', () => {
        if (!confirm(`Report this message from ${m.name} to the site mods?`)) return;
        if (m.dm) sendTo(S.user, { t: 'dm-report', pid: S.view.dm, mid: m.mid });
        else sendTo(srv, { t: 'report', id: m.id });
      });
    }
    if (!mine) act('⋯', 'More', a => openUserMenu(a, who));
    if (acts.children.length) row.append(acts);
    return row;
  }

  function canModerate(srv, role) {
    if (!srv) return false;
    const mine = rankOf(myRole(srv));
    return mine >= RANK.mod && mine > rankOf(role);
  }

  function jumpTo(id) {
    const row = $('log').querySelector(`.msg[data-id="${id}"]`);
    if (!row) return toast('That message is too far back to show');
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    row.classList.remove('flash');
    void row.offsetWidth;
    row.classList.add('flash');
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

  // ---------- typing ----------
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
    menu.style.top = (r.bottom + h + 8 > innerHeight ? Math.max(8, r.top - h - 6) : r.bottom + 6) + 'px';
  }

  function menuItem(menu, label, fn, cls) {
    const b = el('button', 'menu-item' + (cls ? ' ' + cls : ''), label);
    b.type = 'button';
    b.addEventListener('click', () => { menu.hidden = true; fn(); });
    menu.append(b);
  }

  function openUserMenu(anchor, u) {
    const menu = $('userMenu');
    menu.replaceChildren();
    const srv = cur();
    const member = srv && srv.members.get(u.pid);
    const role = member ? member.role : u.role;
    const head = el('div', 'menu-head');
    head.append(avatarEl(member || u, '', member ? member.online : null));
    const t = el('div');
    t.append(el('b', '', u.name));
    if (BADGE[role]) t.append(el('span', 'badge ' + BADGE[role][0], BADGE[role][1]));
    head.append(t);
    menu.append(head);

    const me = S.me;
    if (!me || u.pid === me.pid) {
      menuItem(menu, 'Edit your profile', () => openProfile(false));
    } else {
      const blocked = S.blocked.has(u.pid);
      if (!blocked) menuItem(menu, 'Message', () => startDm(u.pid));
      if (srv) menuItem(menu, 'Mention', () => mention(u.name));
      menuItem(menu, blocked ? 'Unblock' : 'Block', () => {
        if (blocked) sendTo(S.user, { t: 'unblock', pid: u.pid });
        else if (confirm(`Block ${u.name}? They won't be able to DM you, and your conversation with them is hidden.`)) {
          sendTo(S.user, { t: 'block', pid: u.pid, name: u.name });
          if (S.view.dm === u.pid) goHome();
        }
      });
      if (srv && canModerate(srv, role)) {
        menu.append(el('div', 'menu-sep'));
        const ch = S.view.ch;
        menuItem(menu, 'Mute 5 minutes', () => sendTo(srv, { t: 'mute', pid: u.pid, mins: 5, ch }));
        menuItem(menu, 'Mute 1 hour', () => sendTo(srv, { t: 'mute', pid: u.pid, mins: 60, ch }));
        menuItem(menu, 'Unmute', () => sendTo(srv, { t: 'unmute', pid: u.pid, ch }));
        if (isOwner(srv) && member && role !== 'owner') {
          menuItem(menu, role === 'mod' ? 'Remove mod' : 'Make mod', () => sendTo(srv, { t: 'role', pid: u.pid, role: role === 'mod' ? '' : 'mod', ch }));
        }
        menuItem(menu, 'Kick from server', () => {
          if (confirm(`Kick ${u.name}? They can rejoin with the code after 10 minutes.`)) sendTo(srv, { t: 'kick', pid: u.pid, ch });
        }, 'danger');
        menuItem(menu, 'Ban from server', () => {
          if (confirm(`Ban ${u.name} from ${srv.name}? They can't rejoin until a mod unbans them.`)) sendTo(srv, { t: 'sban', pid: u.pid, ch, purge: confirm('Also delete all of their messages in this server?') });
        }, 'danger');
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

  function openSrvMenu() {
    const srv = cur();
    if (!srv) return;
    const menu = $('srvMenu');
    menu.replaceChildren();
    menuItem(menu, `Copy server code: ${srv.code}`, async () => {
      try { await navigator.clipboard.writeText(srv.code); toast('Server code copied'); }
      catch (e) { prompt('Copy this server code:', srv.code); }
    });
    if (isMod(srv)) {
      menuItem(menu, 'Server settings', openSrvSettings);
      menuItem(menu, 'Create channel', () => openChannel(null));
    }
    if (!srv.viewOnly && myRole(srv) !== 'owner' && srv.me && myRole(srv) !== 'admin') {
      menu.append(el('div', 'menu-sep'));
      menuItem(menu, 'Leave server', () => {
        if (confirm(`Leave ${srv.name}? You can rejoin with the code ${srv.code}.`)) sendTo(srv, { t: 'leave' });
      }, 'danger');
    }
    if (srv.viewOnly) {
      menuItem(menu, 'Close (stop viewing)', () => dropServer(srv.code));
    }
    closeMenus('srvMenu');
    placeMenu(menu, $('srvMenuBtn'));
    menu.style.left = $('side').getBoundingClientRect().left + 8 + 'px';
    menu.style.width = ($('side').offsetWidth - 16) + 'px';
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
    } else if (!quiet) {
      if (!S.reply) t.replaceChildren();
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
    $('composer').hidden = !(srv || dm);
    if (!(srv || dm)) { $('replyBar').hidden = true; return; }
    const now = Date.now();
    const connected = srv ? !!(srv.ready && srv.ws && srv.ws.readyState === 1) : !!(S.user.ready && S.user.ws);
    const muted = srv ? srv.muted : S.dmMuted;
    const images = srv && srv.images;
    $('imgBtn').hidden = !images;
    $('imgBtn').disabled = !connected || S.uploading || muted > now;
    $('imgBtn').classList.toggle('uploading', S.uploading);
    const blocked = !!(srv && ch && ch.readonly && !isMod(srv));
    if (muted > now) {
      input.disabled = btn.disabled = $('stickerBtn').disabled = true;
      input.placeholder = `You're muted until ${fmtTime(muted)}`;
      slowTimer = setTimeout(updateComposer, Math.min(muted - now + 200, 60000));
      return;
    }
    if (blocked) {
      input.disabled = btn.disabled = $('stickerBtn').disabled = $('imgBtn').disabled = true;
      input.placeholder = `Only mods can post in #${ch.name}`;
      return;
    }
    input.disabled = $('stickerBtn').disabled = !connected;
    $('stickerBtn').disabled = !connected || !!S.editing;
    if (srv) input.placeholder = ch ? `Message #${ch.name}` : 'Message';
    else { const c = S.dms.get(S.view.dm); input.placeholder = c ? `Message @${c.name}` : 'Message'; }
    const slow = srv && ch && !isMod(srv) ? ch.slow : 0;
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
      setTimeout(() => { draft = ''; }, 3000);
    }
  });

  let lastTyping = 0;
  $('input').addEventListener('input', () => {
    updateCount();
    const now = Date.now();
    if (!$('input').value.trim() || S.editing || now - lastTyping < 2500) return;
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

  // ---------- sending images (servers only; DMs are text and stickers) ----------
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
    const srv = cur();
    if (!file || !srv) return;
    if (!srv.images) return notice('Images are turned off right now.');
    if (S.uploading) return notice('Hang on, still sending your last image.');
    if (!srv.ready) return notice("You're not connected right now.");
    if (srv.muted > Date.now()) return notice(`You're muted until ${fmtTime(srv.muted)}.`);
    S.uploading = true;
    updateComposer();
    notice('Sending image…');
    const errors = {
      type: 'Only JPG, PNG, GIF or WebP images can be sent.',
      gifbig: 'GIFs need to be under 1 MB.',
      big: 'That image is too big, even after shrinking it.',
      slow: w => `You can send another image in ${Math.ceil((w || 1000) / 1000)}s.`,
      muted: () => `You're muted until ${fmtTime(srv.muted)}.`,
      off: 'Images are turned off right now.',
      readonly: 'Only mods can post in this channel.',
      offline: "You're not connected right now. Try again in a second.",
      banned: "You've been banned from chat.",
      closed: 'Chat is closed right now.',
      noroom: "This server doesn't exist anymore."
    };
    try {
      const blob = await prepareImage(file);
      const res = await fetch(`${HTTP_BASE}/chat/img?code=${srv.code}&ch=${S.view.ch}&uid=${uid}`, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: blob
      });
      let data = {};
      try { data = await res.json(); } catch (e) {}
      if (data.ok) $('notice').hidden = true;
      else {
        if (data.error === 'muted') srv.muted = data.until;
        if (data.error === 'off') srv.images = false;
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
    noticeTimer = setTimeout(() => { n.hidden = true; }, 5000);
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
    toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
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
  const P = { avatar: '', color: '' };
  function renderPreview() {
    const name = $('nameInput').value.trim() || 'You';
    const av = $('pvAv');
    av.className = 'av big' + (P.avatar ? ' emoji' : '');
    av.style.background = P.color;
    av.textContent = P.avatar || name[0].toUpperCase();
    $('pvName').textContent = name;
    $('pvName').style.color = P.color;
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
    P.avatar = me ? me.avatar || '' : EMOJI[Math.floor(Math.random() * EMOJI.length)];
    P.color = me ? me.color : COLORS[Math.floor(Math.random() * COLORS.length)];
    pickGrid($('avatarGrid'), ['', ...EMOJI], P.avatar, v => { P.avatar = v; renderPreview(); });
    pickGrid($('colorGrid'), COLORS, P.color, v => { P.color = v; renderPreview(); }, true);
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
      const { data } = await post('/chat/profile', { uid, name, color: P.color, avatar: P.avatar });
      if (data.me) {
        save('chat-name', name);
        const first = !S.me;
        S.me = data.me;
        $('profileDlg').close();
        renderMe();
        if (first) start();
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
    $('srvName').value = S.me ? `${S.me.name}'s server` : '';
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
        if (!S.servers.has(data.code)) connectServer(newServer(data.code, name, newIcon));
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
    const srv = S.servers.get(code) || newServer(code, code, '');
    srv.joining = true;
    srv.viewOnly = false;
    S.pendingGo = code;
    // The dialog closes once the server says hello; refusals show their reason in it.
    connectServer(srv);
  });

  // ---------- server settings ----------
  let editIcon = '';
  function openSrvSettings() {
    const srv = cur();
    if (!srv || !isMod(srv)) return;
    const own = isOwner(srv);
    $('srvOwnerSec').hidden = !own;
    $('srvEditName').value = srv.name;
    editIcon = srv.icon;
    pickGrid($('srvIconGrid'), EMOJI, editIcon, v => { editIcon = v; });
    $('srvLocked').checked = !!(srv.info && srv.info.locked);
    $('srvDangerSec').hidden = !own;
    $('srvBans').replaceChildren(el('li', 'none', 'Loading…'));
    sendTo(srv, { t: 'bans' });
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
    if (locked !== !!(srv.info && srv.info.locked)) sendTo(srv, { t: 'lock', on: locked });
    $('srvDlg').close();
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

  // ---------- channel settings ----------
  let editingCh = null;
  function openChannel(ch) {
    const srv = cur();
    if (!srv || !isMod(srv)) return;
    editingCh = ch;
    $('chanDlgTitle').textContent = ch ? `#${ch.name} settings` : 'Create a channel';
    $('chanName').value = ch ? ch.name : '';
    $('chanMore').hidden = !ch;
    $('chanOk').textContent = ch ? 'Save' : 'Create';
    if (ch) {
      $('chanReadonly').checked = ch.readonly;
      $('chanSlow').value = String(ch.slow || 0);
      $('chanDel').disabled = srv.channels.length <= 1;
    }
    $('chanDlg').showModal();
    $('chanName').focus();
  }
  $('chanForm').addEventListener('submit', e => {
    e.preventDefault();
    const srv = cur();
    if (!srv) return;
    const name = $('chanName').value;
    if (!editingCh) sendTo(srv, { t: 'chan-new', name });
    else {
      const ch = editingCh;
      const ro = $('chanReadonly').checked;
      if (name.trim() !== ch.name || ro !== ch.readonly) sendTo(srv, { t: 'chan-edit', ch: ch.id, name, readonly: ro });
      const slow = +$('chanSlow').value;
      if (slow !== (ch.slow || 0)) sendTo(srv, { t: 'slow', ch: ch.id, secs: slow });
    }
    $('chanDlg').close();
  });
  $('chanUp').addEventListener('click', () => editingCh && sendTo(cur(), { t: 'chan-move', ch: editingCh.id, dir: -1 }));
  $('chanDown').addEventListener('click', () => editingCh && sendTo(cur(), { t: 'chan-move', ch: editingCh.id, dir: 1 }));
  $('chanClear').addEventListener('click', () => {
    if (editingCh && confirm(`Delete every message in #${editingCh.name}?`)) { sendTo(cur(), { t: 'clear', ch: editingCh.id }); $('chanDlg').close(); }
  });
  $('chanDel').addEventListener('click', () => {
    if (editingCh && confirm(`Delete #${editingCh.name} and all its messages?`)) { sendTo(cur(), { t: 'chan-del', ch: editingCh.id }); $('chanDlg').close(); }
  });
  $('addChanBtn').addEventListener('click', () => openChannel(null));
  $('chanToolsBtn').addEventListener('click', () => { const ch = curChannel(); if (ch) openChannel(ch); });

  // ---------- header and general buttons ----------
  $('homeBtn').addEventListener('click', () => goHome(S.view.kind === 'home' ? S.view.dm : null));
  $('srvMenuBtn').addEventListener('click', e => { e.stopPropagation(); if (cur()) openSrvMenu(); });
  $('membersBtn').addEventListener('click', () => $('app').classList.toggle('no-people'));
  $('drawerBtn').addEventListener('click', () => $('app').classList.toggle('drawer'));
  $('scrim').addEventListener('click', () => $('app').classList.remove('drawer'));
  $('newMsgs').addEventListener('click', () => { scrollDown(); markRead(); });
  $('log').addEventListener('scroll', () => {
    if (nearBottom()) { $('newMsgs').hidden = true; markRead(); }
    if ($('log').scrollTop < 60) loadOlder();
  });
  for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => b.closest('dialog').close());

  document.addEventListener('click', e => {
    if (!e.target.closest('.menu') && !e.target.closest('[aria-haspopup]') && !e.target.closest('.acts') && !e.target.closest('.name') && !e.target.closest('.mem') && !e.target.closest('.av') && !e.target.closest('.join b')) closeMenus();
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    closeMenus();
    if (!$('lightbox').hidden) closeLightbox();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    markRead();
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

  // Opens any server as a site mod, without joining it.
  function modOpen(code) {
    $('modDlg').close();
    let srv = S.servers.get(code);
    if (!srv) { srv = newServer(code, code, ''); srv.viewOnly = true; connectServer(srv); }
    S.pendingGo = srv.ready ? null : code;
    go(code);
  }

  function emptyRow(tbody, text, cols) {
    const tr = el('tr', 'none'); const td = el('td', '', text); td.colSpan = cols; tr.append(td); tbody.append(tr);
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

    const srvName = code => { const s = st.servers.find(x => x.code === code); return s ? s.name : code; };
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
      } else if (r.kind === 'sticker') what.textContent = `[sticker: ${r.body}]`;
      else what.textContent = r.body;
      const where = r.srv === 'dm' ? (r.ch || 'DM') : `${srvName(r.srv)}${r.ch ? ' #' + r.ch : ''}`;
      tr.append(el('td', '', r.name || '?'), what, el('td', '', where), el('td', '', String(r.n)));
      const td = el('td');
      if (r.srv !== 'dm') {
        const open = el('button', 'btn ghost', 'Open');
        open.addEventListener('click', () => modOpen(r.srv));
        const del = el('button', 'btn danger', 'Delete');
        del.addEventListener('click', () => refreshMod('delmsg', { rid: r.rid }));
        td.append(open, del);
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
    $('modSrvCount').textContent = `· ${st.servers.length}`;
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
    for (const [code, srv] of S.servers) if (srv.viewOnly) dropServer(code);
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
    else if (S.order.length) go(S.order[0]);
    else goHome();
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
