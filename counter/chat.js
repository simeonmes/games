// Chat for simeonmes.github.io/games: one public room plus private rooms joined by code.
// Runs in the same free Cloudflare Worker as the view counter (see worker.js).
//
//   GET  /chat/ws?room=public|CODE&uid=…&name=…[&admin=KEY]   WebSocket into a room
//   POST /chat/create   {"uid": …}                              Makes a private room → {"code": …}
//   POST /chat/admin    {"key": …, "action": …}                 Mod panel (needs CHAT_ADMIN_KEY)
//   POST /chat/img?room=…&uid=…   (image bytes)                    Posts an image to a room you're in
//   GET  /chat/img/ROOM/ID                                         An image
//
// ChatHub (one object) keeps the room list, bans and the on/off switch.
// ChatRoom (one object per room) keeps that room's last messages and its live connections.
// Everything is checked here on the server; the page can't skip the filter or the limits.
//
// People are told apart by a random id their browser keeps (uid). The server only ever
// shares a hash of it (pid), so nobody can copy someone else's id. IP addresses are stored
// only as salted hashes and are never sent to anyone.

import { DurableObject } from 'cloudflare:workers';
import { checkText, cleanText } from './filter.js';

const SALT = 'games-chat-v1';
const HISTORY = 100;                 // messages kept per room
const MAX_LEN = 300;                 // characters per message
const GAP_MS = 1500;                 // at most one message per 1.5 s (more with slow mode)
const BURST_N = 8, BURST_MS = 15000; // more than 8 in 15 s → muted for 2 minutes
const ROOM_CAP = 25;                 // people per private room
const PUBLIC_CAP = 400;              // connections in the public room
const TABS = 3;                      // connections per person per room
const IDLE_MS = 24 * 3600 * 1000;    // empty private rooms are deleted after a day
const CREATE_GAP_MS = 2 * 60 * 1000; // one new room per person every 2 minutes
const NET_CREATES_PER_HOUR = 40;     // per network (a whole school shares one)
const MAX_OWNED = 3;                 // open rooms per person
const MAX_ROOMS = 300;
const KICK_MIN = 10;                 // a kick keeps someone out of that room this long
const IMG_MAX = 1024 * 1024;         // bytes per image (the page shrinks photos well below this)
const IMG_KEEP = 30;                 // images kept per room; older ones are deleted
const IMG_GAP_MS = 15000;            // one image every 15 s per person
const REPORT_HIDE = 3;               // reports from 3 different people remove a message
const REPORTS_PER_MIN = 10;
const SLOW_STEPS = [0, 5, 10, 30, 60];
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I mix-ups
const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;
const UID_RE = /^[a-z0-9]{16,40}$/;
const STICKERS = new Set(['gg', 'lol', 'w', 'l', 'hype', 'dead', 'noway', 'goat', 'brain', 'sheesh', 'letsgo', 'brb', 'glhf', 'bruh', 'nice', 'nooo']);
const COLORS = ['#ff8a80', '#ffb74d', '#ffd54f', '#aed581', '#4dd0e1', '#64b5f6', '#a5b4ff', '#ce93d8', '#f48fb1', '#80cbc4', '#e6c39a', '#9be7ff'];
const RESERVED = /(admin|moderator|^mod$|^mods$|staff|official|system|server|owner)/i;

async function hash(s, bytes) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SALT + s));
  return [...new Uint8Array(buf)].slice(0, bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sameKey(given, real) {
  if (!real || !given) return false;
  return (await hash('k:' + given, 32)) === (await hash('k:' + real, 32));
}

const roomStub = (env, room) => env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName('room:' + room));
const hubStub = env => env.CHAT_HUB.get(env.CHAT_HUB.idFromName('hub'));

// Accepts the socket just long enough to say why it can't join, so the page can show it.
// Done inside a Durable Object with the hibernation API, which closes cleanly.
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

