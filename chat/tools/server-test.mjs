// Drives the chat server like several players would. Needs the `ws` package where Node's
// require can find it (for example NODE_PATH=/path/to/node_modules).
//   cd counter && npx wrangler dev --port 8787 --persist-to /tmp/chat-test --var "ALLOWED_ORIGINS:http://127.0.0.1:8080" --var CHAT_ADMIN_KEY:test-admin-key-123
//   node chat/tools/server-test.mjs
// Run it against a fresh wrangler state (it makes servers and bans), never against the live server.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const WebSocket = createRequire(import.meta.url)('ws');

const HOST = '127.0.0.1:8787';
const ORIGIN = 'http://127.0.0.1:8080';
const KEY = 'test-admin-key-123';
const wait = ms => new Promise(r => setTimeout(r, ms));
const rid = () => Array.from({ length: 24 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.random() * 36 | 0]).join('');
let passed = 0;
const ok = (cond, label) => { assert.ok(cond, label); passed++; console.log('  ✓', label); };

async function post(path, body) {
  const r = await fetch(`http://${HOST}${path}`, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'text/plain' }, body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}

function sock(path) {
  const ws = new WebSocket(`ws://${HOST}${path}`, { origin: ORIGIN });
  const c = { ws, inbox: [], closed: false };
  ws.on('message', d => {
    const s = d.toString();
    if (s === 'pong') return;
    const m = JSON.parse(s);
    c.inbox.push(m);
    if (m.t === 'refused') ws.close(1000);
  });
  ws.on('close', () => { c.closed = true; });
  ws.on('error', () => { c.closed = true; });
  c.send = o => ws.send(JSON.stringify(o));
  c.next = async (pred, ms = 2000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const i = c.inbox.findIndex(pred);
      if (i >= 0) return c.inbox.splice(i, 1)[0];
      await wait(15);
    }
    return null;
  };
  c.hello = () => c.next(m => m.t === 'hello' || m.t === 'refused');
  c.close = () => ws.close();
  return c;
}

// A person: a recovery code (uid), a profile, and connections.
async function person(name) {
  const p = { uid: rid(), name };
  const r = await post('/chat/profile', { uid: p.uid, name, color: '#64b5f6', avatar: '🦊' });
  p.me = r.data.me;
  p.pid = p.me && p.me.pid;
  p.user = sock(`/chat/ws/user?uid=${p.uid}`);
  p.uh = await p.user.hello();
  p.srv = (code, join, admin) => sock(`/chat/ws/srv?code=${code}&uid=${p.uid}${join ? '&join=1' : ''}${admin ? '&admin=' + KEY : ''}`);
  return p;
}

console.log('Profiles');
const amy = await person('Amy');
ok(amy.me && amy.me.name === 'Amy' && amy.me.avatar === '🦊' && /^[0-9a-f]{12}$/.test(amy.pid), 'Amy saves a profile');
ok(amy.uh.t === 'hello' && amy.uh.me.name === 'Amy' && amy.uh.servers.length === 0, 'her profile connection says hello with no servers');
let r = await post('/chat/profile', { uid: rid(), name: 'admin' });
ok(r.data.error === 'name', 'reserved names are refused');
r = await post('/chat/profile', { uid: rid(), name: 'shit lord' });
ok(r.data.error === 'name', 'names go through the filter');

console.log('Creating and joining a server');
r = await post('/chat/create', { uid: amy.uid, name: 'Amy Hangout', icon: '🎸' });
const code = r.data.code;
ok(/^[A-HJ-NP-Z2-9]{6}$/.test(code || ''), 'Amy makes a server and gets a 6-character code');
let m = await amy.user.next(m => m.t === 'servers');
ok(m && m.list.some(s => s.code === code && s.name === 'Amy Hangout'), 'her server list updates live');
const amyS = amy.srv(code);
let h = await amyS.hello();
ok(h.t === 'hello' && h.me.role === 'owner' && h.srv.name === 'Amy Hangout' && h.srv.icon === '🎸', 'she is the owner');
ok(h.channels.length === 1 && h.channels[0].name === 'general', 'it starts with #general');
const general = h.channels[0].id;

