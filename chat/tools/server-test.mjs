// Drives the chat server like several players would. Needs `npm i ws` somewhere Node can find it.
//   cd counter && npx wrangler dev --port 8787 --var "ALLOWED_ORIGINS:http://127.0.0.1:8080" --var CHAT_ADMIN_KEY:test-admin-key-123
//   node chat/tools/server-test.mjs
// Run it against a fresh wrangler state (it makes rooms and bans), never against the live server.
import WebSocket from 'ws';
import assert from 'node:assert/strict';

const HOST = '127.0.0.1:8787';
const ORIGIN = 'http://127.0.0.1:8080';
const KEY = 'test-admin-key-123';
const wait = ms => new Promise(r => setTimeout(r, ms));
const rid = () => Array.from({ length: 24 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.random() * 36 | 0]).join('');
let passed = 0;
const ok = (cond, label) => { assert.ok(cond, label); passed++; console.log('  ✓', label); };

function client(name, room = 'public', opts = {}) {
  const uid = opts.uid || rid();
  let q = `room=${room}&uid=${uid}&name=${encodeURIComponent(name)}`;
  if (opts.admin) q += '&admin=' + encodeURIComponent(opts.admin);
  const ws = new WebSocket(`ws://${HOST}/chat/ws?${q}`, { origin: opts.origin || ORIGIN });
  const c = { ws, uid, name, inbox: [], closed: false };
  ws.on('message', d => {
    const s = d.toString();
    if (s === 'pong') return;
    const m = JSON.parse(s);
    c.inbox.push(m);
    if (m.t === 'refused') ws.close(1000); // like the real page
  });
  ws.on('close', () => { c.closed = true; });
  ws.on('error', () => { c.closed = true; });
  c.send = o => ws.send(JSON.stringify(o));
  c.next = async (pred, ms = 2000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const i = c.inbox.findIndex(pred);
      if (i >= 0) return c.inbox.splice(i, 1)[0];
      await wait(20);
    }
    return null;
  };
  c.hello = () => c.next(m => m.t === 'hello' || m.t === 'refused');
  c.close = () => ws.close();
  return c;
}

async function post(path, body) {
  const r = await fetch(`http://${HOST}${path}`, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'text/plain' }, body: JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}

console.log('Public room basics');
const amy = client('Amy');
let h = await amy.hello();
ok(h.t === 'hello' && h.room === 'public' && h.me.name === 'Amy' && /^[0-9a-f]{12}$/.test(h.me.pid), 'Amy joins the public room');
const amyPid = h.me.pid;
const bob = client('Bob');
h = await bob.hello();
ok(h.users.length === 2, 'Bob sees 2 people here');
ok(await amy.next(m => m.t === 'join' && m.u.name === 'Bob'), 'Amy is told Bob joined');

amy.send({ t: 'say', text: '  hello   there  ' });
let m = await bob.next(m => m.t === 'msg');
ok(m && m.m.body === 'hello there' && m.m.name === 'Amy', 'messages arrive, tidied up');
ok(!('ip' in m.m) && !('uid' in m.m), 'messages never include IP hash or uid');

amy.send({ t: 'say', text: 'again right away' });
ok(await amy.next(m => m.t === 'notice' && m.key === 'slow'), 'sending too fast is refused');
await wait(1600);
amy.send({ t: 'say', text: 'what the fuuuck' });
ok(await amy.next(m => m.t === 'notice' && m.key === 'filter'), 'filter blocks swearing');
ok(!(await bob.next(m => m.t === 'msg', 300)), '...and nobody else sees it');
await wait(1600);
amy.send({ t: 'say', text: 'check out mysite . com' });
ok(await amy.next(m => m.t === 'notice' && m.key === 'link'), 'links are blocked');
await wait(1600);
amy.send({ t: 'say', text: 'x'.repeat(301) });
ok(await amy.next(m => m.t === 'notice' && m.key === 'long'), 'over 300 characters is refused');
await wait(1600);
bob.send({ t: 'sticker', id: 'gg' });
ok(await amy.next(m => m.t === 'msg' && m.m.kind === 'sticker' && m.m.body === 'gg'), 'stickers work');
await wait(1600);
bob.send({ t: 'sticker', id: '<img src=x>' });
ok(!(await amy.next(m => m.t === 'msg' && m.m.body === '<img src=x>', 400)), 'unknown sticker ids are ignored');

