// View counter for simeonmes.github.io/games, run as a free Cloudflare Worker.
// The site's own script (../site.js) talks to it, so ad-block lists don't know it.
// One Durable Object holds every count, so simultaneous views never overwrite each other.
//
//   GET  /s?path=…&vid=…&new=1   WebSocket. new=1 counts a view; the socket stays open
//                                while the page is open, which is how "on now" is counted.
//   POST /p                      Fallback when WebSockets fail: {"path": …, "vid": …}
//   GET  /summary[?page=…]       JSON: on now, today, all time, per page views and unique
//                                visitors, and 30 days of history for one page (or the site).
//   GET  /counts                 JSON: all-time views per page, for the badges on the hub.
//   POST /krillion/miss          Krillion answers the bank didn't accept (krillion/js/misses.js):
//                                {"vid": …, "misses": [{"q": prompt, "a": answer}, …]}
//   POST /krillion/misses        The collected misses, for krillion/misses.html. Needs the mod
//                                key: {"key": …, "action": "list"} or {…, "action": "delete", "q", "a"}
//   POST /feedback               {"path", "q", "text", "rating"} from the feedback box (site.js).
//                                Read and deleted in chat's Mod tools (see ChatHub.admin).
//   GET  /krillion/room/<code>   WebSocket for a Krillion live room; see krillion-room.js.
//   /chat/…                      The chat; see chat.js.

import { DurableObject } from 'cloudflare:workers';
import { handleChat, modKeyOk } from './chat.js';
import { checkWords, cleanText } from './filter.js';

export { ChatHub, ChatServer, ChatUser } from './chat.js';
export { KrillionRoom } from './krillion-room.js';

const LIVE_TIMEOUT_MS = 75 * 1000; // site.js pings every 30s; two missed pings = gone
// Feedback box: what people can answer, and limits so nobody can flood it.
const FEEDBACK_QS = new Set(['games', 'site', 'add', 'bug', 'other']);
const FEEDBACK_MAX = 500;       // characters per message
const FEEDBACK_GAP_MS = 30000;  // one message every 30 s per network
const FEEDBACK_PER_DAY = 20;    // per network per day
const FEEDBACK_KEEP = 1000;     // messages kept; older ones are deleted
const BOT_UA = /bot|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|curl|wget|python|node-fetch|go-http/i;