const bob = await person('Bob');
let bobS = bob.srv(code);
h = await bobS.hello();
ok(h.t === 'refused' && h.reason === 'notmember', 'connecting without joining is refused');
bobS = bob.srv(code, true);
h = await bobS.hello();
ok(h.t === 'hello' && h.me.role === '' && h.members.length === 2, 'Bob joins with the code');
ok(await amyS.next(m => m.t === 'member' && m.u.name === 'Bob' && m.u.online), 'Amy sees Bob in the member list');
m = await amyS.next(m => m.t === 'msg' && m.m.kind === 'join');
ok(m && m.m.name === 'Bob', 'a "joined the server" message is posted');
ok((await bob.user.next(m => m.t === 'servers')).list.some(s => s.code === code), "the server is added to Bob's list");
const badS = bob.srv('ZZZZZZ', true);
ok((await badS.hello()).reason === 'noroom', 'a wrong code is refused');

console.log('Messages, replies, reactions, edits');
bobS.send({ t: 'say', ch: general, text: '  hello   there  ' });
m = await amyS.next(m => m.t === 'msg' && m.m.kind === 'text');
ok(m && m.m.body === 'hello there' && m.m.name === 'Bob' && m.m.avatar === '🦊', 'messages arrive, tidied up');
ok(!('ip' in m.m) && !('uid' in m.m), 'messages never include IP hash or uid');
const bobMsg = m.m.id;
await wait(1300);
amyS.send({ t: 'say', ch: general, text: 'hey @Bob', reply: bobMsg });
m = await bobS.next(m => m.t === 'msg' && m.m.pid === amy.pid);
ok(m && m.m.reply === bobMsg && m.m.rp && m.m.rp.name === 'Bob' && m.m.rp.body === 'hello there', 'replies carry a preview of the message replied to');
bobS.send({ t: 'react', id: bobMsg, e: 'fire' });
m = await amyS.next(m => m.t === 'reacts');
ok(m && m.id === bobMsg && m.r.fire && m.r.fire[0] === bob.pid, 'reactions are shared');
bobS.send({ t: 'react', id: bobMsg, e: 'fire' });
m = await amyS.next(m => m.t === 'reacts');
ok(m && !m.r.fire, 'reacting again takes it back');
bobS.send({ t: 'react', id: bobMsg, e: 'lol<script>' });
ok(!(await amyS.next(m => m.t === 'reacts', 400)), 'unknown reactions are ignored');
bobS.send({ t: 'edit', id: bobMsg, text: 'hello everyone' });
m = await amyS.next(m => m.t === 'edit');
ok(m && m.id === bobMsg && m.body === 'hello everyone' && m.edited, 'people can edit their own messages');
await bobS.next(m => m.t === 'edit');
amyS.send({ t: 'edit', id: bobMsg, text: 'hacked' });
ok(!(await bobS.next(m => m.t === 'edit', 400)), "nobody can edit someone else's message");
bobS.send({ t: 'edit', id: bobMsg, text: 'what the fuck' });
ok((await bobS.next(m => m.t === 'notice'))?.key === 'filter', 'edits go through the filter too');
await wait(1300);
bobS.send({ t: 'say', ch: general, text: 'go to example.com' });
ok((await bobS.next(m => m.t === 'notice'))?.key === 'link', 'links are blocked');