for (const s of ['same', 'same', 'same']) { bob.send({ t: 'say', text: s }); await wait(1600); }
ok(await bob.next(m => m.t === 'notice' && m.key === 'dup'), 'saying the same thing 3x in a row is blocked');

console.log('Names');
let bad = client('fuckface');
h = await bad.hello();
ok(h.t === 'refused' && h.reason === 'name', 'bad names are refused');
bad = client('Admin');
h = await bad.hello();
ok(h.t === 'refused' && h.reason === 'name', '"Admin" is reserved');
bad = client('x');
ok((await bad.hello()).reason === 'name', 'one-letter names are refused');
bad = client('Eve', 'public', { origin: 'https://evil.example' });
await wait(400);
ok(bad.closed && !bad.inbox.length, 'other websites cannot connect');

console.log('Private rooms');
let r = await post('/chat/create', { uid: amy.uid });
ok(r.data.code && /^[A-HJ-NP-Z2-9]{6}$/.test(r.data.code), 'Amy makes a private room: ' + r.data.code);
const code = r.data.code;
r = await post('/chat/create', { uid: amy.uid });
ok(r.data.error === 'wait', 'making a second room right away is refused');
const amyP = client('Amy', code, { uid: amy.uid });
h = await amyP.hello();
ok(h.t === 'hello' && h.me.role === 'owner', 'Amy is the owner of her room');
const bobP = client('Bob', code, { uid: bob.uid });
h = await bobP.hello();
ok(h.t === 'hello' && h.me.role === '', 'Bob joins by code as a normal member');
const bobPid = h.me.pid;
ok((await client('Zed', 'ABCDEF').hello()).reason === 'noroom', "made-up codes don't work");

bobP.send({ t: 'clear' });
ok(!(await amyP.next(m => m.t === 'clear', 300)), 'members cannot use owner tools');
amyP.send({ t: 'say', text: 'welcome to my room' });
m = await bobP.next(m => m.t === 'msg');
ok(m && m.m.role === 'owner', 'owner messages are marked');
ok(!(await bob.next(m => m.t === 'msg' && m.m.body === 'welcome to my room', 300)), 'private messages stay out of public');

amyP.send({ t: 'mute', pid: bobPid, mins: 5 });
ok(await bobP.next(m => m.t === 'muted' && m.until > Date.now()), 'owner mutes Bob');
bobP.send({ t: 'say', text: 'can I talk' });
ok(await bobP.next(m => m.t === 'notice' && m.key === 'muted'), 'muted Bob cannot talk');
amyP.send({ t: 'unmute', pid: bobPid });
ok(await bobP.next(m => m.t === 'muted' && m.until === 0), 'owner unmutes Bob');

amyP.send({ t: 'lock', on: true });
ok(await bobP.next(m => m.t === 'settings' && m.locked), 'owner locks the room');
ok((await client('Cat', code).hello()).reason === 'locked', 'new people cannot join a locked room');
const bobAgain = client('Bob', code, { uid: bob.uid });
ok((await bobAgain.hello()).t === 'hello', 'people who were already in can rejoin a locked room');
bobAgain.close();

amyP.send({ t: 'kick', pid: bobPid });
ok((await bobP.next(m => m.t === 'refused'))?.reason === 'kicked', 'owner kicks Bob');
ok(await amyP.next(m => m.t === 'leave' && m.pid === bobPid, 1000), 'room is told Bob left');
ok((await client('Bob', code, { uid: bob.uid }).hello()).reason === 'kicked', 'kicked Bob cannot come straight back');

amyP.send({ t: 'slow', secs: 10 });
ok(await amyP.next(m => m.t === 'settings' && m.slow === 10), 'owner turns on slow mode');