export async function handleChat(req, env, url, cors, originOk) {
  const hub = hubStub(env);
  const ip = await hash('ip:' + (req.headers.get('CF-Connecting-IP') || 'local'), 8);
  const refuse = reason => hub.fetch(new Request(url.toString(), { headers: { ...Object.fromEntries(req.headers), 'X-Chat-Refuse': reason } }));
  const json = (body, status = 200) => Response.json(body, { status, headers: { ...cors, 'Cache-Control': 'no-store' } });

  if (url.pathname === '/chat/ws') {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    if (!originOk) return new Response('forbidden', { status: 403 });
    const room = url.searchParams.get('room') || '';
    const uid = url.searchParams.get('uid') || '';
    if (!(room === 'public' || CODE_RE.test(room)) || !UID_RE.test(uid)) return refuse('bad');
    const pid = await hash('uid:' + uid, 6);

    let admin = false;
    const key = url.searchParams.get('admin');
    if (key) admin = await hub.adminTry(ip, await sameKey(key, env.CHAT_ADMIN_KEY));

    if (!admin) {
      const gate = await hub.gate(ip, pid, room);
      if (!gate.ok) return refuse(gate.reason);
    } else if (room !== 'public' && !(await hub.exists(room))) {
      return refuse('noroom');
    }

    url.searchParams.delete('admin');
    url.searchParams.delete('uid');
    const headers = new Headers(req.headers);
    headers.set('X-Chat-Pid', pid);
    headers.set('X-Chat-Ip', ip);
    headers.set('X-Chat-Room', room);
    headers.set('X-Chat-Admin', admin ? '1' : '0');
    headers.set('X-Chat-Images', admin || (await hub.imagesOn()) ? '1' : '0');
    return roomStub(env, room).fetch(new Request(url.toString(), { headers }));
  }

  const img = url.pathname.match(/^\/chat\/img\/(public|[A-HJ-NP-Z2-9]{6})\/([0-9a-f]{16})$/);
  if (img && req.method === 'GET') {
    return roomStub(env, img[1]).fetch(new Request(url.toString(), { headers: { 'X-Chat-Op': 'img-get', 'X-Chat-Img': img[2] } }));
  }

  if (req.method !== 'POST') return new Response('not found', { status: 404 });
  if (!originOk) return new Response('forbidden', { status: 403 });

  if (url.pathname === '/chat/img') {
    const room = url.searchParams.get('room') || '';
    const uid = url.searchParams.get('uid') || '';
    if (!(room === 'public' || CODE_RE.test(room)) || !UID_RE.test(uid)) return json({ error: 'bad' }, 400);
    if (+(req.headers.get('Content-Length') || 0) > IMG_MAX) return json({ error: 'big' }, 413);
    const pid = await hash('uid:' + uid, 6);
    const gate = await hub.gate(ip, pid, room);
    if (!gate.ok) return json({ error: gate.reason }, 403);
    if (!gate.images) return json({ error: 'off' }, 403);
    const res = await roomStub(env, room).fetch(new Request(url.toString(), {
      method: 'POST',
      body: await req.arrayBuffer(),
      headers: { 'X-Chat-Op': 'img', 'X-Chat-Pid': pid, 'X-Chat-Ip': ip }
    }));
    return json(await res.json(), res.status);
  }

  const body = await readJson(req);

  if (url.pathname === '/chat/create') {
    if (!UID_RE.test(body.uid || '')) return json({ error: 'bad' }, 400);
    return json(await hub.create(ip, await hash('uid:' + body.uid, 6)));
  }

  if (url.pathname === '/chat/admin') {
    if (!env.CHAT_ADMIN_KEY) return json({ error: 'nokey' }, 403);
    const ok = await hub.adminTry(ip, await sameKey(String(body.key || ''), env.CHAT_ADMIN_KEY));
    if (!ok) return json({ error: 'key' }, 403);
    return json(await hub.admin(String(body.action || 'status'), body));
  }

  return new Response('not found', { status: 404 });
}