console.log('History and reads');
const carlP = await person('Carl');
const carlS = carlP.srv(code, true);
await carlS.hello();
carlS.send({ t: 'hist', ch: general });
m = await carlS.next(m => m.t === 'hist');
ok(m && m.msgs.length >= 3 && m.msgs.some(x => x.reply === bobMsg && x.rp), 'history comes with replies');
bobS.send({ t: 'read', ch: general, id: bobMsg + 5 });
await wait(150);
bobS.close();
await wait(150);
bobS = bob.srv(code);
h = await bobS.hello();
ok(h.t === 'hello' && h.reads[general] === bobMsg + 5, 'read positions are remembered (for unread badges)');
ok(await amyS.next(m => m.t === 'presence' && m.pid === bob.pid), 'Amy sees Bob go offline and online');
carlS.send({ t: 'typing', ch: general });
m = await bobS.next(m => m.t === 'typing');
ok(m && m.pid === carlP.pid && m.ch === general, 'typing indicators are shared');

console.log('Channels and roles');
bobS.send({ t: 'chan-new', name: 'memes' });
ok(!(await amyS.next(m => m.t === 'channels', 400)), "members can't make channels");
amyS.send({ t: 'chan-new', name: 'Cool Memes!!' });
m = await amyS.next(m => m.t === 'channels');
ok(m && m.channels.some(c => c.name === 'cool-memes'), 'the owner makes a channel; names are tidied');
const memes = m.channels.find(c => c.name === 'cool-memes').id;
ok((await amyS.next(m => m.t === 'chan-made'))?.ch === memes, 'the maker is told which channel is new');
amyS.send({ t: 'chan-edit', ch: memes, readonly: true });
await amyS.next(m => m.t === 'channels');
bobS.send({ t: 'say', ch: memes, text: 'can I post?' });
ok((await bobS.next(m => m.t === 'notice'))?.key === 'readonly', "members can't post in announcement channels");
amyS.send({ t: 'role', pid: bob.pid, role: 'mod' });
ok((await bobS.next(m => m.t === 'role'))?.role === 'mod', 'the owner makes Bob a mod');
bobS.send({ t: 'say', ch: memes, text: 'mods can post here' });
ok(await carlS.next(m => m.t === 'msg' && m.m.ch === memes && m.m.role === 'mod'), 'mods can post in announcement channels');
bobS.send({ t: 'role', pid: carlP.pid, role: 'mod' });
ok(!(await carlS.next(m => m.t === 'role', 400)), "mods can't make other mods");
bobS.send({ t: 'kick', pid: amy.pid });
ok(!amyS.closed && !(await amyS.next(m => m.t === 'refused', 400)), "mods can't kick the owner");
amyS.send({ t: 'chan-move', ch: memes, dir: -1 });
m = await amyS.next(m => m.t === 'channels');
ok(m && m.channels[0].id === memes, 'channels can be reordered');
amyS.send({ t: 'slow', ch: general, secs: 5 });
m = await amyS.next(m => m.t === 'channels');
ok(m && m.channels.find(c => c.id === general).slow === 5, 'slow mode is per channel');
amyS.send({ t: 'slow', ch: general, secs: 0 });
await amyS.next(m => m.t === 'channels');