console.log('Mod (admin) tools');
r = await post('/chat/admin', { key: 'wrong', action: 'status' });
ok(r.status === 403, 'wrong admin key is refused');
r = await post('/chat/admin', { key: KEY, action: 'status' });
ok(r.status === 200 && r.data.rooms.some(x => x.code === code && x.users >= 1), 'admin sees the private room in the list');
const mod = client('Simeon', code, { admin: KEY });
h = await mod.hello();
ok(h.t === 'hello' && h.me.role === 'admin', 'admin can enter a locked private room');
const pubMod = client('Simeon', 'public', { admin: KEY });
h = await pubMod.hello();
ok(h.me.role === 'admin', 'admin is a mod in public too');
const carl = client('Carl');
h = await carl.hello();
const carlPid = h.me.pid;
await wait(200);
carl.send({ t: 'say', text: 'i am going to be banned' });
ok(await pubMod.next(m => m.t === 'msg' && m.m.pid === carlPid), 'Carl talks in public');
pubMod.send({ t: 'ban', pid: carlPid });
ok((await carl.next(m => m.t === 'refused'))?.reason === 'banned', 'admin bans Carl');
ok(await pubMod.next(m => m.t === 'del' && m.ids.length >= 1), "Carl's messages are wiped");
ok((await client('Carl', 'public', { uid: carl.uid }).hello()).reason === 'banned', 'banned Carl cannot rejoin');
ok((await post('/chat/create', { uid: carl.uid })).data.error === 'banned', 'banned Carl cannot make rooms');
r = await post('/chat/admin', { key: KEY, action: 'status' });
const ban = r.data.bans.find(b => b.name === 'Carl');
ok(ban && ban.kind === 'device', 'ban shows in the mod panel');
r = await post('/chat/admin', { key: KEY, action: 'unban', target: ban.target });
ok(!r.data.bans.some(b => b.name === 'Carl'), 'admin unbans Carl');
ok((await client('Carl', 'public', { uid: carl.uid }).hello()).t === 'hello', 'Carl can come back');

amyP.send({ t: 'kick', pid: h.me ? 'ffffffffffff' : '' }); // nonsense target is ignored
r = await post('/chat/admin', { key: KEY, action: 'enable', on: false });
ok(r.data.enabled === false, 'admin turns chat off');
ok((await amy.next(m => m.t === 'refused'))?.reason === 'closed', 'everyone is disconnected');
ok((await client('Dan').hello()).reason === 'closed', 'nobody can join while it is off');
ok((await client('Simeon', 'public', { admin: KEY }).hello()).t === 'hello', 'admin can still get in');
r = await post('/chat/admin', { key: KEY, action: 'enable', on: true });
ok(r.data.enabled === true, 'admin turns chat back on');
ok((await client('Dan').hello()).t === 'hello', 'people can join again');

const amyP2 = client('Amy', code, { uid: amy.uid });
await amyP2.hello();
amyP2.send({ t: 'close' });
ok((await amyP2.next(m => m.t === 'refused'))?.reason === 'deleted', 'owner deletes her room');
ok((await client('Amy', code, { uid: amy.uid }).hello()).reason === 'noroom', 'deleted room is gone');
r = await post('/chat/admin', { key: KEY, action: 'status' });
ok(!r.data.rooms.some(x => x.code === code), 'and gone from the mod list');

console.log('Images and reports');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const up = async (c, bytes, room = 'public') => {
  const r = await fetch(`http://${HOST}/chat/img?room=${room}&uid=${c.uid}`, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'text/plain' }, body: bytes });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
