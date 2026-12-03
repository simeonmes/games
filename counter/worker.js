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
//   POST /feedback               {"path", "q", "text", "rating"} from the feedback box (site.js).
//                                Read and deleted in chat's Mod tools (see ChatHub.admin).
//   /chat/…                      The chat; see chat.js.

import { DurableObject } from 'cloudflare:workers';
import { handleChat } from './chat.js';
import { cleanText } from './filter.js';

export { ChatHub, ChatServer, ChatUser } from './chat.js';

const LIVE_TIMEOUT_MS = 75 * 1000; // site.js pings every 30s; two missed pings = gone
// Feedback box: what people can answer, and limits so nobody can flood it.
const FEEDBACK_QS = new Set(['games', 'site', 'add', 'bug', 'other']);
const FEEDBACK_MAX = 500;       // characters per message
const FEEDBACK_GAP_MS = 30000;  // one message every 30 s per network
const FEEDBACK_PER_DAY = 20;    // per network per day
const FEEDBACK_KEEP = 1000;     // messages kept; older ones are deleted
const BOT_UA = /bot|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|curl|wget|python|node-fetch|go-http/i;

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

      -- Feedback box. ip is a daily-changing hash, used only for the limits.
      CREATE TABLE IF NOT EXISTS feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, path TEXT NOT NULL, q TEXT NOT NULL, text TEXT NOT NULL, rating INTEGER NOT NULL DEFAULT 0, ip TEXT NOT NULL);
    `);
    // Per-page unique counts started when this code was deployed; the views page says since when.
    this.sql.exec("INSERT OR IGNORE INTO meta VALUES ('uniques_since', ?)", today());
    this.prunedDay = null;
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

    if (url.pathname === '/counts') {
      const rows = this.sql.exec('SELECT path, SUM(n) AS n FROM views GROUP BY path').toArray();
      return Response.json({ pages: Object.fromEntries(rows.map(r => [r.path, r.n])) });
    }

    const page = url.searchParams.get('page');
    return Response.json(this.summary(page ? cleanPath(page) : null));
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
