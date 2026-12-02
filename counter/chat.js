// Chat for simeonmes.github.io/games, set up like Discord: servers joined with a 6-character
// code, each with text channels, roles and a member list, plus direct messages.
// Runs in the same free Cloudflare Worker as the view counter (see worker.js).
//
//   GET  /chat/ws/user?uid=…[&admin=KEY]                  WebSocket to your own profile: your
//                                                          server list, DMs and blocked people
//   GET  /chat/ws/srv?code=…&uid=…[&join=1][&admin=KEY]   WebSocket into one server (every channel)
//   POST /chat/profile  {"uid", "name", "color", "avatar"} Saves your profile
//   POST /chat/create   {"uid", "name", "icon"}            Makes a server → {"code": …}
//   POST /chat/img?code=…&ch=…&uid=…   (image bytes)       Posts an image to a channel
//   GET  /chat/img/CODE/ID                                 An image
//   POST /chat/admin    {"key", "action", …}               Mod panel (needs CHAT_ADMIN_KEY)
//
// ChatHub (one object): the list of servers, site-wide bans, reports, the on/off switches.
// ChatServer (one per server): channels, messages, reactions, members, roles, server bans.
// ChatUser (one per person): profile, which servers they're in, DMs, who they've blocked.
// Every rule (the filter, slow-downs, mutes, bans, who may do what) is checked here; the page
// only shows things and sends what you type.
//
// People are told apart by a random secret their browser keeps (uid), which doubles as their
// recovery code. The server only ever shares a hash of it (pid), so nobody can copy someone
// else's id. IP addresses are stored only as salted hashes and are never sent to anyone.

import { DurableObject } from 'cloudflare:workers';
import { checkText, cleanText } from './filter.js';

const SALT = 'games-chat-v1';
const KEEP = 500;                    // messages kept per channel
const PAGE = 50;                     // messages sent per history request
const DM_KEEP = 300;                 // messages kept per DM conversation
const MAX_LEN = 400;                 // characters per message
const GAP_MS = 1200;                 // at most one message per 1.2 s (more with slow mode)
const BURST_N = 8, BURST_MS = 15000; // more than 8 in 15 s → muted for 2 minutes
const MAX_MEMBERS = 100;             // people per server
const MAX_JOINED = 10;               // servers one person can be in
const MAX_OWNED = 3;                 // servers one person can own
const MAX_SERVERS = 300;
const MAX_CHANNELS = 15;
const TABS = 4;                      // connections per person per server
const IDLE_MS = 30 * 86400e3;        // servers nobody has used for 30 days are deleted
const CREATE_GAP_MS = 2 * 60e3;      // one new server per person every 2 minutes
const NET_CREATES_PER_HOUR = 40;     // per network (a whole school shares one)
const KICK_MIN = 10;                 // a kick keeps someone out of that server this long
const IMG_MAX = 1024 * 1024;         // bytes per image (the page shrinks photos well below this)
const IMG_KEEP = 60;                 // images kept per server; older ones are deleted
const IMG_GAP_MS = 15000;            // one image every 15 s per person
const REPORT_HIDE = 3;               // reports from 3 different people remove a message
const REPORTS_PER_MIN = 10;
const TYPING_MS = 2500;
const SLOW_STEPS = [0, 5, 10, 30, 60];
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I mix-ups
const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;
const UID_RE = /^[a-z0-9]{16,40}$/;
const PID_RE = /^[0-9a-f]{12}$/;
const STICKERS = new Set(['gg', 'lol', 'w', 'l', 'hype', 'dead', 'noway', 'goat', 'brain', 'sheesh', 'letsgo', 'brb', 'glhf', 'bruh', 'nice', 'nooo']);
const REACTS = new Set(['up', 'heart', 'lol', 'wow', 'sad', 'fire', 'skull', 'eyes']);
const COLORS = ['#ff8a80', '#ffb74d', '#ffd54f', '#aed581', '#4dd0e1', '#64b5f6', '#a5b4ff', '#ce93d8', '#f48fb1', '#80cbc4', '#e6c39a', '#9be7ff'];
// Avatars and server icons. Keep in step with EMOJI in chat/js/chat.js.
const EMOJI = new Set(['🎮', '👾', '🐱', '🐶', '🦊', '🐸', '🐼', '🦄', '🐲', '🐙', '🦈', '🐝', '🍕', '🍩', '🌮', '🍉', '⚽', '🏀', '🏈', '🎸', '🎧', '🎨', '📚', '🚀', '🌙', '⭐', '🔥', '🌈', '💎', '👑', '🤖', '👻', '💀', '🎃', '🍀', '🌊', '⚡', '❄️', '🍔', '🧃']);
const RESERVED = /(admin|moderator|^mod$|^mods$|staff|official|system|server|owner)/i;
const RANK = { admin: 4, owner: 3, mod: 2, '': 1 };

// ---------- helpers ----------

async function hash(s, bytes) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SALT + s));
  return [...new Uint8Array(buf)].slice(0, bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sameKey(given, real) {
  if (!real || !given) return false;
  return (await hash('k:' + given, 32)) === (await hash('k:' + real, 32));
}

const hubStub = env => env.CHAT_HUB.get(env.CHAT_HUB.idFromName('hub'));
const srvStub = (env, code) => env.CHAT_SERVER.get(env.CHAT_SERVER.idFromName('srv:' + code));
const userStub = (env, pid) => env.CHAT_USER.get(env.CHAT_USER.idFromName('user:' + pid));

// Accepts the socket just long enough to say why it can't join, so the page can show it.
function refuseIn(ctx, reason, extra) {
  const [client, server] = Object.values(new WebSocketPair());
  ctx.acceptWebSocket(server, ['refused']);
  server.send(JSON.stringify({ t: 'refused', reason, ...extra }));
  server.close(4001, reason);
  return new Response(null, { status: 101, webSocket: client });
}

function cleanName(raw) {
  const name = cleanText(raw).replace(/\p{M}/gu, '');
  if (name.length < 2 || name.length > 20) return { error: 'Names need 2 to 20 characters.' };
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _.\-]*$/u.test(name)) return { error: 'Use letters, numbers, spaces, _ . or - only.' };
  if (checkText(name)) return { error: "That name isn't allowed." };
  if (RESERVED.test(name.replace(/[\s_.\-]/g, ''))) return { error: 'That name is saved for the mods.' };
  return { name };
}

function cleanServerName(raw) {
  const name = cleanText(raw);
  if (name.length < 2 || name.length > 30) return { error: 'Server names need 2 to 30 characters.' };
  if (checkText(name)) return { error: "That name isn't allowed." };
  return { name };
}

