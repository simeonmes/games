// Drives the chat server like several players would. Needs the `ws` package where Node's
// require can find it (for example NODE_PATH=/path/to/node_modules).
//   cd counter && npx wrangler dev --port 8787 --persist-to /tmp/chat-test --var "ALLOWED_ORIGINS:http://127.0.0.1:8080" --var CHAT_ADMIN_KEY:test-admin-key-123 --var CHAT_SPOKES_KEY:test-spokes-key-456
//   node chat/tools/server-test.mjs
// Run it against a fresh wrangler state (it makes servers and bans), never against the live server.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const WebSocket = createRequire(import.meta.url)('ws');

const HOST = '127.0.0.1:8787';
const ORIGIN = 'http://127.0.0.1:8080';
const KEY = 'test-admin-key-123';
const SPK = 'test-spokes-key-456';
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
  p.spk = code => sock(`/chat/ws/srv?code=${code}&uid=${p.uid}&spokes=${SPK}`);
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
ok(h.channels.length === 2 && h.channels[0].name === 'general' && !h.channels[0].voice, 'it starts with #general');
ok(h.channels[1].name === 'lounge' && h.channels[1].voice, 'and a voice channel, lounge');
const general = h.channels[0].id;
const lounge = h.channels[1].id;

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
amyS.send({ t: 'role-new', name: 'Helpers', color: '#6fd3ff', perms: 1 | 2 | 4 | 16 });
m = await amyS.next(m => m.t === 'roles');
const helpers = m && m.roles.find(r => r.name === 'Helpers');
ok(helpers && helpers.perms === 23, 'the owner makes a "Helpers" role with mod permissions');
await amyS.next(m => m.t === 'role-made');
amyS.send({ t: 'role-set', pid: bob.pid, id: helpers.id, on: true });
m = await bobS.next(m => m.t === 'member' && m.u.pid === bob.pid && m.u.roles.includes(helpers.id));
ok(m, 'and gives it to Bob');
bobS.send({ t: 'say', ch: memes, text: 'mods can post here' });
ok(await carlS.next(m => m.t === 'msg' && m.m.ch === memes && m.m.pid === bob.pid), 'people with a staff role can post in announcement channels');
bobS.send({ t: 'role-set', pid: carlP.pid, id: helpers.id, on: true });
ok(!(await carlS.next(m => m.t === 'member' && m.u.pid === carlP.pid && m.u.roles.length, 400)), "a role without the Roles permission can't hand out roles");
bobS.send({ t: 'role-new', name: 'Sneaky', perms: 31 });
ok(!(await amyS.next(m => m.t === 'roles', 400)), "and can't make roles");
bobS.send({ t: 'kick', pid: amy.pid });
ok(!amyS.closed && !(await amyS.next(m => m.t === 'refused', 400)), "mods can't kick the owner");
await wait(200);
amyS.inbox = amyS.inbox.filter(m => m.t !== 'channels');
amyS.send({ t: 'chan-move', ch: memes, dir: -1 });
m = await amyS.next(m => m.t === 'channels');
ok(m && m.channels.findIndex(c => c.id === memes) < m.channels.findIndex(c => c.id === lounge), 'channels can be reordered');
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

console.log('Profiles, status and playing');
r = await post('/chat/profile', { uid: bob.uid, name: 'Bob', color: '#64b5f6', avatar: '🦊', bio: 'I like trains', status: 'dnd' });
ok(r.data.me && r.data.me.bio === 'I like trains' && r.data.me.status === 'dnd', 'profiles have a bio and a status');
m = await amyS.next(m => m.t === 'member' && m.u.pid === bob.pid && m.u.bio === 'I like trains');
ok(m && m.u.status === 'dnd', 'servers see the new bio and status straight away');
r = await post('/chat/profile', { uid: bob.uid, name: 'Bob', bio: 'visit example.com' });
ok(r.data.error === 'bio', 'bios go through the filter');
const play = sock(`/chat/ws/play?uid=${bob.uid}&game=krillion`);
m = await amyS.next(m => m.t === 'member' && m.u.pid === bob.pid && m.u.game === 'krillion', 3000);
ok(m, 'opening a game page shows "Playing Krillion" to his servers');
play.close();
m = await amyS.next(m => m.t === 'member' && m.u.pid === bob.pid && !m.u.game, 3000);
ok(m, 'closing it clears the status');
ok((await sock(`/chat/ws/play?uid=${bob.uid}&game=evil`).hello())?.reason === 'bad', 'only real games count');

