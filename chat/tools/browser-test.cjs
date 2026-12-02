// Two players use the real chat page in Chromium. Needs Playwright.
//   (start wrangler dev as in server-test.mjs, with a fresh --persist-to folder)
//   node chat/tools/browser-test.cjs [screenshot dir]
// The page is served straight from the games folder by Playwright, at http://127.0.0.1:8080/.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const PAGE = 'http://127.0.0.1:8080/chat/index.html?server=127.0.0.1:8787';
const OUT = process.argv[2] || path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const wait = ms => new Promise(r => setTimeout(r, ms));
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('  ✓', label); };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' };

(async () => {
  // Pages served through Playwright count as public, so Chromium would block their sockets to 127.0.0.1.
  const browser = await chromium.launch({ args: ['--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests'] });
  const errors = [];
  const open = async (who, viewport = { width: 1366, height: 800 }) => {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://127.0.0.1:8080' });
    await ctx.route('http://127.0.0.1:8080/**', route => {
      const u = new URL(route.request().url());
      const f = path.join(ROOT, decodeURIComponent(u.pathname));
      if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return route.fulfill({ status: 404, body: '' });
      route.fulfill({ status: 200, body: fs.readFileSync(f), headers: { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' } });
    });
    await ctx.route(/games-live|hitscounter/, r => r.abort());
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(`${who}: ${e.message}`));
    p.on('console', m => { if (m.type() === 'error' && !/favicon|games-live|ERR_FAILED|status of (403|404|429)/.test(m.text())) errors.push(`${who}: ${m.text()}`); });
    p.on('dialog', d => d.accept());
    await p.goto(PAGE);
    return p;
  };
  const profile = async (p, name) => {
    await p.waitForSelector('#profileDlg[open]');
    await p.fill('#nameInput', name);
    await p.click('#profileOk');
    await p.waitForFunction(() => !document.getElementById('profileDlg').open);
  };
  const say = async (p, text) => { await p.fill('#input', text); await p.press('#input', 'Enter'); };
  const lastText = p => p.$$eval('#log .msg .text', els => els.length ? els[els.length - 1].textContent : '');

  console.log('First visit');
  const amy = await open('Amy');
  await profile(amy, 'Amy');
  await amy.waitForSelector('#welcome:not([hidden])');
  ok(true, 'new people make a profile, then see the welcome card');
  await amy.screenshot({ path: path.join(OUT, '1-welcome.png') });

  console.log('Creating a server');
  await amy.click('[data-add="create"]');
  await amy.fill('#srvName', 'Study Squad');
  await amy.click('#createOk');
  await amy.waitForFunction(() => document.getElementById('title').textContent.includes('general'));
  ok(await amy.$eval('#sideTitle', e => e.textContent) === 'Study Squad', 'Amy creates a server and lands in #general');
  ok(await amy.$$eval('#srvList .rail-btn', b => b.length) === 1, 'it appears in the server rail');
  await amy.click('#srvMenuBtn');
  const codeItem = await amy.textContent('#srvMenu .menu-item');
  const code = codeItem.match(/[A-Z2-9]{6}/)[0];
  ok(!!code, `the server menu shows the code (${code})`);
  await amy.keyboard.press('Escape');

  console.log('Joining with the code');
  const bob = await open('Bob');
  await profile(bob, 'Bob');
  await bob.click('[data-add="join"]');
  await bob.fill('#codeInput', code.toLowerCase());
  await bob.press('#codeInput', 'Enter');
  await bob.waitForFunction(() => document.getElementById('sideTitle').textContent === 'Study Squad' && !document.getElementById('addDlg').open);
  ok(true, 'Bob joins with the code (lower case works too)');
  await amy.waitForSelector('#log .msg.join');
  ok((await amy.textContent('#log .msg.join')).includes('Bob joined'), 'Amy sees "Bob joined the server"');
  ok(await amy.$$eval('.mem', m => m.length) === 2, 'the member list shows both of them');

  console.log('Chatting');
  await say(bob, 'hi amy!');
  await amy.waitForFunction(() => [...document.querySelectorAll('#log .msg .text')].some(e => e.textContent === 'hi amy!'));
  ok(true, 'messages arrive');
  await amy.hover('#log .msg:last-child');
  await amy.click('#log .msg:last-child .acts button[title="Reply"]');
  ok(!(await amy.isHidden('#replyBar')), 'reply shows a "Replying to" bar');
  await say(amy, 'hey @Bob welcome');
  await bob.waitForSelector('#log .msg .reply-to');
  ok((await bob.textContent('#log .msg .reply-to')).includes('hi amy!'), 'Bob sees the reply with a preview');
  ok(await bob.$('#log .msg.mentioned'), 'mentions and replies to you are highlighted');
  await bob.hover('#log .msg:last-child');
  await bob.click('#log .msg:last-child .acts button[title="Add reaction"]');
  await bob.click('#reactMenu button:nth-child(6)');
  await amy.waitForSelector('#log .react');
  ok((await amy.textContent('#log .react')).includes('🔥'), 'reactions show up for everyone');
  await bob.click('#input');
  await bob.keyboard.press('ArrowUp');
  ok(await bob.inputValue('#input') === 'hi amy!', 'Up arrow edits your last message');
  await bob.fill('#input', 'hi amy!! (edited this)');
  await bob.press('#input', 'Enter');
  await amy.waitForSelector('#log .edited');
  ok(true, 'edits show "(edited)"');

  console.log('Channels and unread');
  await amy.click('#addChanBtn');
  await amy.fill('#chanName', 'homework help');
  await amy.click('#chanOk');
  await amy.waitForFunction(() => document.getElementById('title').textContent.includes('homework-help'));
  ok(true, 'Amy makes #homework-help and is taken there');
  await bob.waitForFunction(() => document.querySelectorAll('#chanList .chan').length === 2);
  await wait(1300); // one message per 1.2 s
  await say(bob, 'anyone here?');
  await amy.waitForSelector('#chanList .chan.unread');
  ok((await amy.textContent('#chanList .chan.unread')).includes('general'), 'a new message makes #general unread for Amy');
  await bob.fill('#input', 'typing something long');
  await bob.dispatchEvent('#input', 'input');
  await amy.click('#chanList .chan.unread');
  await bob.fill('#input', 'typing something longer');
  await bob.dispatchEvent('#input', 'input');
  await amy.waitForFunction(() => document.getElementById('typing').textContent.includes('Bob is typing'), null, { timeout: 5000 });
  ok(true, 'typing indicators show');
  await bob.fill('#input', '');
  await amy.waitForFunction(() => !document.querySelector('#chanList .chan.unread'));
  ok(true, 'opening the channel marks it read');
  await amy.screenshot({ path: path.join(OUT, '2-server.png') });

  console.log('Direct messages');
  await bob.click('.mem:has-text("Amy")');
  await bob.click('#userMenu .menu-item:has-text("Message")');
  await bob.waitForFunction(() => document.getElementById('title').textContent.includes('Amy'));
  ok(true, 'Bob opens a DM from the member list');
  await say(bob, 'secret plan');
  await amy.waitForSelector('#homeBtn .count:not([hidden])');
  ok(await amy.textContent('#homeBtn .count') === '1', "Amy's DM button shows 1 unread");
  await amy.click('#homeBtn');
  await amy.click('#dmList .dm');
  await amy.waitForFunction(() => [...document.querySelectorAll('#log .msg .text')].some(e => e.textContent === 'secret plan'));
  ok(true, 'Amy reads the DM');
  await amy.waitForFunction(() => document.querySelector('#homeBtn .count').hidden);
  ok(true, 'and the unread count clears');
  await wait(1300);
  await say(amy, 'shh');
  await bob.waitForFunction(() => [...document.querySelectorAll('#log .msg .text')].some(e => e.textContent === 'shh'));
  ok(true, 'replies come back');
  await amy.screenshot({ path: path.join(OUT, '3-dm.png') });

  console.log('Profile');
  await amy.click('#meBtn');
  await amy.waitForSelector('#profileDlg[open]');
  ok(!(await amy.isHidden('#accountSec')), 'the profile has a recovery code and blocked list');
  await amy.click('#avatarGrid button:nth-child(5)');
  await amy.click('#profileOk');
  await amy.waitForFunction(() => !document.getElementById('profileDlg').open);
  ok(true, 'profiles can be changed later');

  console.log('Phone layout');
  const phone = await open('Phone', { width: 390, height: 780 });
  await profile(phone, 'Pat');
  await phone.click('[data-add="join"]');
  await phone.fill('#codeInput', code);
  await phone.press('#codeInput', 'Enter');
  await phone.waitForFunction(() => document.getElementById('title').textContent.includes('general') && !document.getElementById('addDlg').open);
  ok(await phone.isVisible('#drawerBtn'), 'on phones the channel list sits behind a ☰ button');
  await phone.screenshot({ path: path.join(OUT, '4-phone.png') });
  await phone.click('#drawerBtn');
  await wait(300);
  await phone.screenshot({ path: path.join(OUT, '5-phone-drawer.png') });

  ok(errors.length === 0, 'no errors in the page' + (errors.length ? ': ' + errors.join(' | ') : ''));
  console.log(`\nAll ${n} checks passed. Screenshots in ${OUT}`);
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