function cleanChannelName(raw) {
  const name = String(raw || '').toLowerCase().trim().replace(/\s+/g, '-').replace(/[^a-z0-9\-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (name.length < 1 || name.length > 24) return { error: 'Channel names need 1 to 24 letters, numbers or dashes.' };
  if (checkText(name.replace(/-/g, ' '))) return { error: "That name isn't allowed." };
  return { name };
}

const colorFor = pid => COLORS[parseInt(pid.slice(0, 4), 16) % COLORS.length];

// Works out the image type from the file's first bytes, not from what the browser claims.
// Only JPG, PNG, GIF and WebP; never SVG, which can carry scripts.
function sniff(b) {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

const randomHex = bytes => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2, '0')).join('');

async function readJson(req) {
  try { return JSON.parse(await req.text()) || {}; } catch (e) { return {}; }
}

// What someone wants to post: a sticker, or text that's been tidied up.
function readBody(m) {
  if (m.t === 'sticker' || m.t === 'dm-sticker') return STICKERS.has(m.id) ? { kind: 'sticker', body: m.id } : null;
  const body = cleanText(m.text);
  if (!body) return null;
  if (body.length > MAX_LEN) return { error: 'long' };
  return { kind: 'text', body };
}

// Flood rules, shared by channels and DMs. `a` is the socket's saved state; returns a notice
// for the sender, or null if the message can go.
function flood(a, key, now, gap) {
  if (now - (a.last || 0) < gap) return { key: 'slow', wait: gap - (now - a.last) };
  if (now - (a.bStart || 0) > BURST_MS) { a.bStart = now; a.bN = 0; }
  if (++a.bN > BURST_N) return { key: 'muted', mins: 2 };
  if (key === a.lastText) {
    a.dup = (a.dup || 0) + 1;
    if (a.dup >= 4) return { key: 'muted', mins: 1 };
    if (a.dup >= 2) return { key: 'dup' };
  } else {
    a.dup = 0;
  }
  a.lastText = key;
  return null;
}

// Common bits for the three kinds of Durable Object.
class Base extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }
  rows(q, ...args) { return this.sql.exec(q, ...args).toArray(); }
  get(k) { const r = this.rows('SELECT v FROM meta WHERE k = ?', k)[0]; return r ? r.v : null; }
  set(k, v) { this.sql.exec('INSERT OR REPLACE INTO meta VALUES (?, ?)', k, String(v)); }
  sockets(except) {
    return this.ctx.getWebSockets().filter(ws => ws !== except && ws.readyState === WebSocket.OPEN && ws.deserializeAttachment());
  }
  send(ws, msg) { try { ws.send(JSON.stringify(msg)); } catch (e) {} }
  broadcast(msg, except) {
    const s = JSON.stringify(msg);
    for (const ws of this.sockets(except)) { try { ws.send(s); } catch (e) {} }
  }
  shut(ws, reason, extra) {
    const a = ws.deserializeAttachment();
    this.send(ws, { t: 'refused', reason, ...extra });
    ws.serializeAttachment(null);
    try { ws.close(4001, reason); } catch (e) {}
    this.gone(a);
  }
  gone() {}
  webSocketClose(ws) { this.left(ws); }
  webSocketError(ws) { this.left(ws); }
  left(ws) {
    const a = ws.deserializeAttachment();
    ws.serializeAttachment(null);
    try { ws.close(1000, 'bye'); } catch (e) {}
    this.gone(a);
  }
  parse(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 2000) return null;
    let m;
    try { m = JSON.parse(raw); } catch (e) { return null; }
    if (!m || typeof m !== 'object') return null;
    const a = ws.deserializeAttachment();
    return a ? { m, a } : null;
  }
}

// ---------- the Worker side: checks who you are, then hands the request to the right object ----------

export async function handleChat(req, env, url, cors, originOk) {
  const hub = hubStub(env);
  const ip = await hash('ip:' + (req.headers.get('CF-Connecting-IP') || 'local'), 8);
  const refuse = reason => hub.fetch(new Request(url.toString(), { headers: { ...Object.fromEntries(req.headers), 'X-Chat-Refuse': reason } }));
  const json = (body, status = 200) => Response.json(body, { status, headers: { ...cors, 'Cache-Control': 'no-store' } });
  const pidOf = uid => UID_RE.test(uid || '') ? hash('uid:' + uid, 6) : null;

  if (url.pathname === '/chat/ws/user' || url.pathname === '/chat/ws/srv') {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    if (!originOk) return new Response('forbidden', { status: 403 });
    const isSrv = url.pathname === '/chat/ws/srv';
    const code = url.searchParams.get('code') || '';
    const pid = await pidOf(url.searchParams.get('uid'));
    if (!pid || (isSrv && !CODE_RE.test(code))) return refuse('bad');

    let admin = false;
    const key = url.searchParams.get('admin');
    if (key) admin = await hub.adminTry(ip, await sameKey(key, env.CHAT_ADMIN_KEY));
    const gate = await hub.gate(ip, pid, isSrv ? code : null, admin);
    if (!gate.ok) return refuse(gate.reason);

    url.searchParams.delete('admin');
    url.searchParams.delete('uid');
    const headers = new Headers(req.headers);
    headers.set('X-Chat-Pid', pid);
    headers.set('X-Chat-Ip', ip);
    headers.set('X-Chat-Admin', admin ? '1' : '0');
    headers.set('X-Chat-Images', admin || gate.images ? '1' : '0');
    if (!isSrv) return userStub(env, pid).fetch(new Request(url.toString(), { headers }));

    const prof = await userStub(env, pid).profile();
    if (!prof) return refuse('noprofile');
    headers.set('X-Chat-Profile', encodeURIComponent(JSON.stringify(prof)));
    return srvStub(env, code).fetch(new Request(url.toString(), { headers }));
  }

  const img = url.pathname.match(/^\/chat\/img\/([A-HJ-NP-Z2-9]{6})\/([0-9a-f]{16})$/);
  if (img && req.method === 'GET') {
    return srvStub(env, img[1]).fetch(new Request(url.toString(), { headers: { 'X-Chat-Op': 'img-get', 'X-Chat-Img': img[2] } }));
  }

  if (req.method !== 'POST') return new Response('not found', { status: 404 });
  if (!originOk) return new Response('forbidden', { status: 403 });

  if (url.pathname === '/chat/img') {
    const code = url.searchParams.get('code') || '';
    const pid = await pidOf(url.searchParams.get('uid'));
    if (!CODE_RE.test(code) || !pid) return json({ error: 'bad' }, 400);
    if (+(req.headers.get('Content-Length') || 0) > IMG_MAX) return json({ error: 'big' }, 413);
    const gate = await hub.gate(ip, pid, code, false);
    if (!gate.ok) return json({ error: gate.reason }, 403);
    if (!gate.images) return json({ error: 'off' }, 403);
    const res = await srvStub(env, code).fetch(new Request(url.toString(), {
      method: 'POST',
      body: await req.arrayBuffer(),
      headers: { 'X-Chat-Op': 'img', 'X-Chat-Pid': pid, 'X-Chat-Ip': ip }
    }));
    return json(await res.json(), res.status);
  }

  const body = await readJson(req);

  if (url.pathname === '/chat/profile') {
    const pid = await pidOf(body.uid);
    if (!pid) return json({ error: 'bad' }, 400);
    const gate = await hub.gate(ip, pid, null, false);
    if (!gate.ok) return json({ error: gate.reason }, 403);
    return json(await userStub(env, pid).setProfile(pid, body.name, body.color, body.avatar));
  }

  if (url.pathname === '/chat/create') {
    const pid = await pidOf(body.uid);
    if (!pid) return json({ error: 'bad' }, 400);
    const n = cleanServerName(body.name);
    if (n.error) return json({ error: 'name', detail: n.error });
    const icon = EMOJI.has(body.icon) ? body.icon : '🎮';
    const user = userStub(env, pid);
    const prof = await user.profile();
    if (!prof) return json({ error: 'noprofile' });
    if (!(await user.canJoin())) return json({ error: 'toomany' });
    const r = await hub.create(ip, pid, n.name, icon, prof);
    if (r.code) await user.addServer(r.code, n.name, icon);
    return json(r);
  }

  if (url.pathname === '/chat/admin') {
    if (!env.CHAT_ADMIN_KEY) return json({ error: 'nokey' }, 403);
    const ok = await hub.adminTry(ip, await sameKey(String(body.key || ''), env.CHAT_ADMIN_KEY));
    if (!ok) return json({ error: 'key' }, 403);
    return json(await hub.admin(String(body.action || 'status'), body));
  }

  return new Response('not found', { status: 404 });
}

// ---------- ChatHub: one object for the whole site ----------