console.log('Pins, search, jumping back');
await wait(700);
amyS.send({ t: 'say', ch: general, text: 'the secret word is pineapple' });
const pinMsg = (await bobS.next(m => m.t === 'msg' && m.m.body.includes('pineapple'))).m.id;
bobS.send({ t: 'pin', id: pinMsg });
ok((await amyS.next(m => m.t === 'pin'))?.id === pinMsg, 'staff can pin messages');
bobS.send({ t: 'pins', ch: general });
m = await bobS.next(m => m.t === 'pins');
ok(m && m.msgs.length === 1 && m.msgs[0].pinned, 'pinned messages are listed');
bobS.send({ t: 'search', q: 'pineapple' });
m = await bobS.next(m => m.t === 'search');
ok(m && m.msgs.length === 1 && m.msgs[0].id === pinMsg, 'search finds messages');
bobS.send({ t: 'search', q: '100%_' });
ok((await bobS.next(m => m.t === 'search'))?.msgs.length === 0, 'search treats % and _ as plain text');
bobS.send({ t: 'hist', ch: general, around: bobMsg });
m = await bobS.next(m => m.t === 'hist' && m.around);
ok(m && m.msgs.some(x => x.id === bobMsg), 'history can jump to an older message');

console.log('Polls and commands');
await wait(700);
bobS.send({ t: 'say', ch: general, text: '/poll Pizza or tacos? | Pizza | Tacos' });
m = await amyS.next(m => m.t === 'msg' && m.m.kind === 'poll');
const pollId = m && m.m.id;
ok(m && JSON.parse(m.m.body).o.length === 2, '/poll makes a poll');
amyS.send({ t: 'vote', id: pollId, opt: 1 });
m = await bobS.next(m => m.t === 'votes');
ok(m && m.v[1] && m.v[1][0] === amy.pid, 'people can vote');
amyS.send({ t: 'vote', id: pollId, opt: 0 });
m = await bobS.next(m => m.t === 'votes');
ok(m && !m.v[1] && m.v[0].length === 1, 'changing your vote moves it');
await wait(700);
bobS.send({ t: 'say', ch: general, text: '/roll 3d6' });
m = await amyS.next(m => m.t === 'msg' && m.m.kind === 'roll');
const roll = m && JSON.parse(m.m.body);
ok(roll && roll.rolls.length === 3 && roll.rolls.every(x => x >= 1 && x <= 6) && roll.total === roll.rolls.reduce((a, b) => a + b), '/roll rolls dice on the server');
await wait(700);
bobS.send({ t: 'say', ch: general, text: '/flip' });
ok(['heads', 'tails'].includes(JSON.parse((await amyS.next(m => m.t === 'msg' && m.m.kind === 'flip')).m.body).r), '/flip flips a coin');
await wait(700);
bobS.send({ t: 'say', ch: general, text: '/8ball will it rain?' });
ok(JSON.parse((await amyS.next(m => m.t === 'msg' && m.m.kind === '8ball')).m.body).a, '/8ball answers');
await wait(700);
bobS.send({ t: 'say', ch: general, text: '/explode' });
ok((await bobS.next(m => m.t === 'notice'))?.key === 'nocmd', 'unknown commands are refused');