// Krillion misses. Limits keep a script from filling the database.
const MISS_BODY_MAX = 8000;        // bytes per request
const MISS_PER_REQUEST = 20;
const MISS_PER_PLAYER_DAY = 300;   // misses one browser can add per day
const MISS_NEW_PER_DAY = 20000;    // new (prompt, answer) rows per day for the whole site

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const allowed = env.ALLOWED_ORIGINS.split(',').map(s => s.trim());
    const origin = req.headers.get('Origin') || '';
    const cors = { 'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0], 'Vary': 'Origin' };
    const counter = env.COUNTER.get(env.COUNTER.idFromName('site'));

    if (req.method === 'OPTIONS') {
      return new Response(null, { headers: { ...cors, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type' } });
    }
    if (url.pathname.startsWith('/chat/')) {
      return handleChat(req, env, url, cors, allowed.includes(origin));
    }
    if (url.pathname === '/summary' && req.method === 'GET') {
      const res = await counter.fetch(req);
      return new Response(res.body, { headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    }
    if (url.pathname === '/counts' && req.method === 'GET') {
      const res = await counter.fetch(req);
      // Browsers reuse this for 5 minutes, so reloading the hub doesn't spend a request each time.
      return new Response(res.body, { headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } });
    }
    const room = url.pathname.match(/^\/krillion\/room\/(\d{6})$/);
    if (room) {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
      if (!allowed.includes(origin)) return new Response('forbidden', { status: 403 });
      return env.KRILLION_ROOM.get(env.KRILLION_ROOM.idFromName('room:' + room[1])).fetch(req);
    }
    if (url.pathname === '/krillion/miss' && req.method === 'POST') {
      if (!allowed.includes(origin)) return new Response('forbidden', { status: 403 });
      if (BOT_UA.test(req.headers.get('User-Agent') || '')) return new Response(null, { status: 204, headers: cors });
      const body = await req.text();
      if (body.length > MISS_BODY_MAX) return new Response('too big', { status: 413, headers: cors });
      await counter.fetch(new Request('https://counter/krillion/miss', { method: 'POST', body }));
      return new Response(null, { status: 204, headers: cors });
    }
    if (url.pathname === '/krillion/misses' && req.method === 'POST') {
      let body = {};
      try { body = JSON.parse(await req.text()); } catch (e) {}
      const json = (data, status = 200) => Response.json(data, { status, headers: { ...cors, 'Cache-Control': 'no-store' } });
      if (!env.CHAT_ADMIN_KEY) return json({ error: 'nokey' }, 403);
      if (!(await modKeyOk(req, env, body.key))) return json({ error: 'key' }, 403);
      // The Counter object is only reachable from here, so this inner request is already checked.
      const res = await counter.fetch(new Request('https://counter/krillion/misses', { method: 'POST', body: JSON.stringify(body) }));
      return json(await res.json(), res.status);
    }
    if (url.pathname === '/feedback' && req.method === 'POST') {
      if (!allowed.includes(origin)) return new Response('forbidden', { status: 403 });
      if (BOT_UA.test(req.headers.get('User-Agent') || '')) return new Response(null, { status: 204, headers: cors });
      // The network is kept only as a salted hash that changes daily, just to apply the limits.
      const ip = await sha('fb:' + today() + ':' + (req.headers.get('CF-Connecting-IP') || 'local'));
      let body = {};
      try { body = JSON.parse(await req.text()); } catch (e) {}
      const r = await counter.feedbackAdd(ip, body);
      return Response.json(r, { status: r.ok ? 200 : 400, headers: { ...cors, 'Cache-Control': 'no-store' } });
    }
    if (url.pathname === '/s' || url.pathname === '/p') {
      // Browsers always send Origin on these, so this keeps other sites from adding views.
      if (!allowed.includes(origin)) return new Response('forbidden', { status: 403 });
      if (BOT_UA.test(req.headers.get('User-Agent') || '')) return new Response(null, { status: 204, headers: cors });
      const res = await counter.fetch(req);
      return res.webSocket ? res : new Response(res.body, { status: res.status, headers: cors });
    }
    return new Response('not found', { status: 404 });
  }
};

function cleanPath(p) {
  p = String(p || '/').split(/[?#]/)[0].replace(/index\.html$/, '');
  return p.startsWith('/') ? p.slice(0, 200) : '/';
}

function cleanVid(v) {
  return /^[a-z0-9]{8,40}$/.test(v || '') ? v : null;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

async function sha(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('games-feedback-v1' + s));
  return [...new Uint8Array(buf)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}

export class Counter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS views (day TEXT NOT NULL, path TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, path));
      CREATE TABLE IF NOT EXISTS day_visitors (day TEXT NOT NULL, vid TEXT NOT NULL, PRIMARY KEY (day, vid));
      CREATE TABLE IF NOT EXISTS visitors (vid TEXT PRIMARY KEY);

      -- Unique visitors per page. A "visitor" is one browser (the id site.js keeps in localStorage).
      -- page_day_visitors only needs today's rows to spot repeats, so older days are deleted;
      -- the counts themselves are kept in page_uniques (per day) and page_unique_totals (all time).
      CREATE TABLE IF NOT EXISTS page_day_visitors (day TEXT NOT NULL, path TEXT NOT NULL, vid TEXT NOT NULL, PRIMARY KEY (day, path, vid));
      CREATE TABLE IF NOT EXISTS page_visitors (path TEXT NOT NULL, vid TEXT NOT NULL, PRIMARY KEY (path, vid));
      CREATE TABLE IF NOT EXISTS page_uniques (day TEXT NOT NULL, path TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, path));
      CREATE TABLE IF NOT EXISTS page_unique_totals (path TEXT PRIMARY KEY, n INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

      -- Krillion answers the bank didn't accept. n counts player-days: one browser typing the
      -- same answer to the same prompt on one day counts once. miss_day holds today's browser
      -- ids only, to spot those repeats; older days are deleted.
      CREATE TABLE IF NOT EXISTS misses (q TEXT NOT NULL, a TEXT NOT NULL, n INTEGER NOT NULL, first TEXT NOT NULL, last TEXT NOT NULL, PRIMARY KEY (q, a));
      CREATE TABLE IF NOT EXISTS miss_day (day TEXT NOT NULL, vid TEXT NOT NULL, q TEXT NOT NULL, a TEXT NOT NULL, PRIMARY KEY (day, vid, q, a));

      -- Feedback box. ip is a daily-changing hash, used only for the limits.
      CREATE TABLE IF NOT EXISTS feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, path TEXT NOT NULL, q TEXT NOT NULL, text TEXT NOT NULL, rating INTEGER NOT NULL DEFAULT 0, ip TEXT NOT NULL);
    `);
    // Per-page unique counts started when this code was deployed; the views page says since when.
    this.sql.exec("INSERT OR IGNORE INTO meta VALUES ('uniques_since', ?)", today());
    this.prunedDay = null;
    this.missPrunedDay = null;
    // Pings are answered without waking this object; the timestamp shows the page is still there.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  record(path, vid) {
    const day = today();
    this.sql.exec('INSERT INTO views VALUES (?, ?, 1) ON CONFLICT (day, path) DO UPDATE SET n = n + 1', day, path);
    if (!vid) return;
    this.sql.exec('INSERT OR IGNORE INTO day_visitors VALUES (?, ?)', day, vid);
    this.sql.exec('INSERT OR IGNORE INTO visitors VALUES (?)', vid);

    if (this.prunedDay !== day) {
      this.sql.exec('DELETE FROM page_day_visitors WHERE day < ?', day);
      this.prunedDay = day;
    }
    // RETURNING gives a row only when the insert really happened, i.e. this browser is new here.
    const isNew = (sql, ...args) => this.sql.exec(sql + ' ON CONFLICT DO NOTHING RETURNING 1', ...args).toArray().length > 0;
    if (isNew('INSERT INTO page_day_visitors VALUES (?, ?, ?)', day, path, vid)) {
      this.sql.exec('INSERT INTO page_uniques VALUES (?, ?, 1) ON CONFLICT (day, path) DO UPDATE SET n = n + 1', day, path);
    }
    if (isNew('INSERT INTO page_visitors VALUES (?, ?)', path, vid)) {
      this.sql.exec('INSERT INTO page_unique_totals VALUES (?, 1) ON CONFLICT (path) DO UPDATE SET n = n + 1', path);
    }
  }

  // ---------- feedback box ----------

  feedbackAdd(ip, b) {
    const q = String(b.q || '');
    const text = cleanText(b.text).slice(0, FEEDBACK_MAX);
    const rating = Number.isInteger(b.rating) && b.rating >= 1 && b.rating <= 5 ? b.rating : 0;
    if (!FEEDBACK_QS.has(q) || text.length < 2) return { ok: false, error: 'bad' };
    const now = Date.now();
    const mine = this.sql.exec('SELECT COUNT(*) AS n, MAX(ts) AS last FROM feedback WHERE ip = ?', ip).toArray()[0];
    if (mine.last && now - mine.last < FEEDBACK_GAP_MS) return { ok: false, error: 'slow', wait: FEEDBACK_GAP_MS - (now - mine.last) };
    if (mine.n >= FEEDBACK_PER_DAY) return { ok: false, error: 'many' };
    this.sql.exec('INSERT INTO feedback (ts, path, q, text, rating, ip) VALUES (?, ?, ?, ?, ?, ?)', now, cleanPath(b.path), q, text, rating, ip);
    this.sql.exec('DELETE FROM feedback WHERE id NOT IN (SELECT id FROM feedback ORDER BY id DESC LIMIT ?)', FEEDBACK_KEEP);
    return { ok: true };
  }

  // For Mod tools (called by ChatHub after it has checked the admin key).
  feedbackList() {
    return this.sql.exec('SELECT id, ts, path, q, text, rating FROM feedback ORDER BY id DESC LIMIT 300').toArray();
  }
  feedbackDelete(id) { this.sql.exec('DELETE FROM feedback WHERE id = ?', id); }
  feedbackClear() { this.sql.exec('DELETE FROM feedback'); }

  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === '/s') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
      const path = cleanPath(url.searchParams.get('path'));
      if (url.searchParams.get('new') === '1') this.record(path, cleanVid(url.searchParams.get('vid')));
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ path, since: Date.now() });
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === '/p') {
      let body = {};
      try { body = JSON.parse(await req.text()); } catch (e) {}
      this.record(cleanPath(body.path), cleanVid(body.vid));
      return new Response('ok');
    }

    if (url.pathname === '/krillion/miss') {
      let body = {};
      try { body = JSON.parse(await req.text()); } catch (e) {}
      this.recordMisses(cleanVid(body.vid), Array.isArray(body.misses) ? body.misses : []);
      return new Response('ok');
    }

    if (url.pathname === '/krillion/misses') {
      const body = await req.json();
      if (body.action === 'delete') {
        this.sql.exec('DELETE FROM misses WHERE q = ? AND a = ?', String(body.q || ''), String(body.a || ''));
        return Response.json({ ok: true });
      }
      const rows = this.sql.exec('SELECT q, a, n, first, last FROM misses ORDER BY n DESC, last DESC LIMIT 5000').toArray();
      const total = this.sql.exec('SELECT COUNT(*) AS rows, COALESCE(SUM(n), 0) AS n FROM misses').toArray()[0];
      return Response.json({ rows, total: total.rows, count: total.n });
    }

    if (url.pathname === '/counts') {
      const rows = this.sql.exec('SELECT path, SUM(n) AS n FROM views GROUP BY path').toArray();
      return Response.json({ pages: Object.fromEntries(rows.map(r => [r.path, r.n])) });
    }

    const page = url.searchParams.get('page');
    return Response.json(this.summary(page ? cleanPath(page) : null));
  }

  recordMisses(vid, list) {
    if (!vid) return;
    const day = today();
    if (this.missPrunedDay !== day) {
      this.sql.exec('DELETE FROM miss_day WHERE day < ?', day);
      this.missPrunedDay = day;
    }
    const one = (sql, ...args) => this.sql.exec(sql, ...args).toArray()[0].n;
    let mine = one('SELECT COUNT(*) AS n FROM miss_day WHERE day = ? AND vid = ?', day, vid);
    for (const m of list.slice(0, MISS_PER_REQUEST)) {
      if (mine >= MISS_PER_PLAYER_DAY) break;
      const q = String(m && m.q || '').slice(0, 100);
      const a = String(m && m.a || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
      if (!q.startsWith('Name ') || a.length < 2 || checkWords(a)) continue;
      const fresh = this.sql.exec('INSERT INTO miss_day VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING 1', day, vid, q, a).toArray().length > 0;
      if (!fresh) continue;
      mine++;
      const known = this.sql.exec('SELECT 1 FROM misses WHERE q = ? AND a = ?', q, a).toArray().length > 0;
      if (known) this.sql.exec('UPDATE misses SET n = n + 1, last = ? WHERE q = ? AND a = ?', day, q, a);
      else if (one('SELECT COUNT(*) AS n FROM misses WHERE first = ?', day) < MISS_NEW_PER_DAY) {
        this.sql.exec('INSERT INTO misses VALUES (?, ?, 1, ?, ?)', q, a, day, day);
      }
    }
  }

  // 30 days of views and unique visitors, oldest first, for one page or (page = null) the whole site.
  history(page) {
    const from = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10);
    const views = page
      ? this.sql.exec('SELECT day, n FROM views WHERE path = ? AND day >= ?', page, from).toArray()
      : this.sql.exec('SELECT day, SUM(n) AS n FROM views WHERE day >= ? GROUP BY day', from).toArray();
    const visitors = page
      ? this.sql.exec('SELECT day, n FROM page_uniques WHERE path = ? AND day >= ?', page, from).toArray()
      : this.sql.exec('SELECT day, COUNT(*) AS n FROM day_visitors WHERE day >= ? GROUP BY day', from).toArray();
    const v = Object.fromEntries(views.map(r => [r.day, r.n]));
    const u = Object.fromEntries(visitors.map(r => [r.day, r.n]));
    const out = [];
    for (let i = 29; i >= 0; i--) {
      const day = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10);
      out.push({ day, views: v[day] || 0, visitors: u[day] || 0 });
    }
    return { page, days: out };
  }

  summary(page) {
    const now = Date.now();
    const live = {};
    let liveTotal = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const { path, since } = ws.deserializeAttachment() || {};
      const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws);
      const lastSeen = Math.max(since || 0, pinged ? pinged.getTime() : 0);
      if (ws.readyState !== WebSocket.OPEN || now - lastSeen > LIVE_TIMEOUT_MS) continue;
      live[path] = (live[path] || 0) + 1;
      liveTotal++;
    }

    const day = today();
    const rows = (sql, ...args) => this.sql.exec(sql, ...args).toArray();
    const byPath = list => Object.fromEntries(list.map(r => [r.path, r.n]));
    const one = (sql, ...args) => rows(sql, ...args)[0].n || 0;

    return {
      live: { total: liveTotal, pages: live },
      today: {
        date: day,
        views: one('SELECT SUM(n) AS n FROM views WHERE day = ?', day),
        visitors: one('SELECT COUNT(*) AS n FROM day_visitors WHERE day = ?', day),
        pages: byPath(rows('SELECT path, n FROM views WHERE day = ? ORDER BY n DESC', day)),
        uniques: byPath(rows('SELECT path, n FROM page_uniques WHERE day = ?', day))
      },
      allTime: {
        since: rows('SELECT MIN(day) AS d FROM views')[0].d,
        views: one('SELECT SUM(n) AS n FROM views'),
        visitors: one('SELECT COUNT(*) AS n FROM visitors'),
        pages: byPath(rows('SELECT path, SUM(n) AS n FROM views GROUP BY path ORDER BY n DESC')),
        uniques: byPath(rows('SELECT path, n FROM page_unique_totals')),
        uniquesSince: rows("SELECT value AS d FROM meta WHERE key = 'uniques_since'")[0].d
      },
      days: rows('SELECT day, SUM(n) AS views FROM views GROUP BY day ORDER BY day DESC LIMIT 60'),
      history: this.history(page)
    };
  }

  webSocketMessage() {}

  webSocketClose(ws, code) {
    try { ws.close(code, 'bye'); } catch (e) {}
  }
}