export class ChatHub extends Base {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql.exec(`
      DROP TABLE IF EXISTS rooms;
      DROP TABLE IF EXISTS reports;
      CREATE TABLE IF NOT EXISTS servers (code TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, created INTEGER NOT NULL, active INTEGER NOT NULL, members INTEGER NOT NULL DEFAULT 1, online INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS bans (target TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS creates (ip TEXT NOT NULL, pid TEXT NOT NULL, ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS admin_fails (ip TEXT PRIMARY KEY, n INTEGER NOT NULL, ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS reports2 (rid INTEGER PRIMARY KEY AUTOINCREMENT, srv TEXT NOT NULL, msg INTEGER, ch TEXT, kind TEXT NOT NULL, body TEXT NOT NULL, name TEXT, pid TEXT, n INTEGER NOT NULL, ts INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS reports2_msg ON reports2 (srv, msg) WHERE msg IS NOT NULL;
    `);
  }

  fetch(req) { return refuseIn(this.ctx, req.headers.get('X-Chat-Refuse') || 'bad'); }
  webSocketMessage() {}

  flag(k) { const r = this.rows('SELECT v FROM kv WHERE k = ?', k)[0]; return !r || r.v !== '0'; }
  enabled() { return this.flag('enabled'); }
  imagesOn() { return this.flag('images'); }

  banned(ip, pid) {
    return this.rows('SELECT 1 FROM bans WHERE target IN (?, ?)', 'ip:' + ip, 'pid:' + pid).length > 0;
  }

  exists(code) { return this.rows('SELECT 1 FROM servers WHERE code = ?', code).length > 0; }

  gate(ip, pid, code, admin) {
    if (!admin) {
      if (!this.enabled()) return { ok: false, reason: 'closed' };
      if (this.banned(ip, pid)) return { ok: false, reason: 'banned' };
    }
    if (code && !this.exists(code)) return { ok: false, reason: 'noroom' };
    return { ok: true, images: this.imagesOn() };
  }

  report(srv, msg, m) {
    this.sql.exec(
      `INSERT INTO reports2 (srv, msg, ch, kind, body, name, pid, n, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (srv, msg) WHERE msg IS NOT NULL DO UPDATE SET n = excluded.n, ts = excluded.ts`,
      srv, msg, m.ch || null, m.kind, m.body, m.name, m.pid, m.n || 1, Date.now()
    );
  }

  unreport(srv, ids) {
    for (const id of ids) this.sql.exec('DELETE FROM reports2 WHERE srv = ? AND msg = ?', srv, id);
  }

  async create(ip, pid, name, icon, prof) {
    if (!this.enabled()) return { error: 'closed' };
    if (this.banned(ip, pid)) return { error: 'banned' };
    const now = Date.now();
    this.sql.exec('DELETE FROM creates WHERE ts < ?', now - 3600e3);
    const last = this.rows('SELECT MAX(ts) AS t FROM creates WHERE pid = ?', pid)[0].t;
    if (last && now - last < CREATE_GAP_MS) return { error: 'wait', wait: Math.ceil((CREATE_GAP_MS - (now - last)) / 1000) };
    if (this.rows('SELECT COUNT(*) AS n FROM creates WHERE ip = ?', ip)[0].n >= NET_CREATES_PER_HOUR) return { error: 'busy' };
    if (this.rows('SELECT COUNT(*) AS n FROM servers WHERE owner = ?', pid)[0].n >= MAX_OWNED) return { error: 'owned' };
    if (this.rows('SELECT COUNT(*) AS n FROM servers')[0].n >= MAX_SERVERS) return { error: 'full' };

    let code;
    do {
      code = Array.from(crypto.getRandomValues(new Uint8Array(6)), b => CODE_CHARS[b % CODE_CHARS.length]).join('');
    } while (this.exists(code));

    await srvStub(this.env, code).setup(code, name, icon, prof);
    this.sql.exec('INSERT INTO servers (code, name, owner, created, active) VALUES (?, ?, ?, ?, ?)', code, name, pid, now, now);
    this.sql.exec('INSERT INTO creates VALUES (?, ?, ?)', ip, pid, now);
    return { code };
  }

  touch(code, name, members, online) {
    this.sql.exec('UPDATE servers SET active = ?, name = ?, members = ?, online = ? WHERE code = ?', Date.now(), name, members, online, code);
  }

  drop(code) {
    this.sql.exec('DELETE FROM servers WHERE code = ?', code);
    this.sql.exec('DELETE FROM reports2 WHERE srv = ?', code);
  }

  // Wrong keys lock that network out of mod tools for 15 minutes after 10 tries.
  adminTry(ip, ok) {
    const now = Date.now();
    const row = this.rows('SELECT n, ts FROM admin_fails WHERE ip = ?', ip)[0];
    const fresh = row && now - row.ts < 15 * 60e3;
    if (fresh && row.n >= 10) return false;
    if (ok) { this.sql.exec('DELETE FROM admin_fails WHERE ip = ?', ip); return true; }
    this.sql.exec('INSERT OR REPLACE INTO admin_fails VALUES (?, ?, ?)', ip, fresh ? row.n + 1 : 1, now);
    return false;
  }

  ban(ip, pid, name, network) {
    const now = Date.now();
    this.sql.exec('INSERT OR REPLACE INTO bans VALUES (?, ?, ?, ?)', 'pid:' + pid, 'device', name || '', now);
    if (network && ip) this.sql.exec('INSERT OR REPLACE INTO bans VALUES (?, ?, ?, ?)', 'ip:' + ip, 'network', name || '', now);
    this.ctx.waitUntil(Promise.allSettled([
      this.everyServer(s => s.kickBanned(network ? ip : null, pid)),
      userStub(this.env, pid).shutdown('banned')
    ]));
    return true;
  }

  async everyServer(fn) {
    const codes = this.rows('SELECT code FROM servers').map(r => r.code);
    await Promise.allSettled(codes.map(c => fn(srvStub(this.env, c))));
  }

  status() {
    this.sql.exec("DELETE FROM reports2 WHERE srv != 'dm' AND srv NOT IN (SELECT code FROM servers)");
    return {
      enabled: this.enabled(),
      images: this.imagesOn(),
      reports: this.rows('SELECT rid, srv, msg, ch, kind, body, name, pid, n, ts FROM reports2 ORDER BY ts DESC LIMIT 100'),
      servers: this.rows('SELECT code, name, created, active, members, online FROM servers ORDER BY online DESC, active DESC'),
      bans: this.rows('SELECT target, kind, name, created FROM bans ORDER BY created DESC LIMIT 300')
    };
  }

  async admin(action, a) {
    const code = String(a.code || '');
    const report = Number.isInteger(a.rid) ? this.rows('SELECT * FROM reports2 WHERE rid = ?', a.rid)[0] : null;
    if (action === 'enable') {
      const on = !!a.on;
      this.sql.exec("INSERT OR REPLACE INTO kv VALUES ('enabled', ?)", on ? '1' : '0');
      if (!on) await this.everyServer(s => s.shutdown());
    } else if (action === 'images') {
      this.sql.exec("INSERT OR REPLACE INTO kv VALUES ('images', ?)", a.on ? '1' : '0');
    } else if (action === 'delmsg' && report) {
      if (report.msg != null && this.exists(report.srv)) await srvStub(this.env, report.srv).adminDelete(report.msg);
      this.sql.exec('DELETE FROM reports2 WHERE rid = ?', report.rid);
    } else if (action === 'dismiss' && report) {
      this.sql.exec('DELETE FROM reports2 WHERE rid = ?', report.rid);
    } else if (action === 'banpid' && report && report.pid) {
      this.ban(null, report.pid, report.name, false);
      this.sql.exec('DELETE FROM reports2 WHERE pid = ?', report.pid);
    } else if (action === 'unban') {
      this.sql.exec('DELETE FROM bans WHERE target = ?', String(a.target || ''));
    } else if (action === 'clear' && this.exists(code)) {
      await srvStub(this.env, code).adminClear();
      this.sql.exec('DELETE FROM reports2 WHERE srv = ?', code);
    } else if (action === 'delete' && this.exists(code)) {
      await srvStub(this.env, code).destroy('deleted');
      this.drop(code);
    }
    return this.status();
  }
}

// ---------- ChatServer: one object per server ----------