console.log('Trivia');
const { TRIVIA } = await import('../../counter/trivia.js');
await wait(700);
bobS.send({ t: 'say', ch: general, text: '/trivia' });
m = await amyS.next(m => m.t === 'msg' && m.m.kind === 'trivia');
ok(m && m.m.role === 'bot' && m.m.name === 'Chatbot', 'the trivia bot asks a question');
const tq = JSON.parse(m.m.body).q;
const answer = TRIVIA.find(t => t[0] === tq)[1][0];
await wait(700);
bobS.send({ t: 'say', ch: general, text: '/trivia' });
ok((await bobS.next(m => m.t === 'notice'))?.key === 'triviaon', 'only one question at a time');
await wait(1300);
amyS.send({ t: 'say', ch: general, text: 'THE ' + answer.toUpperCase() + '!' });
m = await bobS.next(m => m.t === 'msg' && m.m.kind === 'trivia-win');
ok(m && JSON.parse(m.m.body).name === 'Amy' && JSON.parse(m.m.body).pts === 1, 'the first right answer wins a point (any capitals and punctuation)');

console.log('Leaderboards and invites');
amy.user.send({ t: 'scores', s: { krillion: 4200, skyward: 87, fake: 5, motox3m: -3 } });
await wait(400);
bobS.send({ t: 'lb' });
m = await bobS.next(m => m.t === 'lb');
ok(m && m.boards.krillion[0].score === 4200 && m.boards.krillion[0].name === 'Amy' && !m.boards.fake && !m.boards.motox3m, 'game scores reach the server leaderboard; junk is ignored');
ok(m.trivia[0].pid === amy.pid && m.trivia[0].score === 1, 'trivia points are on it too');
await wait(700);
amyS.send({ t: 'invite', ch: general, game: 'squint', code: '123456' });
ok((await bobS.next(m => m.t === 'msg' && m.m.kind === 'invite'))?.m.body === 'squint:123456', 'game invites can be posted');
amyS.send({ t: 'invite', ch: general, game: 'evil', code: 'x' });
ok(!(await bobS.next(m => m.t === 'msg' && m.m.kind === 'invite', 400)), 'only real game invites');

console.log('Categories and private channels');
amyS.send({ t: 'cat-new', name: 'Staff Area' });
m = await amyS.next(m => m.t === 'channels' && m.cats.length);
const cat = m.cats[0].id;
ok(m.cats[0].name === 'Staff Area', 'channels can be grouped in categories');
amyS.send({ t: 'chan-new', name: 'staff-only', cat });
const staffCh = (await amyS.next(m => m.t === 'chan-made')).ch;
amyS.send({ t: 'chan-edit', ch: staffCh, private: true, roles: [helpers.id] });
await wait(400);
const eveS2 = eve.srv(code, true);
h = await eveS2.hello();
ok(h.t === 'hello' && !h.channels.some(c => c.id === staffCh), 'people without the role cannot see a private channel');
bobS.send({ t: 'hist', ch: staffCh });
ok((await bobS.next(m => m.t === 'hist' && m.ch === staffCh)), 'people with the role can');
await wait(700);
bobS.send({ t: 'say', ch: staffCh, text: 'staff secret' });
ok(await amyS.next(m => m.t === 'msg' && m.m.body === 'staff secret'), 'messages reach people who can see the channel');
ok(!(await eveS2.next(m => m.t === 'msg' && m.m.body === 'staff secret', 400)), 'and nobody else');
eveS2.send({ t: 'hist', ch: staffCh });
ok(!(await eveS2.next(m => m.t === 'hist', 400)), 'history of private channels is hidden too');
eveS2.send({ t: 'search', q: 'staff secret' });
ok((await eveS2.next(m => m.t === 'search'))?.msgs.length === 0, 'and so is search');
amyS.send({ t: 'role-set', pid: eve.pid, id: helpers.id, on: true });
m = await eveS2.next(m => m.t === 'channels');
ok(m && m.channels.some(c => c.id === staffCh), 'giving Eve the role shows her the channel straight away');