console.log('Direct messages');
bob.user.send({ t: 'dm-open', pid: amy.pid });
ok((await bob.user.next(m => m.t === 'dm-opened'))?.pid === amy.pid, 'Bob opens a DM with Amy (they share a server)');
bob.user.send({ t: 'dm-say', pid: amy.pid, text: 'psst' });
m = await amy.user.next(m => m.t === 'dm');
ok(m && m.pid === bob.pid && m.m.body === 'psst' && !m.m.mine && m.conv.unread === 1 && m.conv.name === 'Bob', 'Amy gets the DM with an unread count');
const dmMid = m.m.mid;
ok((await bob.user.next(m => m.t === 'dm'))?.m.mine, "it shows up as Bob's own message on his side");
amy.user.send({ t: 'dm-read', pid: bob.pid });
m = await amy.user.next(m => m.t === 'dms');
ok(m && m.list.find(c => c.pid === bob.pid).unread === 0, 'reading clears the count');
await wait(1300);
bob.user.send({ t: 'dm-edit', pid: amy.pid, mid: dmMid, text: 'psst, hi' });
ok((await amy.user.next(m => m.t === 'dm-edit'))?.body === 'psst, hi', 'DM edits reach the other person');
bob.user.send({ t: 'dm-del', pid: amy.pid, mid: dmMid });
ok((await amy.user.next(m => m.t === 'dm-del'))?.mid === dmMid, 'DM deletes reach the other person');
amy.user.send({ t: 'dm-hist', pid: bob.pid });
ok((await amy.user.next(m => m.t === 'dm-hist'))?.msgs.length === 0, 'and are gone from history');
bob.user.send({ t: 'dm-typing', pid: amy.pid });
ok((await amy.user.next(m => m.t === 'dm-typing'))?.pid === bob.pid, 'DM typing indicators work');
const dan = await person('Dan');
dan.user.send({ t: 'dm-open', pid: amy.pid });
ok((await dan.user.next(m => m.t === 'notice'))?.key === 'nodm', "strangers who don't share a server can't DM");
amy.user.send({ t: 'block', pid: bob.pid });
m = await amy.user.next(m => m.t === 'blocked');
ok(m && m.list.some(b => b.pid === bob.pid && b.name === 'Bob') && !m.dms.some(c => c.pid === bob.pid), 'Amy blocks Bob; the conversation is hidden');
await wait(1300);
bob.user.send({ t: 'dm-say', pid: amy.pid, text: 'hello?' });
ok((await bob.user.next(m => m.t === 'notice'))?.key === 'nodm', 'blocked people cannot DM');
ok(!(await amy.user.next(m => m.t === 'dm', 300)), 'and nothing reaches Amy');
amy.user.send({ t: 'unblock', pid: bob.pid });
await amy.user.next(m => m.t === 'blocked');
await wait(1300);
bob.user.send({ t: 'dm-say', pid: amy.pid, text: 'shit' });
ok((await bob.user.next(m => m.t === 'notice'))?.key === 'filter', 'DMs go through the filter');

console.log('Moderation');
bobS.send({ t: 'kick', pid: carlP.pid, ch: general });
ok((await carlS.next(m => m.t === 'refused'))?.reason === 'kicked', 'a mod kicks Carl');
ok((await carlP.user.next(m => m.t === 'servers' && m.removed === code)), "the server leaves Carl's list");
h = await carlP.srv(code, true).hello();
ok(h.reason === 'kicked' && h.until > Date.now(), 'Carl cannot rejoin for 10 minutes');
const danS = dan.srv(code, true);
await danS.hello();
amyS.send({ t: 'sban', pid: dan.pid, ch: general });
ok((await danS.next(m => m.t === 'refused'))?.reason === 'sbanned', 'the owner bans Dan from the server');
ok((await dan.srv(code, true).hello()).reason === 'sbanned', 'Dan cannot rejoin');
amyS.send({ t: 'bans' });
m = await amyS.next(m => m.t === 'bans');
ok(m && m.list.some(b => b.pid === dan.pid && b.name === 'Dan'), 'server bans are listed for the mods');
amyS.send({ t: 'unban', pid: dan.pid });
await amyS.next(m => m.t === 'bans');
const danS2 = dan.srv(code, true);
ok((await danS2.hello()).t === 'hello', 'after an unban Dan can join again');
amyS.send({ t: 'mute', pid: dan.pid, mins: 5, ch: general });
ok((await danS2.next(m => m.t === 'muted'))?.until > Date.now(), 'mods can mute');
danS2.send({ t: 'say', ch: general, text: 'hi' });
ok((await danS2.next(m => m.t === 'notice'))?.key === 'muted', 'muted people cannot talk');