export class ChatServer extends Base {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS channels (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, pos INTEGER NOT NULL, readonly INTEGER NOT NULL DEFAULT 0, slow INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, ch INTEGER NOT NULL, pid TEXT NOT NULL, ip TEXT, name TEXT NOT NULL, color TEXT NOT NULL, avatar TEXT, role TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, reply INTEGER, edited INTEGER, ts INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS msgs_ch ON msgs (ch, id);
      CREATE TABLE IF NOT EXISTS reacts (msg INTEGER NOT NULL, e TEXT NOT NULL, pid TEXT NOT NULL, PRIMARY KEY (msg, e, pid));
      CREATE TABLE IF NOT EXISTS members (pid TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL, avatar TEXT, role TEXT NOT NULL, joined INTEGER NOT NULL, ip TEXT);
      CREATE TABLE IF NOT EXISTS reads (pid TEXT NOT NULL, ch INTEGER NOT NULL, id INTEGER NOT NULL, PRIMARY KEY (pid, ch));
      CREATE TABLE IF NOT EXISTS blocks (pid TEXT NOT NULL, kind TEXT NOT NULL, until INTEGER NOT NULL, name TEXT, PRIMARY KEY (pid, kind));
      CREATE TABLE IF NOT EXISTS imgs (id TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL, pid TEXT NOT NULL, ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS reports (msg INTEGER NOT NULL, reporter TEXT NOT NULL, PRIMARY KEY (msg, reporter));
    `);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  code() { return this.get('code'); }
  info() { return { code: this.code(), name: this.get('name'), icon: this.get('icon'), owner: this.get('owner'), locked: this.get('locked') === '1' }; }

  channel(id) { return Number.isInteger(id) ? this.rows('SELECT * FROM channels WHERE id = ?', id)[0] : null; }
  channels() {
    return this.rows(`SELECT c.id, c.name, c.readonly, c.slow, (SELECT MAX(id) FROM msgs WHERE ch = c.id) AS last FROM channels c ORDER BY c.pos, c.id`)
      .map(c => ({ ...c, readonly: !!c.readonly, last: c.last || 0 }));
  }
  sendChannels() { this.broadcast({ t: 'channels', channels: this.channels() }); }

  member(pid) { return this.rows('SELECT * FROM members WHERE pid = ?', pid)[0]; }
  memberCount() { return this.rows('SELECT COUNT(*) AS n FROM members')[0].n; }
  onlinePids() { return new Set(this.sockets().map(ws => ws.deserializeAttachment().pid)); }
  pubMember(m, online) { return { pid: m.pid, name: m.name, color: m.color, avatar: m.avatar, role: m.role, online }; }

  members() {
    const on = this.onlinePids();
    const list = this.rows('SELECT * FROM members').map(m => this.pubMember(m, on.has(m.pid)));
    // Site mods looking in without being members still show up while they're here.
    const seen = new Set(list.map(m => m.pid));
    for (const ws of this.sockets()) {
      const a = ws.deserializeAttachment();
      if (!seen.has(a.pid)) { seen.add(a.pid); list.push(this.pubMember(a, true)); }
    }
    return list;
  }

  blockedUntil(pid, kind) {
    const r = this.rows('SELECT until FROM blocks WHERE pid = ? AND kind = ?', pid, kind)[0];
    return r && r.until > Date.now() ? r.until : 0;
  }
  block(pid, kind, mins, name) {
    const until = Date.now() + mins * 60e3;
    this.sql.exec('INSERT OR REPLACE INTO blocks VALUES (?, ?, ?, ?)', pid, kind, until, name || '');
    return until;
  }

  touchHub() {
    if (!this.code()) return;
    this.ctx.waitUntil(hubStub(this.env).touch(this.code(), this.get('name'), this.memberCount(), this.onlinePids().size).catch(() => {}));
  }

  // Adds what the page needs to show a batch of messages: reactions and the message replied to.
  decorate(list) {
    if (!list.length) return list;
    const ids = list.map(m => m.id);
    const q = ids.map(() => '?').join(',');
    const reacts = new Map();
    for (const r of this.rows(`SELECT msg, e, pid FROM reacts WHERE msg IN (${q})`, ...ids)) {
      const byE = reacts.get(r.msg) || {};
      (byE[r.e] = byE[r.e] || []).push(r.pid);
      reacts.set(r.msg, byE);
    }
    const replyIds = [...new Set(list.filter(m => m.reply).map(m => m.reply))];
    const replies = new Map();
    if (replyIds.length) {
      for (const r of this.rows(`SELECT id, pid, name, color, kind, body FROM msgs WHERE id IN (${replyIds.map(() => '?').join(',')})`, ...replyIds)) {
        replies.set(r.id, { id: r.id, pid: r.pid, name: r.name, color: r.color, kind: r.kind, body: r.kind === 'text' ? r.body.slice(0, 100) : '' });
      }
    }
    return list.map(m => {
      const out = { id: m.id, ch: m.ch, pid: m.pid, name: m.name, color: m.color, avatar: m.avatar, role: m.role, kind: m.kind, body: m.body, edited: m.edited, ts: m.ts };
      if (reacts.has(m.id)) out.r = reacts.get(m.id);
      if (m.reply) { out.reply = m.reply; out.rp = replies.get(m.reply) || { gone: true }; }
      return out;
    });
  }

  history(ch, before) {
    const b = Number.isInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER;
    const list = this.rows('SELECT * FROM msgs WHERE ch = ? AND id < ? ORDER BY id DESC LIMIT ?', ch, b, PAGE + 1);
    const more = list.length > PAGE;
    return { msgs: this.decorate(list.slice(0, PAGE).reverse()), more };
  }

  reactions(id) {
    const r = {};
    for (const x of this.rows('SELECT e, pid FROM reacts WHERE msg = ?', id)) (r[x.e] = r[x.e] || []).push(x.pid);
    return r;
  }

  // ---- RPC from the hub and the Worker ----

  setup(code, name, icon, prof) {
    this.wipe();
    const now = Date.now();
    this.set('code', code); this.set('name', name); this.set('icon', icon); this.set('owner', prof.pid);
    this.set('created', now); this.set('active', now);
    this.sql.exec("INSERT INTO channels (name, pos) VALUES ('general', 0)");
    this.sql.exec('INSERT INTO members VALUES (?, ?, ?, ?, ?, ?, NULL)', prof.pid, prof.name, prof.color, prof.avatar, 'owner', now);
    this.ctx.storage.setAlarm(now + IDLE_MS);
  }

  kickBanned(ip, pid) {
    for (const ws of this.sockets()) {
      const a = ws.deserializeAttachment();
      if (a.pid === pid || (ip && a.ip === ip)) this.shut(ws, 'banned');
    }
    this.deleteMsgs(this.rows('SELECT id FROM msgs WHERE pid = ? OR (? IS NOT NULL AND ip = ?)', pid, ip, ip).map(r => r.id));
    if (this.member(pid) && this.member(pid).role !== 'owner') this.removeMember(pid);
  }

  shutdown() { for (const ws of this.sockets()) this.shut(ws, 'closed'); }

  adminClear() {
    this.sql.exec('DELETE FROM msgs; DELETE FROM imgs; DELETE FROM reports; DELETE FROM reacts; DELETE FROM reads;');
    this.broadcast({ t: 'clear' });
    this.sendChannels();
  }

  adminDelete(id) { this.deleteMsgs([+id]); }

  async destroy(reason) {
    const code = this.code();
    const pids = this.rows('SELECT pid FROM members').map(r => r.pid);
    for (const ws of this.sockets()) this.shut(ws, reason);
    this.wipe();
    if (code) await Promise.allSettled(pids.map(p => userStub(this.env, p).removeServer(code, reason)));
  }

  // ---- internals ----

  wipe() {
    this.sql.exec('DELETE FROM meta; DELETE FROM channels; DELETE FROM msgs; DELETE FROM reacts; DELETE FROM members; DELETE FROM reads; DELETE FROM blocks; DELETE FROM imgs; DELETE FROM reports;');
    this.ctx.storage.deleteAlarm();
  }

  removeMember(pid) {
    this.sql.exec('DELETE FROM members WHERE pid = ?', pid);
    this.sql.exec('DELETE FROM reads WHERE pid = ?', pid);
    this.broadcast({ t: 'gone', pid });
    this.ctx.waitUntil(userStub(this.env, pid).removeServer(this.code(), 'removed').catch(() => {}));
  }

  // Deletes messages along with their images, reactions and reports, and tells everyone.
  deleteMsgs(ids) {
    ids = ids.filter(id => Number.isInteger(id));
    if (!ids.length) return;
    let reported = false;
    for (const id of ids) {
      const m = this.rows('SELECT kind, body FROM msgs WHERE id = ?', id)[0];
      if (!m) continue;
      if (m.kind === 'image') this.sql.exec('DELETE FROM imgs WHERE id = ?', m.body);
      if (this.rows('SELECT 1 FROM reports WHERE msg = ? LIMIT 1', id).length) reported = true;
      this.sql.exec('DELETE FROM reports WHERE msg = ?', id);
      this.sql.exec('DELETE FROM reacts WHERE msg = ?', id);
      this.sql.exec('DELETE FROM msgs WHERE id = ?', id);
    }
    this.broadcast({ t: 'del', ids });
    if (reported) this.ctx.waitUntil(hubStub(this.env).unreport(this.code(), ids).catch(() => {}));
  }

  // Stores a message, keeps only the newest ones, and sends it to everyone.
  post(a, ch, kind, body, reply, now) {
    const row = this.rows(
      'INSERT INTO msgs (ch, pid, ip, name, color, avatar, role, kind, body, reply, edited, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?) RETURNING *',
      ch, a.pid, a.ip || null, a.name, a.color, a.avatar || null, a.role, kind, body, reply || null, now
    )[0];
    this.broadcast({ t: 'msg', m: this.decorate([row])[0] });
    this.set('active', now);
    const old = this.rows('SELECT id FROM msgs WHERE ch = ? ORDER BY id DESC LIMIT -1 OFFSET ?', ch, KEEP).map(r => r.id);
    const extraImgs = this.rows("SELECT id FROM msgs WHERE kind = 'image' ORDER BY id DESC LIMIT -1 OFFSET ?", IMG_KEEP).map(r => r.id);
    if (old.length || extraImgs.length) this.deleteMsgs([...new Set([...old, ...extraImgs])]);
    return row;
  }

  sys(ch, text) { this.broadcast({ t: 'sys', ch, text, ts: Date.now() }); }

  async upload(req) {
    const url = new URL(req.url);
    const pid = req.headers.get('X-Chat-Pid');
    const json = (body, status = 200) => Response.json(body, { status });
    const ws = this.sockets().find(s => s.deserializeAttachment().pid === pid);
    if (!ws) return json({ error: 'offline' }, 403);
    const a = ws.deserializeAttachment();
    const ch = this.channel(+url.searchParams.get('ch'));
    if (!ch) return json({ error: 'nochan' }, 404);
    const mod = RANK[a.role] >= RANK.mod;
    if (ch.readonly && !mod) return json({ error: 'readonly' }, 403);
    const now = Date.now();
    const muted = this.blockedUntil(pid, 'mute');
    if (muted) return json({ error: 'muted', until: muted }, 403);
    if (a.role !== 'admin') {
      const gap = Math.max(IMG_GAP_MS, ch.slow * 1000);
      const last = Math.max(0, ...this.sockets().filter(s => s.deserializeAttachment().pid === pid).map(s => s.deserializeAttachment().lastImg || 0));
      if (now - last < gap) return json({ error: 'slow', wait: gap - (now - last) }, 429);
    }
    const buf = await req.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (!bytes.length || bytes.length > IMG_MAX) return json({ error: 'big' }, 413);
    const mime = sniff(bytes);
    if (!mime) return json({ error: 'type' }, 415);

    const id = randomHex(8);
    this.sql.exec('INSERT INTO imgs VALUES (?, ?, ?, ?, ?)', id, mime, buf, pid, now);
    a.lastImg = now;
    a.last = now;
    ws.serializeAttachment(a);
    this.post(a, ch.id, 'image', id, null, now);
    return json({ ok: true, id });
  }

  serveImg(id) {
    const r = this.rows('SELECT mime, data FROM imgs WHERE id = ?', id)[0];
    if (!r) return new Response('gone', { status: 404, headers: { 'Cache-Control': 'no-store' } });
    return new Response(r.data, {
      headers: {
        'Content-Type': r.mime,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cross-Origin-Resource-Policy': 'cross-origin'
      }
    });
  }

  async fetch(req) {
    const op = req.headers.get('X-Chat-Op');
    if (op === 'img-get') return this.serveImg(req.headers.get('X-Chat-Img'));
    if (op === 'img') {
      if (!this.code()) return Response.json({ error: 'noroom' }, { status: 404 });
      return this.upload(req);
    }

    const url = new URL(req.url);
    const pid = req.headers.get('X-Chat-Pid');
    const ip = req.headers.get('X-Chat-Ip');
    const admin = req.headers.get('X-Chat-Admin') === '1';
    let prof;
    try { prof = JSON.parse(decodeURIComponent(req.headers.get('X-Chat-Profile'))); } catch (e) { return refuseIn(this.ctx, 'bad'); }
    const code = url.searchParams.get('code');
    if (!this.code() || this.code() !== code) return refuseIn(this.ctx, 'noroom');

    let member = this.member(pid);
    let joined = false;
    if (!admin) {
      if (this.blockedUntil(pid, 'ban')) return refuseIn(this.ctx, 'sbanned');
      const kicked = this.blockedUntil(pid, 'kick');
      if (kicked) return refuseIn(this.ctx, 'kicked', { until: kicked });
      if (!member) {
        if (url.searchParams.get('join') !== '1') return refuseIn(this.ctx, 'notmember');
        if (this.get('locked') === '1') return refuseIn(this.ctx, 'locked');
        if (this.memberCount() >= MAX_MEMBERS) return refuseIn(this.ctx, 'full');
        const ok = await userStub(this.env, pid).addServer(code, this.get('name'), this.get('icon'));
        if (!ok) return refuseIn(this.ctx, 'toomany');
        this.sql.exec('INSERT OR IGNORE INTO members VALUES (?, ?, ?, ?, ?, ?, ?)', pid, prof.name, prof.color, prof.avatar, '', Date.now(), ip);
        member = this.member(pid);
        joined = true;
      }
    }
    if (member) {
      this.sql.exec('UPDATE members SET name = ?, color = ?, avatar = ?, ip = ? WHERE pid = ?', prof.name, prof.color, prof.avatar, ip, pid);
      member = this.member(pid);
    }

    // Too many tabs open in this server: drop the oldest.
    const mine = this.sockets().filter(ws => ws.deserializeAttachment().pid === pid);
    if (mine.length >= TABS) this.shut(mine[0], 'replaced');
    const wasOnline = this.onlinePids().has(pid);

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const role = admin ? 'admin' : member.role;
    const me = { pid, name: prof.name, color: prof.color, avatar: prof.avatar, role };
    server.serializeAttachment({ ...me, ip, member: !!member, last: 0 });

    const reads = {};
    for (const r of this.rows('SELECT ch, id FROM reads WHERE pid = ?', pid)) reads[r.ch] = r.id;
    this.send(server, {
      t: 'hello',
      srv: this.info(),
      me,
      channels: this.channels(),
      members: this.members(),
      reads,
      images: req.headers.get('X-Chat-Images') !== '0',
      muted: this.blockedUntil(pid, 'mute')
    });

    if (joined) {
      this.broadcast({ t: 'member', u: this.pubMember(member, true) }, server);
      const first = this.channels()[0];
      if (first) this.post({ ...me, role: '' }, first.id, 'join', '', null, Date.now());
    } else if (!wasOnline) {
      if (member) this.broadcast({ t: 'presence', pid, online: true }, server);
      else this.broadcast({ t: 'member', u: this.pubMember(me, true) }, server);
    } else if (member) {
      this.broadcast({ t: 'member', u: this.pubMember(member, true) }, server);
    }
    this.ctx.storage.deleteAlarm();
    this.touchHub();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    const p = this.parse(ws, raw);
    if (!p) return;
    const { m, a } = p;
    const rank = RANK[a.role] || 1;
    const mod = rank >= RANK.mod;
    const owner = rank >= RANK.owner;
    const notice = (key, extra) => this.send(ws, { t: 'notice', key, ...extra });

    switch (m.t) {
      case 'say':
      case 'sticker':
        return this.say(ws, a, m, mod);

      case 'edit': {
        const row = this.rows('SELECT * FROM msgs WHERE id = ?', +m.id)[0];
        if (!row || row.pid !== a.pid || row.kind !== 'text') return;
        const b = readBody({ t: 'say', text: m.text });
        if (!b) return;
        if (b.error) return notice(b.error);
        const bad = checkText(b.body);
        if (bad) return notice(bad);
        if (b.body === row.body) return;
        const edited = Date.now();
        this.sql.exec('UPDATE msgs SET body = ?, edited = ? WHERE id = ?', b.body, edited, row.id);
        return this.broadcast({ t: 'edit', id: row.id, body: b.body, edited });
      }

      case 'del': {
        const row = this.rows('SELECT pid, role FROM msgs WHERE id = ?', +m.id)[0];
        if (!row) return;
        if (row.pid !== a.pid && !(mod && rank > (RANK[row.role] || 1))) return;
        return this.deleteMsgs([+m.id]);
      }

      case 'react': {
        const id = +m.id;
        if (!REACTS.has(m.e) || !a.member && a.role !== 'admin') return;
        if (!this.rows('SELECT 1 FROM msgs WHERE id = ?', id).length) return;
        const had = this.rows('SELECT 1 FROM reacts WHERE msg = ? AND e = ? AND pid = ?', id, m.e, a.pid).length;
        if (had) this.sql.exec('DELETE FROM reacts WHERE msg = ? AND e = ? AND pid = ?', id, m.e, a.pid);
        else {
          if (this.rows('SELECT COUNT(DISTINCT e) AS n FROM reacts WHERE msg = ?', id)[0].n >= REACTS.size) return;
          this.sql.exec('INSERT INTO reacts VALUES (?, ?, ?)', id, m.e, a.pid);
        }
        return this.broadcast({ t: 'reacts', id, r: this.reactions(id) });
      }

      case 'hist': {
        const ch = this.channel(+m.ch);
        if (!ch) return;
        return this.send(ws, { t: 'hist', ch: ch.id, before: +m.before || 0, ...this.history(ch.id, +m.before) });
      }

      case 'read': {
        if (!a.member || !this.channel(+m.ch) || !Number.isInteger(+m.id)) return;
        this.sql.exec('INSERT INTO reads VALUES (?, ?, ?) ON CONFLICT (pid, ch) DO UPDATE SET id = MAX(id, excluded.id)', a.pid, +m.ch, +m.id);
        return;
      }

      case 'typing': {
        const now = Date.now();
        if (now - (a.typed || 0) < TYPING_MS || !this.channel(+m.ch)) return;
        a.typed = now;
        ws.serializeAttachment(a);
        return this.broadcast({ t: 'typing', ch: +m.ch, pid: a.pid }, ws);
      }

      case 'report':
        return this.report(ws, a, +m.id);

      case 'leave': {
        if (!a.member || a.role === 'owner') return;
        for (const s of this.sockets().filter(s => s.deserializeAttachment().pid === a.pid)) this.shut(s, 'left');
        this.removeMember(a.pid);
        return this.touchHub();
      }

      // ---- mods (and up) ----
      case 'slow': {
        const ch = this.channel(+m.ch), secs = +m.secs;
        if (!mod || !ch || !SLOW_STEPS.includes(secs)) return;
        this.sql.exec('UPDATE channels SET slow = ? WHERE id = ?', secs, ch.id);
        this.sendChannels();
        return this.sys(ch.id, secs ? `Slow mode is on: one message every ${secs} seconds.` : 'Slow mode is off.');
      }

      case 'clear': {
        const ch = this.channel(+m.ch);
        if (!mod || !ch) return;
        this.deleteMsgs(this.rows('SELECT id FROM msgs WHERE ch = ?', ch.id).map(r => r.id));
        this.sendChannels();
        return this.sys(ch.id, `${a.name} cleared the channel.`);
      }

      case 'chan-new': {
        if (!mod) return;
        if (this.rows('SELECT COUNT(*) AS n FROM channels')[0].n >= MAX_CHANNELS) return notice('maxchan');
        const n = cleanChannelName(m.name);
        if (n.error) return notice('channame', { detail: n.error });
        const pos = this.rows('SELECT COALESCE(MAX(pos), 0) + 1 AS p FROM channels')[0].p;
        const row = this.rows('INSERT INTO channels (name, pos) VALUES (?, ?) RETURNING id', n.name, pos)[0];
        this.sendChannels();
        return this.send(ws, { t: 'chan-made', ch: row.id });
      }

      case 'chan-edit': {
        const ch = this.channel(+m.ch);
        if (!mod || !ch) return;
        if (m.name != null) {
          const n = cleanChannelName(m.name);
          if (n.error) return notice('channame', { detail: n.error });
          this.sql.exec('UPDATE channels SET name = ? WHERE id = ?', n.name, ch.id);
        }
        if (m.readonly != null) this.sql.exec('UPDATE channels SET readonly = ? WHERE id = ?', m.readonly ? 1 : 0, ch.id);
        return this.sendChannels();
      }

      case 'chan-move': {
        const list = this.channels().map(c => c.id);
        const i = list.indexOf(+m.ch), j = i + (m.dir < 0 ? -1 : 1);
        if (!mod || i < 0 || j < 0 || j >= list.length) return;
        [list[i], list[j]] = [list[j], list[i]];
        list.forEach((id, pos) => this.sql.exec('UPDATE channels SET pos = ? WHERE id = ?', pos, id));
        return this.sendChannels();
      }

      case 'chan-del': {
        const ch = this.channel(+m.ch);
        if (!mod || !ch || this.channels().length <= 1) return;
        this.deleteMsgs(this.rows('SELECT id FROM msgs WHERE ch = ?', ch.id).map(r => r.id));
        this.sql.exec('DELETE FROM channels WHERE id = ?', ch.id);
        this.sql.exec('DELETE FROM reads WHERE ch = ?', ch.id);
        return this.sendChannels();
      }

      case 'lock':
        if (!mod) return;
        this.set('locked', m.on ? '1' : '0');
        return this.broadcast({ t: 'srv', srv: this.info() });

      case 'bans': {
        if (!mod) return;
        const list = this.rows("SELECT pid, name FROM blocks WHERE kind = 'ban' AND until > ?", Date.now());
        return this.send(ws, { t: 'bans', list });
      }

      case 'unban':
        if (!mod) return;
        this.sql.exec("DELETE FROM blocks WHERE pid = ? AND kind = 'ban'", String(m.pid || ''));
        return this.send(ws, { t: 'bans', list: this.rows("SELECT pid, name FROM blocks WHERE kind = 'ban' AND until > ?", Date.now()) });

      // ---- owner (and site mods) ----
      case 'srv-edit': {
        if (!owner) return;
        if (m.name != null) {
          const n = cleanServerName(m.name);
          if (n.error) return notice('srvname', { detail: n.error });
          this.set('name', n.name);
        }
        if (m.icon != null && EMOJI.has(m.icon)) this.set('icon', m.icon);
        this.broadcast({ t: 'srv', srv: this.info() });
        return this.touchHub();
      }

      case 'srv-del': {
        if (!owner) return;
        const code = this.code();
        await hubStub(this.env).drop(code);
        return this.destroy('deleted');
      }
    }

    // The rest act on another person.
    const target = String(m.pid || '');
    if (!mod || !PID_RE.test(target) || target === a.pid) return;
    const theirs = this.sockets().filter(s => s.deserializeAttachment().pid === target);
    const info = this.member(target) || (theirs[0] && theirs[0].deserializeAttachment())
      || this.rows('SELECT name, role, ip FROM msgs WHERE pid = ? ORDER BY id DESC LIMIT 1', target)[0];
    if (!info) return;
    if (rank <= (RANK[info.role] || 1)) return;
    const say = text => this.sys(+m.ch || 0, text);

    if (m.t === 'mute') {
      const mins = Math.max(1, Math.min(1440, Math.round(+m.mins || 5)));
      const until = this.block(target, 'mute', mins, info.name);
      for (const s of theirs) this.send(s, { t: 'muted', until });
      say(`${info.name} was muted for ${mins >= 60 ? Math.round(mins / 60) + ' hour' + (mins >= 120 ? 's' : '') : mins + ' min'}.`);
    } else if (m.t === 'unmute') {
      this.sql.exec("DELETE FROM blocks WHERE pid = ? AND kind = 'mute'", target);
      for (const s of theirs) this.send(s, { t: 'muted', until: 0 });
      say(`${info.name} can talk again.`);
    } else if (m.t === 'kick') {
      const until = this.block(target, 'kick', KICK_MIN, info.name);
      for (const s of theirs) this.shut(s, 'kicked', { until });
      if (this.member(target)) this.removeMember(target);
      say(`${info.name} was kicked.`);
    } else if (m.t === 'sban') {
      this.block(target, 'ban', 60 * 24 * 365 * 10, info.name);
      for (const s of theirs) this.shut(s, 'sbanned');
      if (this.member(target)) this.removeMember(target);
      if (m.purge) this.deleteMsgs(this.rows('SELECT id FROM msgs WHERE pid = ?', target).map(r => r.id));
      say(`${info.name} was banned from the server.`);
    } else if (m.t === 'ban' && a.role === 'admin') {
      const network = !!m.network;
      await hubStub(this.env).ban(info.ip, target, info.name, network);
      say(`${info.name} was banned.`);
    } else if (m.t === 'role' && owner && this.member(target) && info.role !== 'owner' && (m.role === 'mod' || m.role === '')) {
      this.sql.exec('UPDATE members SET role = ? WHERE pid = ?', m.role, target);
      for (const s of theirs) {
        const t = s.deserializeAttachment();
        t.role = m.role;
        s.serializeAttachment(t);
        this.send(s, { t: 'role', role: m.role });
      }
      this.broadcast({ t: 'member', u: this.pubMember(this.member(target), theirs.length > 0) });
      say(m.role === 'mod' ? `${info.name} is now a mod.` : `${info.name} is no longer a mod.`);
    }
    this.touchHub();
  }

  say(ws, a, m, mod) {
    const now = Date.now();
    const notice = (key, extra) => this.send(ws, { t: 'notice', key, ...extra });
    if (!a.member && a.role !== 'admin') return;
    const ch = this.channel(+m.ch);
    if (!ch) return;
    if (ch.readonly && !mod) return notice('readonly');
    const muted = this.blockedUntil(a.pid, 'mute');
    if (muted) return notice('muted', { until: muted });

    const b = readBody(m);
    if (!b) return;
    if (b.error) return notice(b.error);

    if (a.role !== 'admin') {
      const gap = mod ? GAP_MS / 2 : Math.max(GAP_MS, ch.slow * 1000);
      const f = flood(a, ch.id + ':' + b.kind + ':' + b.body.toLowerCase(), now, gap);
      if (f) {
        ws.serializeAttachment(a);
        if (f.key === 'muted') return notice('muted', { until: this.block(a.pid, 'mute', f.mins, a.name), auto: true });
        return notice(f.key, f);
      }
    }
    if (b.kind === 'text') {
      const bad = checkText(b.body);
      if (bad) { ws.serializeAttachment(a); return notice(bad); }
    }
    const reply = Number.isInteger(+m.reply) && this.rows('SELECT 1 FROM msgs WHERE id = ? AND ch = ?', +m.reply, ch.id).length ? +m.reply : null;

    a.last = now;
    a.typed = 0; // the message clears "typing…" on everyone's screen, so allow it again straight away
    ws.serializeAttachment(a);
    this.post(a, ch.id, b.kind, b.body, reply, now);
  }

  // Anyone can report a message. Site mods see it in Mod tools, and once REPORT_HIDE
  // different people report the same message it's removed automatically.
  report(ws, a, id) {
    const m = this.rows('SELECT id, ch, pid, name, role, kind, body FROM msgs WHERE id = ?', id)[0];
    if (!m || m.pid === a.pid || m.kind === 'join') return;
    const now = Date.now();
    if (now - (a.rStart || 0) > 60e3) { a.rStart = now; a.rN = 0; }
    if (++a.rN > REPORTS_PER_MIN) { ws.serializeAttachment(a); return; }
    ws.serializeAttachment(a);
    this.sql.exec('INSERT OR IGNORE INTO reports VALUES (?, ?)', id, a.pid);
    const n = this.rows('SELECT COUNT(*) AS n FROM reports WHERE msg = ?', id)[0].n;
    this.send(ws, { t: 'notice', key: 'reported' });
    if (n >= REPORT_HIDE && m.role !== 'admin') {
      this.deleteMsgs([id]);
      return this.sys(m.ch, 'A message was removed after people reported it.');
    }
    const chName = (this.channel(m.ch) || {}).name;
    this.ctx.waitUntil(hubStub(this.env).report(this.code(), id, { ch: chName, kind: m.kind, body: m.body, name: m.name, pid: m.pid, n }).catch(() => {}));
  }

  // After a connection ends: tell everyone if that person has no other tab open here.
  gone(a) {
    if (!a || !this.code()) return;
    if (!this.onlinePids().has(a.pid)) {
      if (this.member(a.pid)) this.broadcast({ t: 'presence', pid: a.pid, online: false });
      else this.broadcast({ t: 'gone', pid: a.pid });
    }
    this.touchHub();
    if (!this.sockets().length) this.ctx.storage.setAlarm(+(this.get('active') || Date.now()) + IDLE_MS);
  }

  async alarm() {
    if (this.sockets().length || !this.code()) return;
    const active = +(this.get('active') || 0);
    if (Date.now() - active < IDLE_MS) return this.ctx.storage.setAlarm(active + IDLE_MS);
    const code = this.code();
    await this.destroy('expired');
    await hubStub(this.env).drop(code);
  }
}

// ---------- ChatUser: one object per person ----------

export class ChatUser extends Base {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS servers (code TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT, joined INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS blocked (pid TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE IF NOT EXISTS dms (other TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT, avatar TEXT, last INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS dm_msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, other TEXT NOT NULL, mid TEXT NOT NULL, mine INTEGER NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, edited INTEGER, ts INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS dm_other ON dm_msgs (other, id);
      CREATE UNIQUE INDEX IF NOT EXISTS dm_mid ON dm_msgs (other, mid);
    `);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  // ---- RPC ----

  profile() {
    const pid = this.get('pid'), name = this.get('name');
    return pid && name ? { pid, name, color: this.get('color'), avatar: this.get('avatar') } : null;
  }

  setProfile(pid, name, color, avatar) {
    const n = cleanName(name);
    if (n.error) return { error: 'name', detail: n.error };
    this.set('pid', pid);
    this.set('name', n.name);
    this.set('color', COLORS.includes(color) ? color : colorFor(pid));
    this.set('avatar', EMOJI.has(avatar) ? avatar : '');
    const me = this.profile();
    this.broadcast({ t: 'me', me });
    return { me };
  }

  serverList() { return this.rows('SELECT code, name, icon FROM servers ORDER BY joined'); }
  serverCodes() { return this.serverList().map(s => s.code); }
  canJoin() { return this.serverList().length < MAX_JOINED; }

  addServer(code, name, icon) {
    if (this.rows('SELECT 1 FROM servers WHERE code = ?', code).length) return true;
    if (!this.canJoin()) return false;
    this.sql.exec('INSERT INTO servers VALUES (?, ?, ?, ?)', code, name || code, icon || '', Date.now());
    this.broadcast({ t: 'servers', list: this.serverList(), added: code });
    return true;
  }

  removeServer(code, reason) {
    this.sql.exec('DELETE FROM servers WHERE code = ?', code);
    this.broadcast({ t: 'servers', list: this.serverList(), removed: code, reason });
  }

  shutdown(reason) { for (const ws of this.sockets()) this.shut(ws, reason || 'closed'); }

  isBlocked(pid) { return this.rows('SELECT 1 FROM blocked WHERE pid = ?', pid).length > 0; }
  shares(codes) { const mine = new Set(this.serverCodes()); return (codes || []).some(c => mine.has(c)); }

  // Someone wants to DM this person: only allowed if they share a server and aren't blocked.
  peek(from, codes) {
    if (this.isBlocked(from) || !this.shares(codes)) return null;
    return this.profile();
  }

  deliver(from, codes, m) {
    if (!this.profile()) return { error: 'nodm' };
    if (this.isBlocked(from.pid) || !this.shares(codes)) return { error: 'nodm' };
    this.sql.exec(
      `INSERT INTO dms (other, name, color, avatar, last) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (other) DO UPDATE SET name = excluded.name, color = excluded.color, avatar = excluded.avatar, last = excluded.last, hidden = 0`,
      from.pid, from.name, from.color, from.avatar, m.ts
    );
    const row = this.rows('INSERT INTO dm_msgs (other, mid, mine, kind, body, ts) VALUES (?, ?, 0, ?, ?, ?) RETURNING *', from.pid, m.mid, m.kind, m.body, m.ts)[0];
    this.trim(from.pid);
    this.broadcast({ t: 'dm', pid: from.pid, m: this.pubDm(row), conv: this.conv(from.pid) });
    return { ok: true };
  }

  dmEdit(from, mid, body, edited) {
    this.sql.exec('UPDATE dm_msgs SET body = ?, edited = ? WHERE other = ? AND mid = ? AND mine = 0', body, edited, from, mid);
    this.broadcast({ t: 'dm-edit', pid: from, mid, body, edited });
  }

  dmDelete(from, mid) {
    this.sql.exec('DELETE FROM dm_msgs WHERE other = ? AND mid = ? AND mine = 0', from, mid);
    this.broadcast({ t: 'dm-del', pid: from, mid });
  }

  dmTyping(from) {
    if (!this.isBlocked(from)) this.broadcast({ t: 'dm-typing', pid: from });
  }

  // ---- internals ----

  trim(other) {
    this.sql.exec('DELETE FROM dm_msgs WHERE other = ? AND id IN (SELECT id FROM dm_msgs WHERE other = ? ORDER BY id DESC LIMIT -1 OFFSET ?)', other, other, DM_KEEP);
  }

  pubDm(r) { return { id: r.id, mid: r.mid, mine: !!r.mine, kind: r.kind, body: r.body, edited: r.edited, ts: r.ts }; }

  conv(other) {
    const c = this.rows('SELECT * FROM dms WHERE other = ?', other)[0];
    if (!c) return null;
    const unread = this.rows('SELECT COUNT(*) AS n FROM dm_msgs WHERE other = ? AND mine = 0 AND id > ?', other, c.read)[0].n;
    return { pid: c.other, name: c.name, color: c.color, avatar: c.avatar, last: c.last, unread };
  }

  convs() {
    return this.rows('SELECT other FROM dms WHERE hidden = 0 ORDER BY last DESC LIMIT 50').map(r => this.conv(r.other));
  }

  blockedList() { return this.rows('SELECT pid, name FROM blocked'); }

  fetch(req) {
    const pid = req.headers.get('X-Chat-Pid');
    if (!this.get('pid')) this.set('pid', pid);
    const mine = this.sockets();
    if (mine.length >= TABS + 2) this.shut(mine[0], 'replaced');
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ pid, admin: req.headers.get('X-Chat-Admin') === '1', last: 0 });
    this.send(server, { t: 'hello', me: this.profile(), servers: this.serverList(), dms: this.convs(), blocked: this.blockedList() });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    const p = this.parse(ws, raw);
    if (!p) return;
    const { m, a } = p;
    const notice = (key, extra) => this.send(ws, { t: 'notice', key, ...extra });
    const me = this.profile();
    if (!me) return;
    const other = String(m.pid || '');
    if (!PID_RE.test(other) || other === me.pid) return;