console.log('Friends and group DMs');
amy.user.send({ t: 'friend-req', pid: bob.pid });
ok((await amy.user.next(m => m.t === 'notice'))?.key === 'friendsent', 'Amy sends Bob a friend request');
m = await bob.user.next(m => m.t === 'friends' && m.requests.length);
ok(m && m.requests[0].pid === amy.pid && m.requests[0].dir === 'in', 'Bob sees it');
bob.user.send({ t: 'friend-accept', pid: amy.pid });
m = await bob.user.next(m => m.t === 'friends' && m.friends.length);
ok(m && m.friends[0].pid === amy.pid && m.friends[0].online, 'Bob accepts; they are friends and Amy shows as online');
m = await amy.user.next(m => m.t === 'friends' && m.friends.length);
ok(m && m.friends[0].pid === bob.pid, 'Amy sees it too');
const zed = await person('Zed');
zed.user.send({ t: 'friend-req', pid: amy.pid });
ok((await zed.user.next(m => m.t === 'notice'))?.key === 'nofriend', "strangers who don't share a server can't send friend requests");
amy.user.send({ t: 'group-new', pids: [zed.pid] });
ok((await amy.user.next(m => m.t === 'notice'))?.key === 'notfriend', 'group DMs are only with friends');
amy.user.send({ t: 'group-new', pids: [bob.pid], name: 'Plans' });
m = await amy.user.next(m => m.t === 'group-made');
const gcode = m && m.code;
ok(/^[A-HJ-NP-Z2-9]{6}$/.test(gcode || ''), 'Amy makes a group DM with Bob');
m = await bob.user.next(m => m.t === 'servers' && m.list.some(s => s.code === gcode && s.kind === 'group'));
ok(m, "it appears in Bob's list as a group");
const amyG = amy.srv(gcode), bobG = bob.srv(gcode);
h = await amyG.hello();
ok(h.t === 'hello' && h.srv.kind === 'group' && h.srv.name === 'Plans' && h.members.length === 2 && !h.images, 'groups have one chat, two members and no images');
await bobG.hello();
await wait(700);
bobG.send({ t: 'say', ch: h.channels[0].id, text: 'hi group' });
ok(await amyG.next(m => m.t === 'msg' && m.m.body === 'hi group'), 'group messages arrive');
ok((await zed.srv(gcode, true).hello())?.reason === 'notmember', "groups can't be joined with the code");