console.log('Reports, leaving, locking');
await wait(1300);
amyS.send({ t: 'say', ch: general, text: 'report me' });
const rep = (await bobS.next(m => m.t === 'msg' && m.m.body === 'report me')).m.id;
for (const s of [bobS, danS2]) { s.send({ t: 'report', id: rep }); await s.next(m => m.t === 'notice' && m.key === 'reported'); }
let st = await post('/chat/admin', { key: KEY, action: 'status' });
ok(st.data.reports.some(x => x.srv === code && x.msg === rep && x.n === 2 && x.ch === 'general'), 'reports reach the site mods');
const eve = await person('Eve');
const eveS = eve.srv(code, true);
await eveS.hello();
eveS.send({ t: 'report', id: rep });
ok((await amyS.next(m => m.t === 'del'))?.ids.includes(rep), 'three reports remove the message');
eveS.send({ t: 'leave' });
ok((await eveS.next(m => m.t === 'refused'))?.reason === 'left', 'Eve leaves the server');
ok(await amyS.next(m => m.t === 'gone' && m.pid === eve.pid), 'and drops off the member list');
amyS.send({ t: 'lock', on: true });
ok((await amyS.next(m => m.t === 'srv'))?.srv.locked, 'the server can be locked');
ok((await eve.srv(code, true).hello()).reason === 'locked', 'nobody new can join a locked server');
amyS.send({ t: 'lock', on: false });
await amyS.next(m => m.t === 'srv');
amyS.send({ t: 'srv-edit', name: 'The Hangout', icon: '🚀' });
ok((await bobS.next(m => m.t === 'srv' && m.srv.name === 'The Hangout' && m.srv.icon === '🚀')), 'the owner renames the server');
amyS.inbox.length = 0;
bobS.send({ t: 'srv-edit', name: 'Bob rules' });
ok(!(await amyS.next(m => m.t === 'srv', 400)), "mods can't rename it");

console.log('Images');
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 10, 73, 68, 65, 84, 120, 0x9c, 99, 0, 1, 0, 0, 5, 0, 1, 0x0d, 0x0a, 0x2d, 0xb4, 0, 0, 0, 0, 73, 69, 78, 68, 0xae, 0x42, 0x60, 0x82]);
r = await post(`/chat/img?code=${code}&ch=${general}&uid=${bob.uid}`, png);
ok(r.data.ok && /^[0-9a-f]{16}$/.test(r.data.id), 'images can be posted to a channel');
m = await amyS.next(m => m.t === 'msg' && m.m.kind === 'image');
ok(m && m.m.body === r.data.id, 'and arrive as image messages');
const got = await fetch(`http://${HOST}/chat/img/${code}/${r.data.id}`);
ok(got.status === 200 && got.headers.get('content-type') === 'image/png', 'and can be loaded');
r = await post(`/chat/img?code=${code}&ch=${memes}&uid=${danS2 && dan.uid}`, png);
ok(r.status === 403, "images can't go where you can't post");

console.log('Site mods');
st = await post('/chat/admin', { key: KEY, action: 'status' });
ok(st.data.servers.some(s => s.code === code && s.name === 'The Hangout' && s.members >= 3), 'mod tools list servers');
ok((await post('/chat/admin', { key: 'nope', action: 'status' })).status === 403, 'wrong admin keys are refused');
const modP = await person('Helper');
const modS = modP.srv(code, false, true);
h = await modS.hello();
ok(h.t === 'hello' && h.me.role === 'admin', 'a site mod can look into any server without joining');
modS.send({ t: 'ban', pid: dan.pid, ch: general });
ok((await danS2.next(m => m.t === 'refused'))?.reason === 'banned', 'site mods can ban from all of chat');
ok((await dan.user.next(m => m.t === 'refused', 2000))?.reason === 'banned', "the ban closes Dan's profile connection too");
ok((await sock(`/chat/ws/user?uid=${dan.uid}`).hello()).reason === 'banned', 'and keeps him out');

console.log('Deleting a server');
amyS.send({ t: 'srv-del' });
ok((await bobS.next(m => m.t === 'refused'))?.reason === 'deleted', 'the owner deletes the server; everyone is told');
ok((await bob.user.next(m => m.t === 'servers' && m.removed === code)), "it leaves everyone's server list");
st = await post('/chat/admin', { key: KEY, action: 'status' });
ok(!st.data.servers.some(s => s.code === code), 'and the mod list');

console.log(`\nAll ${passed} checks passed.`);
process.exit(0);