    switch (m.t) {
      case 'dm-open': {
        if (this.isBlocked(other)) return notice('youblocked');
        if (!this.rows('SELECT 1 FROM dms WHERE other = ?', other).length) {
          const them = await userStub(this.env, other).peek(me.pid, this.serverCodes());
          if (!them) return notice('nodm');
          this.sql.exec('INSERT OR IGNORE INTO dms (other, name, color, avatar, last) VALUES (?, ?, ?, ?, ?)', other, them.name, them.color, them.avatar, Date.now());
        }
        this.sql.exec('UPDATE dms SET hidden = 0 WHERE other = ?', other);
        this.broadcast({ t: 'dms', list: this.convs() });
        return this.send(ws, { t: 'dm-opened', pid: other });
      }

      case 'dm-hist': {
        const b = Number.isInteger(+m.before) && +m.before > 0 ? +m.before : Number.MAX_SAFE_INTEGER;
        const list = this.rows('SELECT * FROM dm_msgs WHERE other = ? AND id < ? ORDER BY id DESC LIMIT ?', other, b, PAGE + 1);
        return this.send(ws, { t: 'dm-hist', pid: other, before: +m.before || 0, msgs: list.slice(0, PAGE).reverse().map(r => this.pubDm(r)), more: list.length > PAGE });
      }

      case 'dm-say':
      case 'dm-sticker': {
        if (this.isBlocked(other)) return notice('youblocked');
        if (!this.rows('SELECT 1 FROM dms WHERE other = ?', other).length) return notice('nodm');
        const now = Date.now();
        const muted = +(this.get('muted') || 0);
        if (muted > now) return notice('muted', { until: muted });
        const b = readBody(m);
        if (!b) return;
        if (b.error) return notice(b.error);
        if (!a.admin) {
          const f = flood(a, other + ':' + b.kind + ':' + b.body.toLowerCase(), now, GAP_MS);
          if (f) {
            ws.serializeAttachment(a);
            if (f.key === 'muted') {
              const until = now + f.mins * 60e3;
              this.set('muted', until);
              return notice('muted', { until, auto: true });
            }
            return notice(f.key, f);
          }
        }
        if (b.kind === 'text') {
          const bad = checkText(b.body);
          if (bad) { ws.serializeAttachment(a); return notice(bad); }
        }
        a.last = now;
        ws.serializeAttachment(a);
        const mid = randomHex(8);
        const res = await userStub(this.env, other).deliver(me, this.serverCodes(), { mid, kind: b.kind, body: b.body, ts: now });
        if (!res || !res.ok) return notice('nodm');
        const row = this.rows('INSERT INTO dm_msgs (other, mid, mine, kind, body, ts) VALUES (?, ?, 1, ?, ?, ?) RETURNING *', other, mid, b.kind, b.body, now)[0];
        this.sql.exec('UPDATE dms SET last = ?, hidden = 0, read = ? WHERE other = ?', now, row.id, other);
        this.trim(other);
        return this.broadcast({ t: 'dm', pid: other, m: this.pubDm(row), conv: this.conv(other) });
      }

      case 'dm-edit': {
        const row = this.rows('SELECT * FROM dm_msgs WHERE other = ? AND mid = ? AND mine = 1', other, String(m.mid || ''))[0];
        if (!row || row.kind !== 'text') return;
        const b = readBody({ t: 'say', text: m.text });
        if (!b) return;
        if (b.error) return notice(b.error);
        const bad = checkText(b.body);
        if (bad) return notice(bad);
        const edited = Date.now();
        this.sql.exec('UPDATE dm_msgs SET body = ?, edited = ? WHERE id = ?', b.body, edited, row.id);
        this.broadcast({ t: 'dm-edit', pid: other, mid: row.mid, body: b.body, edited });
        return userStub(this.env, other).dmEdit(me.pid, row.mid, b.body, edited).catch(() => {});
      }

      case 'dm-del': {
        const row = this.rows('SELECT * FROM dm_msgs WHERE other = ? AND mid = ? AND mine = 1', other, String(m.mid || ''))[0];
        if (!row) return;
        this.sql.exec('DELETE FROM dm_msgs WHERE id = ?', row.id);
        this.broadcast({ t: 'dm-del', pid: other, mid: row.mid });
        return userStub(this.env, other).dmDelete(me.pid, row.mid).catch(() => {});
      }

      case 'dm-read': {
        const last = this.rows('SELECT MAX(id) AS id FROM dm_msgs WHERE other = ?', other)[0].id || 0;
        this.sql.exec('UPDATE dms SET read = ? WHERE other = ?', last, other);
        return this.broadcast({ t: 'dms', list: this.convs() });
      }

      case 'dm-typing': {
        const now = Date.now();
        if (now - (a.typed || 0) < TYPING_MS || this.isBlocked(other)) return;
        a.typed = now;
        ws.serializeAttachment(a);
        return userStub(this.env, other).dmTyping(me.pid).catch(() => {});
      }

      case 'dm-report': {
        const row = this.rows('SELECT * FROM dm_msgs WHERE other = ? AND mid = ? AND mine = 0', other, String(m.mid || ''))[0];
        const c = this.conv(other);
        if (!row || !c) return;
        const now = Date.now();
        if (now - (a.rStart || 0) > 60e3) { a.rStart = now; a.rN = 0; }
        if (++a.rN > REPORTS_PER_MIN) { ws.serializeAttachment(a); return; }
        ws.serializeAttachment(a);
        await hubStub(this.env).report('dm', null, { ch: 'DM to ' + me.name, kind: row.kind, body: row.body, name: c.name, pid: other, n: 1 });
        return notice('reported');
      }

      case 'dm-close':
        this.sql.exec('UPDATE dms SET hidden = 1 WHERE other = ?', other);
        return this.broadcast({ t: 'dms', list: this.convs() });

      case 'block': {
        const c = this.conv(other);
        const n = cleanName(m.name);
        this.sql.exec('INSERT OR REPLACE INTO blocked VALUES (?, ?)', other, c ? c.name : n.name || 'Someone');
        this.sql.exec('UPDATE dms SET hidden = 1 WHERE other = ?', other);
        return this.broadcast({ t: 'blocked', list: this.blockedList(), dms: this.convs() });
      }

      case 'unblock':
        this.sql.exec('DELETE FROM blocked WHERE pid = ?', other);
        return this.broadcast({ t: 'blocked', list: this.blockedList(), dms: this.convs() });
    }
  }
}