const ivy = client('Ivy'); await ivy.hello();
const jon = client('Jon'); h = await jon.hello();
ok(h.images === true, 'hello says images are on');
r = await up(ivy, PNG);
ok(r.data.ok && /^[0-9a-f]{16}$/.test(r.data.id), 'Ivy posts an image');
const imgId = r.data.id;
m = await jon.next(m => m.t === 'msg' && m.m.kind === 'image');
ok(m && m.m.body === imgId, 'Jon gets it instantly');
const imgMsgId = m.m.id;
let g = await fetch(`http://${HOST}/chat/img/public/${imgId}`);
const gotBytes = Buffer.from(await g.arrayBuffer());
ok(g.status === 200 && g.headers.get('content-type') === 'image/png' && gotBytes.equals(PNG), 'the image downloads back byte-for-byte as image/png');
ok(/sandbox/.test(g.headers.get('content-security-policy') || '') && g.headers.get('x-content-type-options') === 'nosniff', 'images are served locked down (nosniff + sandbox)');
r = await up(ivy, PNG);
ok(r.data.error === 'slow' && r.data.wait > 0, 'a second image right away is refused');
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
r = await up(jon, svg);
ok(r.data.error === 'type', 'SVG (and anything not JPG/PNG/GIF/WebP) is refused');
r = await up(jon, Buffer.concat([PNG, Buffer.alloc(1024 * 1024 + 10)]));
ok(r.data.error === 'big', 'images over 1 MB are refused');
r = await up({ uid: rid() }, PNG);
ok(r.data.error === 'offline', "you can't post into a room you're not in");
r = await fetch(`http://${HOST}/chat/img?room=public&uid=${jon.uid}`, { method: 'POST', headers: { Origin: 'https://evil.example' }, body: PNG });
ok(r.status === 403, 'other websites cannot upload');

ivy.send({ t: 'report', id: imgMsgId });
ok(!(await ivy.next(m => m.t === 'notice' && m.key === 'reported', 400)), "you can't report your own message");
jon.send({ t: 'report', id: imgMsgId });
ok(await jon.next(m => m.t === 'notice' && m.key === 'reported'), 'Jon reports the image');
await wait(300);
r = await post('/chat/admin', { key: KEY, action: 'status' });
const rep = r.data.reports.find(x => x.id === imgMsgId);
ok(rep && rep.kind === 'image' && rep.body === imgId && rep.n === 1 && rep.name === 'Ivy', 'the report shows in Mod tools');
jon.send({ t: 'report', id: imgMsgId });
await wait(300);
r = await post('/chat/admin', { key: KEY, action: 'status' });
ok(r.data.reports.find(x => x.id === imgMsgId).n === 1, 'reporting twice only counts once');
const k1 = client('Kai'); await k1.hello();
const k2 = client('Lux'); await k2.hello();
k1.send({ t: 'report', id: imgMsgId });
k2.send({ t: 'report', id: imgMsgId });
ok(await jon.next(m => m.t === 'del' && m.ids.includes(imgMsgId)), '3 different reports remove it automatically');
g = await fetch(`http://${HOST}/chat/img/public/${imgId}`);
ok(g.status === 404, 'and the image file itself is deleted');
await wait(300);
r = await post('/chat/admin', { key: KEY, action: 'status' });
ok(!r.data.reports.some(x => x.id === imgMsgId), 'and it drops off the reports list');

await wait(15100);
r = await up(ivy, PNG);
m = await jon.next(m => m.t === 'msg' && m.m.kind === 'image');
jon.send({ t: 'report', id: m.m.id });
await wait(300);
r = await post('/chat/admin', { key: KEY, action: 'delmsg', room: 'public', id: m.m.id });
ok(!r.data.reports.length, 'admin deletes a reported image from Mod tools');
ok(await jon.next(m2 => m2.t === 'del' && m2.ids.includes(m.m.id)), 'it disappears for everyone');

r = await post('/chat/admin', { key: KEY, action: 'images', on: false });
ok(r.data.images === false, 'admin turns images off');
r = await up(jon, PNG);
ok(r.data.error === 'off', 'uploads are refused while images are off');
ok((await client('Max').hello()).images === false, 'and the page is told to hide the image button');
r = await post('/chat/admin', { key: KEY, action: 'images', on: true });
ok(r.data.images === true, 'admin turns images back on');

console.log(`\n${passed} checks passed`);
process.exit(0);