export class ChatHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, owner TEXT NOT NULL, created INTEGER NOT NULL, active INTEGER NOT NULL, users INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS bans (target TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS creates (ip TEXT NOT NULL, pid TEXT NOT NULL, ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS admin_fails (ip TEXT PRIMARY KEY, n INTEGER NOT NULL, ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS reports (room TEXT NOT NULL, id INTEGER NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, name TEXT, pid TEXT, n INTEGER NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (room, id));
    `);
  }

  rows(q, ...args) { return this.sql.exec(q, ...args).toArray(); }

  fetch(req) {
    return refuseIn(this.ctx, req.headers.get('X-Chat-Refuse') || 'bad');
  }
  webSocketMessage() {}
  webSocketClose(ws) { try { ws.close(1000, 'bye'); } catch (e) {} }

  enabled() {
    const r = this.rows("SELECT v FROM kv WHERE k = 'enabled'")[0];
    return !r || r.v !== '0';
  }

  imagesOn() {
    const r = this.rows("SELECT v FROM kv WHERE k = 'images'")[0];
    return !r || r.v !== '0';
  }

  report(room, m) {
    this.sql.exec('INSERT OR REPLACE INTO reports VALUES (?, ?, ?, ?, ?, ?, ?, ?)', room, m.id, m.kind, m.body, m.name, m.pid, m.n, Date.now());
  }

  unreport(room, ids) {
    for (const id of ids) this.sql.exec('DELETE FROM reports WHERE room = ? AND id = ?', room, id);
  }

  banned(ip, pid) {
    return this.rows('SELECT 1 FROM bans WHERE target IN (?, ?)', 'ip:' + ip, 'pid:' + pid).length > 0;
  }

  prune() {
    // Rooms delete themselves after a quiet day; this catches any that never got the chance.
    this.sql.exec('DELETE FROM rooms WHERE (users = 0 AND active < ?) OR active < ?', Date.now() - IDLE_MS - 3600e3, Date.now() - 7 * IDLE_MS);
  }

  exists(room) {
    return this.rows('SELECT 1 FROM rooms WHERE code = ?', room).length > 0;
  }

  gate(ip, pid, room) {
    if (!this.enabled()) return { ok: false, reason: 'closed' };
    if (this.banned(ip, pid)) return { ok: false, reason: 'banned' };
    if (room !== 'public' && !this.exists(room)) return { ok: false, reason: 'noroom' };
    return { ok: true, images: this.imagesOn() };
  }

  async create(ip, pid) {
    if (!this.enabled()) return { error: 'closed' };
    if (this.banned(ip, pid)) return { error: 'banned' };
    const now = Date.now();
    this.prune();
    this.sql.exec('DELETE FROM creates WHERE ts < ?', now - 3600e3);
    const last = this.rows('SELECT MAX(ts) AS t FROM creates WHERE pid = ?', pid)[0].t;
    if (last && now - last < CREATE_GAP_MS) return { error: 'wait', wait: Math.ceil((CREATE_GAP_MS - (now - last)) / 1000) };
    if (this.rows('SELECT COUNT(*) AS n FROM creates WHERE ip = ?', ip)[0].n >= NET_CREATES_PER_HOUR) return { error: 'busy' };
    if (this.rows('SELECT COUNT(*) AS n FROM rooms WHERE owner = ?', pid)[0].n >= MAX_OWNED) return { error: 'owned' };
    if (this.rows('SELECT COUNT(*) AS n FROM rooms')[0].n >= MAX_ROOMS) return { error: 'full' };

    let code;
    do {
      const bytes = crypto.getRandomValues(new Uint8Array(6));
      code = Array.from(bytes, b => CODE_CHARS[b % CODE_CHARS.length]).join('');
    } while (this.exists(code));

    await roomStub(this.env, code).setup(code, pid);
    this.sql.exec('INSERT INTO rooms (code, owner, created, active, users) VALUES (?, ?, ?, ?, 0)', code, pid, now, now);
    this.sql.exec('INSERT INTO creates VALUES (?, ?, ?)', ip, pid, now);
    return { code };
  }

  touch(code, users) {
    this.sql.exec('UPDATE rooms SET active = ?, users = ? WHERE code = ?', Date.now(), users, code);
  }

  drop(code) {
    this.sql.exec('DELETE FROM rooms WHERE code = ?', code);
    this.sql.exec('DELETE FROM reports WHERE room = ?', code);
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
    this.ctx.waitUntil(this.everyRoom(r => r.kickBanned(network ? ip : null, pid)));
    return true;
  }

  async everyRoom(fn) {
    const codes = ['public', ...this.rows('SELECT code FROM rooms').map(r => r.code)];
    await Promise.allSettled(codes.map(c => fn(roomStub(this.env, c))));
  }

  status() {
    this.prune();
    this.sql.exec("DELETE FROM reports WHERE room != 'public' AND room NOT IN (SELECT code FROM rooms)");
    return {
      enabled: this.enabled(),
      images: this.imagesOn(),
      reports: this.rows('SELECT room, id, kind, body, name, n, ts FROM reports ORDER BY ts DESC LIMIT 100'),
      rooms: this.rows('SELECT code, created, active, users FROM rooms ORDER BY users DESC, active DESC'),
      bans: this.rows('SELECT target, kind, name, created FROM bans ORDER BY created DESC LIMIT 300')
    };
  }

  async admin(action, a) {
    if (action === 'enable') {
      const on = !!a.on;
      this.sql.exec("INSERT OR REPLACE INTO kv VALUES ('enabled', ?)", on ? '1' : '0');
      if (!on) await this.everyRoom(r => r.shutdown());
    } else if (action === 'images') {
      this.sql.exec("INSERT OR REPLACE INTO kv VALUES ('images', ?)", a.on ? '1' : '0');
    } else if (action === 'delmsg' || action === 'dismiss') {
      const room = String(a.room || ''), id = +a.id;
      if (action === 'delmsg' && (room === 'public' || this.exists(room))) await roomStub(this.env, room).adminDelete(id);
      this.unreport(room, [id]);
    } else if (action === 'unban') {
      this.sql.exec('DELETE FROM bans WHERE target = ?', String(a.target || ''));
    } else if (action === 'clear') {
      const code = String(a.code || '');
      if (code === 'public' || this.exists(code)) await roomStub(this.env, code).adminClear();
      this.sql.exec('DELETE FROM reports WHERE room = ?', code);
    } else if (action === 'delete') {
      const code = String(a.code || '');
      if (this.exists(code)) {
        await roomStub(this.env, code).destroy('deleted');
        this.drop(code);
      }
    }
    return this.status();
  }
}

export class ChatRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, pid TEXT NOT NULL, ip TEXT, name TEXT NOT NULL, color TEXT NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS blocks (pid TEXT NOT NULL, kind TEXT NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (pid, kind));
      CREATE TABLE IF NOT EXISTS members (pid TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS imgs (id TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL, pid TEXT NOT NULL, ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS reports (msg INTEGER NOT NULL, reporter TEXT NOT NULL, PRIMARY KEY (msg, reporter));
    `);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  rows(q, ...args) { return this.sql.exec(q, ...args).toArray(); }
  get(k) { const r = this.rows('SELECT v FROM meta WHERE k = ?', k)[0]; return r ? r.v : null; }
  set(k, v) { this.sql.exec('INSERT OR REPLACE INTO meta VALUES (?, ?)', k, String(v)); }

  code() { return this.get('code'); }
  isPublic() { return this.code() === 'public'; }
  settings() { return { slow: +(this.get('slow') || 0), locked: this.get('locked') === '1' }; }

  blockedUntil(pid, kind) {
    const r = this.rows('SELECT until FROM blocks WHERE pid = ? AND kind = ?', pid, kind)[0];
    return r && r.until > Date.now() ? r.until : 0;
  }

  block(pid, kind, mins) {
    const until = Date.now() + mins * 60e3;
    this.sql.exec('INSERT OR REPLACE INTO blocks VALUES (?, ?, ?)', pid, kind, until);
    return until;
  }

  sockets(except) {
    return this.ctx.getWebSockets().filter(ws => ws !== except && ws.readyState === WebSocket.OPEN && ws.deserializeAttachment());
  }

  users(except) {
    const rank = { admin: 3, owner: 2, '': 1 };
    const byPid = new Map();
    for (const ws of this.sockets(except)) {
      const a = ws.deserializeAttachment();
      const u = { pid: a.pid, name: a.name, color: a.color, role: a.role };
      const had = byPid.get(a.pid);
      if (!had || rank[u.role] > rank[had.role]) byPid.set(a.pid, u);
    }
    return [...byPid.values()];
  }

  send(ws, msg) {
    try { ws.send(JSON.stringify(msg)); } catch (e) {}
  }

  broadcast(msg, except) {
    const s = JSON.stringify(msg);
    for (const ws of this.sockets(except)) { try { ws.send(s); } catch (e) {} }
  }

  sys(text) { this.broadcast({ t: 'sys', text, ts: Date.now() }); }

  history() {
    return this.rows('SELECT id, pid, name, color, role, kind, body, ts FROM msgs ORDER BY id DESC LIMIT ?', HISTORY).reverse();
  }

  touchHub() {
    if (this.isPublic() || !this.code()) return;
    this.ctx.waitUntil(hubStub(this.env).touch(this.code(), this.users().length).catch(() => {}));
  }

  // ---- RPC from the hub ----

  setup(code, owner) {
    this.wipe();
    this.set('code', code);
    this.set('owner', owner);
    // Rooms nobody joins still get cleaned up.
    this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
  }

  kickBanned(ip, pid) {
    for (const ws of this.sockets()) {
      const a = ws.deserializeAttachment();
      if (a.pid === pid || (ip && a.ip === ip)) this.shut(ws, 'banned');
    }
    this.purge(pid, ip);
  }

  shutdown() {
    for (const ws of this.sockets()) this.shut(ws, 'closed');
  }

  adminClear() {
    this.clearAll();
  }

  adminDelete(id) {
    this.deleteMsgs([+id]);
  }

  destroy(reason) {
    for (const ws of this.sockets()) this.shut(ws, reason);
    this.wipe();
  }

  // ---- internals ----

  wipe() {
    this.sql.exec('DELETE FROM msgs; DELETE FROM meta; DELETE FROM blocks; DELETE FROM members; DELETE FROM imgs; DELETE FROM reports;');
    this.ctx.storage.deleteAlarm();
  }

  shut(ws, reason, extra) {
    const a = ws.deserializeAttachment();
    this.send(ws, { t: 'refused', reason, ...extra });
    ws.serializeAttachment(null);
    try { ws.close(4001, reason); } catch (e) {}
    this.gone(a);
  }

  purge(pid, ip) {
    this.deleteMsgs(this.rows('SELECT id FROM msgs WHERE pid = ? OR (? IS NOT NULL AND ip = ?)', pid, ip, ip).map(r => r.id));
  }

  // Deletes messages along with their images and reports, and tells everyone.
  deleteMsgs(ids) {
    ids = ids.filter(id => Number.isInteger(id));
    if (!ids.length) return;
    let reported = false;
    for (const id of ids) {
      const m = this.rows('SELECT kind, body FROM msgs WHERE id = ?', id)[0];
      if (m && m.kind === 'image') this.sql.exec('DELETE FROM imgs WHERE id = ?', m.body);
      if (this.rows('SELECT 1 FROM reports WHERE msg = ? LIMIT 1', id).length) reported = true;
      this.sql.exec('DELETE FROM reports WHERE msg = ?', id);
      this.sql.exec('DELETE FROM msgs WHERE id = ?', id);
    }
    this.broadcast({ t: 'del', ids });
    if (reported) this.ctx.waitUntil(hubStub(this.env).unreport(this.code(), ids).catch(() => {}));
  }

  clearAll() {
    this.sql.exec('DELETE FROM msgs; DELETE FROM imgs; DELETE FROM reports;');
    this.broadcast({ t: 'clear' });
  }

  // Stores a message, keeps only the newest ones, and sends it to everyone.
  post(a, kind, body, now) {
    const row = this.rows(
      'INSERT INTO msgs (pid, ip, name, color, role, kind, body, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, pid, name, color, role, kind, body, ts',
      a.pid, a.ip, a.name, a.color, a.role, kind, body, now
    )[0];
    this.broadcast({ t: 'msg', m: row });
    const old = this.rows('SELECT id FROM msgs WHERE id <= ?', row.id - HISTORY).map(r => r.id);
    const extraImgs = this.rows("SELECT id FROM msgs WHERE kind = 'image' ORDER BY id DESC LIMIT -1 OFFSET ?", IMG_KEEP).map(r => r.id);
    this.deleteMsgs([...new Set([...old, ...extraImgs])]);
    return row;
  }

  async upload(req) {
    const pid = req.headers.get('X-Chat-Pid');
    const json = (body, status = 200) => Response.json(body, { status });
    const ws = this.sockets().find(s => s.deserializeAttachment().pid === pid);
    if (!ws) return json({ error: 'offline' }, 403);
    const a = ws.deserializeAttachment();
    const now = Date.now();

    const muted = this.blockedUntil(pid, 'mute');
    if (muted) return json({ error: 'muted', until: muted }, 403);
    if (a.role !== 'admin') {
      const gap = Math.max(IMG_GAP_MS, this.settings().slow * 1000);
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
    this.post(a, 'image', id, now);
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
    const room = req.headers.get('X-Chat-Room');
    const admin = req.headers.get('X-Chat-Admin') === '1';

    if (room === 'public' && !this.code()) this.set('code', 'public');
    if (this.code() !== room) return refuseIn(this.ctx, 'noroom');

    const n = cleanName(url.searchParams.get('name'));
    if (n.error) return refuseIn(this.ctx, 'name', { detail: n.error });

    const pub = room === 'public';
    const owner = !pub && this.get('owner') === pid;
    if (!admin) {
      const kicked = this.blockedUntil(pid, 'kick');
      if (kicked) return refuseIn(this.ctx, 'kicked', { until: kicked });
      const live = this.sockets();
      const present = live.some(ws => ws.deserializeAttachment().pid === pid);
      if (pub ? live.length >= PUBLIC_CAP : (!present && this.users().length >= ROOM_CAP)) return refuseIn(this.ctx, 'full');
      const member = this.rows('SELECT 1 FROM members WHERE pid = ?', pid).length > 0;
      if (!pub && this.settings().locked && !owner && !member) return refuseIn(this.ctx, 'locked');
    }

    // Too many tabs open in this room: drop the oldest.
    const mine = this.sockets().filter(ws => ws.deserializeAttachment().pid === pid);
    if (mine.length >= TABS) this.shut(mine[0], 'replaced');

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const me = { pid, name: n.name, color: colorFor(pid), role: admin ? 'admin' : owner ? 'owner' : '' };
    const wasHere = this.users(server).some(u => u.pid === pid);
    server.serializeAttachment({ ...me, ip, last: 0, lastText: '', dup: 0, bStart: 0, bN: 0 });

    if (!pub) {
      this.sql.exec('INSERT OR IGNORE INTO members VALUES (?)', pid);
      this.ctx.storage.deleteAlarm();
    }

    this.send(server, {
      t: 'hello',
      room,
      me,
      users: this.users(),
      msgs: this.history(),
      ...this.settings(),
      images: req.headers.get('X-Chat-Images') !== '0',
      muted: this.blockedUntil(pid, 'mute')
    });
    if (!wasHere) this.broadcast({ t: 'join', u: me }, server);
    this.touchHub();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 2000) return;
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    const a = ws.deserializeAttachment();
    if (!a) return;
    const mod = a.role === 'admin' || a.role === 'owner';
    const pub = this.isPublic();

    switch (m.t) {
      case 'say':
      case 'sticker':
        return this.say(ws, a, m, mod);

      case 'del':
        if (!mod) return;
        return this.deleteMsgs([+m.id]);

      case 'clear':
        if (!mod) return;
        this.clearAll();
        return this.sys(`${a.name} cleared the chat.`);

      case 'report':
        return this.report(ws, a, +m.id);

      case 'slow': {
        const secs = +m.secs;
        if (!mod || !SLOW_STEPS.includes(secs)) return;
        this.set('slow', secs);
        this.broadcast({ t: 'settings', ...this.settings() });
        return this.sys(secs ? `Slow mode is on: one message every ${secs} seconds.` : 'Slow mode is off.');
      }

      case 'lock':
        if (!mod || pub) return;
        this.set('locked', m.on ? '1' : '0');
        this.broadcast({ t: 'settings', ...this.settings() });
        return this.sys(m.on ? 'Room locked. Only people who have been here before can join.' : 'Room unlocked. Anyone with the code can join.');

      case 'close':
        if (!mod || pub) return;
        await hubStub(this.env).drop(this.code());
        return this.destroy('deleted');
    }

    // The rest act on another person.
    const target = String(m.pid || '');
    if (!mod || !/^[0-9a-f]{12}$/.test(target) || target === a.pid) return;
    const theirs = this.sockets().filter(s => s.deserializeAttachment().pid === target);
    const info = theirs[0] ? theirs[0].deserializeAttachment()
      : this.rows('SELECT name, role, ip FROM msgs WHERE pid = ? ORDER BY id DESC LIMIT 1', target)[0];
    if (!info) return;
    if (info.role === 'admin' || (info.role === 'owner' && a.role !== 'admin')) return;

    if (m.t === 'mute') {
      const mins = Math.max(1, Math.min(1440, Math.round(+m.mins || 5)));
      const until = this.block(target, 'mute', mins);
      for (const s of theirs) this.send(s, { t: 'muted', until });
      this.sys(`${info.name} was muted for ${mins >= 60 ? Math.round(mins / 60) + ' hour' + (mins >= 120 ? 's' : '') : mins + ' min'}.`);
    } else if (m.t === 'unmute') {
      this.sql.exec("DELETE FROM blocks WHERE pid = ? AND kind = 'mute'", target);
      for (const s of theirs) this.send(s, { t: 'muted', until: 0 });
      this.sys(`${info.name} can talk again.`);
    } else if (m.t === 'kick') {
      const until = this.block(target, 'kick', KICK_MIN);
      this.sql.exec('DELETE FROM members WHERE pid = ?', target);
      for (const s of theirs) this.shut(s, 'kicked', { until });
      this.sys(`${info.name} was kicked.`);
    } else if (m.t === 'ban' && a.role === 'admin') {
      const network = !!m.network;
      await hubStub(this.env).ban(info.ip, target, info.name, network);
      for (const s of theirs) this.shut(s, 'banned');
      this.purge(target, network ? info.ip : null);
      this.sys(`${info.name} was banned.`);
    }
  }

  say(ws, a, m, mod) {
    const now = Date.now();
    const notice = (key, extra) => this.send(ws, { t: 'notice', key, ...extra });

    const muted = this.blockedUntil(a.pid, 'mute');
    if (muted) return notice('muted', { until: muted });

    let kind, body;
    if (m.t === 'sticker') {
      if (!STICKERS.has(m.id)) return;
      kind = 'sticker';
      body = m.id;
    } else {
      kind = 'text';
      body = cleanText(m.text);
      if (!body) return;
      if (body.length > MAX_LEN) return notice('long');
    }

    if (a.role !== 'admin') {
      const gap = mod ? GAP_MS / 2 : Math.max(GAP_MS, this.settings().slow * 1000);
      if (now - a.last < gap) return notice('slow', { wait: gap - (now - a.last) });
      if (now - a.bStart > BURST_MS) { a.bStart = now; a.bN = 0; }
      a.bN++;
      if (a.bN > BURST_N) {
        ws.serializeAttachment(a);
        return notice('muted', { until: this.block(a.pid, 'mute', 2), auto: true });
      }
      const key = kind + ':' + body.toLowerCase();
      if (key === a.lastText) {
        a.dup++;
        if (a.dup >= 4) {
          ws.serializeAttachment(a);
          return notice('muted', { until: this.block(a.pid, 'mute', 1), auto: true });
        }
        if (a.dup >= 2) { ws.serializeAttachment(a); return notice('dup'); }
      } else {
        a.dup = 0;
      }
      a.lastText = key;
    }

    if (kind === 'text') {
      const bad = checkText(body);
      if (bad) { ws.serializeAttachment(a); return notice(bad); }
    }

    a.last = now;
    ws.serializeAttachment(a);
    this.post(a, kind, body, now);
  }

  // Anyone can report a message. The mods see it in Mod tools, and once REPORT_HIDE
  // different people report the same message it's removed automatically.
  report(ws, a, id) {
    const m = this.rows('SELECT id, pid, name, role, kind, body FROM msgs WHERE id = ?', id)[0];
    if (!m || m.pid === a.pid) return;
    const now = Date.now();
    if (now - (a.rStart || 0) > 60e3) { a.rStart = now; a.rN = 0; }
    if (++a.rN > REPORTS_PER_MIN) { ws.serializeAttachment(a); return; }
    ws.serializeAttachment(a);
    this.sql.exec('INSERT OR IGNORE INTO reports VALUES (?, ?)', id, a.pid);
    const n = this.rows('SELECT COUNT(*) AS n FROM reports WHERE msg = ?', id)[0].n;
    this.send(ws, { t: 'notice', key: 'reported' });
    if (n >= REPORT_HIDE && m.role !== 'admin') {
      this.deleteMsgs([id]);
      return this.sys('A message was removed after people reported it.');
    }
    this.ctx.waitUntil(hubStub(this.env).report(this.code(), { id, kind: m.kind, body: m.body, name: m.name, pid: m.pid, n }).catch(() => {}));
  }

  webSocketClose(ws) { this.left(ws); }
  webSocketError(ws) { this.left(ws); }

  left(ws) {
    const a = ws.deserializeAttachment();
    ws.serializeAttachment(null);
    try { ws.close(1000, 'bye'); } catch (e) {}
    this.gone(a);
  }

  // After a connection ends: tell the room if that person has no other tab open here.
  gone(a) {
    if (!a) return;
    if (!this.users().some(u => u.pid === a.pid)) this.broadcast({ t: 'leave', pid: a.pid });
    if (!this.isPublic()) {
      this.touchHub();
      if (!this.sockets().length) this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    }
  }

  async alarm() {
    if (this.sockets().length || this.isPublic() || !this.code()) return;
    const code = this.code();
    this.wipe();
    await hubStub(this.env).drop(code);
  }
}