console.log('Spokesperson');
st = await post('/chat/spokes', { key: SPK });
ok(st.data.servers.some(s => s.code === code) && !st.data.reports && !st.data.bans && st.data.enabled === undefined, 'the Spokesperson panel lists servers and nothing else');
ok((await post('/chat/admin', { key: SPK, action: 'status' })).status === 403, "the Spokesperson key doesn't open mod tools");
ok((await post('/chat/spokes', { key: KEY })).status === 403, "and the admin key doesn't open the Spokesperson panel");
await post('/chat/spokes', { key: SPK, action: 'delete', code });
st = await post('/chat/admin', { key: KEY, action: 'status' });
ok(st.data.servers.some(s => s.code === code), "the Spokesperson panel has no actions");
amyS.send({ t: 'lock', on: true });
await amyS.next(m => m.t === 'srv' && m.srv.locked);
const sam = await person('Sam');
ok((await sock(`/chat/ws/srv?code=${code}&uid=${sam.uid}&admin=${SPK}`).hello())?.reason === 'notmember', "the Spokesperson key doesn't work as a site mod key");
let samS = sam.spk(code);
h = await samS.hello();
ok(h.t === 'hello' && h.me.role === 'spokes', 'a Spokesperson can enter a locked server without joining');
ok(h.members.find(u => u.pid === sam.pid)?.role === 'spokes', 'while visiting they show in the member list as a Spokesperson');
ok(!h.channels.some(c => c.id === staffCh), "they can't see private channels");
ok((await sam.user.next(m => m.t === 'servers', 400)) === null, "the server isn't added to their list");
samS.send({ t: 'say', ch: general, text: 'hello from the site' });
m = await amyS.next(m => m.t === 'msg' && m.m.body === 'hello from the site');
ok(m && m.m.role === 'spokes', 'they can talk, with a Spokesperson badge');
await wait(1300);
samS.send({ t: 'say', ch: staffCh, text: 'sneaky' });
ok(!(await amyS.next(m => m.t === 'msg' && m.m.body === 'sneaky', 400)), "they can't post in private channels");
samS.send({ t: 'chan-new', name: 'sams-room' });
ok(!(await amyS.next(m => m.t === 'channels' && m.channels.some(c => c.name === 'sams-room'), 400)), "they can't make channels");
samS.send({ t: 'kick', pid: eve.pid, ch: general });
ok(!(await eveS2.next(m => m.t === 'refused', 400)), "they can't kick anyone");
samS.send({ t: 'react', id: m.m.id, e: 'up' });
ok(!(await amyS.next(m => m.t === 'reacts', 400)), "they can't react");
ok((await sam.spk(gcode).hello())?.reason === 'notmember', "they can't get into group DMs");
amyS.send({ t: 'kick', pid: sam.pid, ch: general });
ok((await samS.next(m => m.t === 'refused'))?.reason === 'kicked', 'the owner can kick a Spokesperson');
ok((await sam.spk(code).hello())?.reason === 'kicked', 'and the kick keeps them out');
amyS.send({ t: 'lock', on: false });
await amyS.next(m => m.t === 'srv' && !m.srv.locked);
bobG.send({ t: 'leave' });
ok((await bobG.next(m => m.t === 'refused'))?.reason === 'left', 'Bob leaves the group');
amyG.send({ t: 'leave' });
ok((await amy.user.next(m => m.t === 'servers' && !m.list.some(s => s.code === gcode))), 'when the last person leaves, the group is deleted');
amy.user.send({ t: 'friend-remove', pid: bob.pid });
ok((await bob.user.next(m => m.t === 'friends' && !m.friends.length)), 'unfriending removes it on both sides');

console.log('Voice channels');
{
  const vo = await person('Vera');
  r = await post('/chat/create', { uid: vo.uid, name: 'Voice Test', icon: '🎧' });
  const vcode = r.data.code;
  const veraS = vo.srv(vcode);
  let vh = await veraS.hello();
  const vlounge = vh.channels.find(c => c.voice).id;
  const vgen = vh.channels.find(c => !c.voice).id;
  ok(vh.voice === true && typeof vh.vc === 'object' && !Object.keys(vh.vc).length, 'hello says calls are on and nobody is in voice');
  const wes = await person('Wes');
  const wesS = wes.srv(vcode, true);
  await wesS.hello();

  veraS.send({ t: 'say', ch: vlounge, text: 'hello?' });
  ok(!(await wesS.next(m => m.t === 'msg' && m.m.kind === 'text', 400)), "voice channels don't take messages");
  veraS.send({ t: 'vc-join', ch: vgen, mic: true });
  ok(!(await veraS.next(m => m.t === 'vc-joined', 400)), "text channels can't be joined as calls");

  veraS.send({ t: 'vc-join', ch: vlounge, mic: true });
  m = await veraS.next(m => m.t === 'vc-joined');
  ok(m && m.ch === vlounge && /^[0-9a-f]{12}$/.test(m.sid) && m.peers.length === 0 && Array.isArray(m.ice) && m.relay === false, 'Vera joins the lounge: an id for her tab, nobody else there yet');
  const veraSid = m.sid;
  m = await wesS.next(m => m.t === 'vc' && m.ch === vlounge);
  ok(m && m.users.length === 1 && m.users[0].pid === vo.pid && m.users[0].mic === true && !('ip' in m.users[0]), 'Wes sees who is in the lounge (no IP hash)');

  wesS.send({ t: 'vc-join', ch: vlounge, mic: false });
  m = await wesS.next(m => m.t === 'vc-joined');
  ok(m && m.peers.length === 1 && m.peers[0] === veraSid, 'Wes joins and is told to connect to Vera');
  const wesSid = m.sid;
  m = await veraS.next(m => m.t === 'vc' && m.users.length === 2);
  ok(m && m.users.find(u => u.sid === wesSid).mic === false, 'Vera sees Wes join, muted');

  const offer = { sdp: { type: 'offer', sdp: 'v=0 ' + 'x'.repeat(5000) } };
  wesS.send({ t: 'vc-sig', to: veraSid, data: offer });
  m = await veraS.next(m => m.t === 'vc-sig');
  ok(m && m.from === wesSid && m.data.sdp.sdp === offer.sdp.sdp, 'call setup messages are passed on, even long ones');
  wesS.send({ t: 'say', ch: vgen, text: 'x'.repeat(5000) });
  ok(!(await veraS.next(m => m.t === 'msg' && m.m.kind === 'text', 400)), 'but other messages keep the usual size limit');
  wesS.send({ t: 'vc-sig', to: 'nobody', data: offer });
  ok(!(await veraS.next(m => m.t === 'vc-sig', 300)), 'messages to someone not in the call go nowhere');

  wesS.send({ t: 'vc-state', mic: true, cam: true, scr: false, deaf: false });
  m = await veraS.next(m => m.t === 'vc' && m.users.some(u => u.sid === wesSid && u.cam));
  ok(m && m.users.find(u => u.sid === wesSid).mic === true, 'turning on the mic and camera shows for everyone');

  // A second tab: joining there ends the call in the first.
  const wes2 = wes.srv(vcode);
  await wes2.hello();
  wes2.send({ t: 'vc-join', ch: vlounge, mic: true });
  ok((await wesS.next(m => m.t === 'vc-end'))?.reason === 'moved', 'joining from another tab ends the call in the first');
  m = await wes2.next(m => m.t === 'vc-joined');
  ok(m && m.peers.length === 1, 'and the new tab takes its place');
  const wes2Sid = m.sid;

  // Leaving with the wrong channel does nothing; leaving properly takes you out.
  wes2.send({ t: 'vc-leave', ch: vgen });
  ok(!(await wes2.next(m => m.t === 'vc-end', 300)), "a leave for a different channel doesn't end the call");

  // Mods: server mute shows on the tile, and they can disconnect people.
  veraS.send({ t: 'mute', pid: wes.pid, mins: 5 });
  m = await veraS.next(m => m.t === 'vc' && m.users.some(u => u.pid === wes.pid && u.sm > Date.now()));
  ok(m, 'a muted person shows as muted in the call');
  veraS.send({ t: 'unmute', pid: wes.pid });
  await veraS.next(m => m.t === 'vc' && m.users.some(u => u.pid === wes.pid && !u.sm));
  wesS.send({ t: 'vc-kick', pid: vo.pid });
  ok(!(await veraS.next(m => m.t === 'vc-end', 300)), "members can't disconnect the owner");
  veraS.send({ t: 'vc-kick', pid: wes.pid });
  ok((await wes2.next(m => m.t === 'vc-end'))?.reason === 'kicked', 'the owner disconnects Wes from voice');
  m = await veraS.next(m => m.t === 'vc' && m.users.length === 1);
  ok(m, 'and he leaves the list');

  // Closing the tab leaves the call.
  wes2.send({ t: 'vc-join', ch: vlounge, mic: true });
  await wes2.next(m => m.t === 'vc-joined');
  await veraS.next(m => m.t === 'vc' && m.users.length === 2);
  wes2.close();
  ok(await veraS.next(m => m.t === 'vc' && m.users.length === 1), 'closing the tab leaves the call');

  // Private voice channels: losing access takes you out.
  veraS.send({ t: 'role-new', name: 'VIP', perms: 0 });
  const vip = (await veraS.next(m => m.t === 'role-made')).id;
  veraS.send({ t: 'role-set', pid: wes.pid, id: vip, on: true });
  await wait(200);
  wesS.send({ t: 'vc-join', ch: vlounge, mic: true });
  await wesS.next(m => m.t === 'vc-joined');
  veraS.send({ t: 'chan-edit', ch: vlounge, private: true, roles: [vip] });
  ok(!(await wesS.next(m => m.t === 'vc-end', 400)), 'making it private keeps people who have the role');
  veraS.send({ t: 'role-set', pid: wes.pid, id: vip, on: false });
  ok((await wesS.next(m => m.t === 'vc-end'))?.reason === 'gone', "taking the role away takes them out of the call");

  // Six people at most.
  veraS.send({ t: 'chan-edit', ch: vlounge, private: false, roles: [] });
  await wait(200);
  const crowd = [];
  for (let i = 0; i < 5; i++) {
    const p = await person('Crowd' + i);
    const s2 = p.srv(vcode, true);
    await s2.hello();
    s2.send({ t: 'vc-join', ch: vlounge, mic: true });
    crowd.push(await s2.next(m => m.t === 'vc-joined'));
    crowd[i].s = s2;
  }
  ok(crowd.every(Boolean) && crowd[4].peers.length === 5, 'six people fit in a call');
  wesS.send({ t: 'vc-join', ch: vlounge, mic: true });
  ok((await wesS.next(m => m.t === 'notice' && m.key === 'vcfull'))?.n === 6, 'the seventh is told the call is full');

  // Deleting the channel ends the call; the last text channel can't be deleted.
  veraS.send({ t: 'chan-del', ch: vlounge });
  ok((await crowd[0].s.next(m => m.t === 'vc-end'))?.reason === 'gone', 'deleting a voice channel ends its call');
  await wait(200);
  veraS.inbox = veraS.inbox.filter(m => m.t !== 'channels');
  veraS.send({ t: 'chan-del', ch: vgen });
  ok(!(await veraS.next(m => m.t === 'channels', 400)), "the last text channel can't be deleted");

  // The site switch.
  veraS.send({ t: 'chan-new', name: 'talk', voice: true });
  const talk = (await veraS.next(m => m.t === 'chan-made')).ch;
  veraS.send({ t: 'vc-join', ch: talk, mic: true });
  await veraS.next(m => m.t === 'vc-joined');
  r = await post('/chat/admin', { key: KEY, action: 'voice', on: false });
  ok(r.data.voice === false && r.data.voiceReady === true, 'site mods can turn calls off');
  ok(await veraS.next(m => m.t === 'vc-end' && m.reason === 'off' && m.ch === talk), 'which ends every call');
  veraS.send({ t: 'vc-join', ch: talk, mic: true });
  ok(await veraS.next(m => m.t === 'notice' && m.key === 'vcoff'), 'and nobody can start one');
  r = await post('/chat/admin', { key: KEY, action: 'voice', on: true });
  ok(r.data.voice === true, 'and turn them back on');
  for (const c of crowd) c.s.close();
  veraS.close(); wesS.close();
}

console.log('Deleting a server');
amyS.send({ t: 'srv-del' });
ok((await bobS.next(m => m.t === 'refused'))?.reason === 'deleted', 'the owner deletes the server; everyone is told');
ok((await bob.user.next(m => m.t === 'servers' && m.removed === code)), "it leaves everyone's server list");
st = await post('/chat/admin', { key: KEY, action: 'status' });
ok(!st.data.servers.some(s => s.code === code), 'and the mod list');

console.log(`\nAll ${passed} checks passed.`);
process.exit(0);
