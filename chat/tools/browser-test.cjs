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
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.jpg': 'image/jpeg' };

(async () => {
  // Pages served through Playwright count as public, so Chromium would block their sockets to 127.0.0.1.
  const browser = await chromium.launch({ args: ['--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests'] });
  const errors = [];
  const open = async (who, opts = {}) => {
    const ctx = await browser.newContext({ viewport: opts.viewport || { width: 1366, height: 800 }, deviceScaleFactor: 1 });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://127.0.0.1:8080' });
    await ctx.route('http://127.0.0.1:8080/**', route => {
      const u = new URL(route.request().url());
      const f = path.join(ROOT, decodeURIComponent(u.pathname));
      if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return route.fulfill({ status: 404, body: '' });
      route.fulfill({ status: 200, body: fs.readFileSync(f), headers: { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' } });
    });
    await ctx.route(/games-live|hitscounter/, r => r.abort());
    if (opts.init) await ctx.addInitScript(opts.init);
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(`${who}: ${e.message}`));
    p.on('console', m => { if (m.type() === 'error' && !/favicon|games-live|ERR_FAILED|status of (403|404|429)/.test(m.text())) errors.push(`${who}: ${m.text()}`); });
    p.on('dialog', d => d.accept(d.type() === 'prompt' ? (opts.prompt || '') : undefined));
    await p.goto(PAGE + (opts.query || ''));
    return p;
  };
  const profile = async (p, name) => {
    await p.waitForSelector('#profileDlg[open]');
    await p.fill('#nameInput', name);
    await p.click('#profileOk');
    await p.waitForFunction(() => !document.getElementById('profileDlg').open);
  };
  const say = async (p, text) => { await p.fill('#input', text); await p.press('#input', 'Enter'); await wait(1300); };
  const seeText = (p, text) => p.waitForFunction(t => [...document.querySelectorAll('#log .msg')].some(e => e.textContent.includes(t)), text);
  const hoverAct = async (p, text, title) => {
    const row = p.locator('#log .msg', { hasText: text }).last();
    await row.hover();
    await row.locator(`.acts button[title="${title}"]`).click();
  };

  console.log('First visit');
  // Amy has played Skyward before, so her best height can go on the leaderboard.
  const amy = await open('Amy', { init: () => localStorage.setItem('skyward.save.v1', JSON.stringify({ best: 123.4 })) });
  await profile(amy, 'Amy');
  await amy.waitForSelector('#welcome:not([hidden])');
  ok(true, 'new people make a profile, then see the welcome card');

  console.log('Creating and joining');
  await amy.click('[data-add="create"]');
  await amy.fill('#srvName', 'Study Squad');
  await amy.click('#createOk');
  await amy.waitForFunction(() => document.getElementById('title').textContent.includes('general'));
  ok(true, 'Amy creates a server and lands in #general');
  await amy.click('#srvMenuBtn');
  const code = (await amy.textContent('#srvMenu .menu-item')).match(/[A-Z2-9]{6}/)[0];
  await amy.keyboard.press('Escape');
  const bob = await open('Bob');
  await profile(bob, 'Bob');
  await bob.click('[data-add="join"]');
  await bob.fill('#codeInput', code.toLowerCase());
  await bob.press('#codeInput', 'Enter');
  await bob.waitForFunction(() => document.getElementById('sideTitle').textContent === 'Study Squad' && !document.getElementById('addDlg').open);
  await amy.waitForSelector('#log .msg.join');
  ok(true, 'Bob joins with the code; Amy sees him join');

  console.log('Messages, formatting, commands');
  await say(bob, 'hi **amy**, this is ||a secret|| and `code`');
  await amy.waitForSelector('#log .msg .text b');
  ok(await amy.$('#log .md-spoiler') && await amy.$('#log .md-code'), 'bold, spoilers and code are formatted');
  ok(!(await amy.$eval('#log .md-spoiler', e => e.classList.contains('shown'))), 'spoilers stay hidden…');
  await amy.click('#log .md-spoiler');
  ok(await amy.$eval('#log .md-spoiler', e => e.classList.contains('shown')), '…until clicked');
  await hoverAct(amy, 'this is', 'Reply');
  await say(amy, 'hey @Bob welcome');
  await bob.waitForSelector('#log .msg .reply-to');
  ok(await bob.$('#log .msg.mentioned'), 'replies and @mentions highlight the message');
  await bob.fill('#input', '/');
  ok((await bob.textContent('#typing')).includes('/roll'), 'typing / shows the commands');
  await say(bob, '/roll 2d6');
  await amy.waitForFunction(() => [...document.querySelectorAll('.cmd-card')].some(e => e.textContent.includes('rolled 2d6')));
  ok(true, '/roll shows a dice card for everyone');

  console.log('Polls, pins, search');
  await amy.click('#pollBtn');
  await amy.fill('#pollQ', 'Snack?');
  await amy.fill('#pollOpts input:nth-child(1)', 'Chips');
  await amy.fill('#pollOpts input:nth-child(2)', 'Fruit');
  await amy.click('#pollForm button.btn:not(.ghost)');
  await bob.waitForSelector('.poll');
  await bob.click('.poll-opt:nth-of-type(2)');
  await amy.waitForFunction(() => document.querySelector('.poll .poll-n') && [...document.querySelectorAll('.poll .poll-n')].some(e => e.textContent.includes('100%')));
  ok(true, 'polls can be made and voted on');
  await wait(700);
  await hoverAct(amy, 'hey @Bob', 'Pin');
  await amy.waitForSelector('#log .msg.pinned');
  await bob.click('#pinsBtn');
  await bob.waitForSelector('#listBody .list-item');
  ok((await bob.textContent('#listBody')).includes('welcome'), 'pinned messages show in the 📌 list');
  await bob.click('#listDlg [data-close]');
  await bob.click('#searchBtn');
  await bob.fill('#searchInput', 'secret');
  await bob.press('#searchInput', 'Enter');
  await bob.waitForSelector('#listBody .list-item');
  ok((await bob.textContent('#listBody')).includes('this is'), 'search finds messages');
  await bob.click('#listBody .list-item .btn');
  ok(!(await bob.$eval('#listDlg', d => d.open)), 'Jump closes the results and goes to the message');

  console.log('Profiles, friends, group DMs');
  await bob.click('#meBtn');
  await bob.fill('#bioInput', 'I like trains');
  await bob.selectOption('#statusSel', 'away');
  await bob.click('#profileOk');
  await amy.waitForFunction(() => [...document.querySelectorAll('.mem')].some(e => e.textContent.includes('Away')));
  ok(true, "Bob's status shows in the member list");
  await amy.click('.mem:has-text("Bob")');
  await amy.waitForSelector('#userMenu:not([hidden]) .card-bio');
  ok((await amy.textContent('#userMenu .card-bio')) === 'I like trains', 'clicking a name shows a profile card with the bio');
  await amy.click('#userMenu .menu-item:has-text("Add friend")');
  await bob.waitForSelector('#homeBtn .count:not([hidden])');
  ok(await bob.textContent('#homeBtn .count') === '1', 'Bob gets a friend request badge');
  await bob.click('#homeBtn');
  await bob.click('#friendsBtn');
  await bob.click('#reqList .btn:has-text("Accept")');
  await bob.waitForSelector('#friendList .person');
  ok((await bob.textContent('#friendList')).includes('Amy'), 'he accepts; Amy is on his friends list');
  await amy.click('#homeBtn');
  await amy.click('#friendsBtn');
  await amy.waitForSelector('#friendList .person');
  await amy.click('#newGroupBtn2');
  await amy.click('#groupPick .chip');
  await amy.fill('#groupName', 'Weekend plans');
  await amy.click('#groupForm button.btn:not(.ghost)');
  await amy.waitForFunction(() => document.getElementById('title').textContent.includes('Weekend plans'));
  ok(true, 'Amy makes a group DM and lands in it');
  await say(amy, 'group hello');
  await bob.waitForSelector('#dmList .dm:has-text("Weekend plans")');
  await bob.click('#dmList .dm:has-text("Weekend plans")');
  await seeText(bob, 'group hello');
  ok(true, 'Bob sees the group in his DM list and reads it');
  await amy.screenshot({ path: path.join(OUT, '3-group.png') });

  console.log('Roles, categories');
  await amy.click('#srvList .rail-btn');
  await amy.waitForFunction(() => document.getElementById('sideTitle').textContent === 'Study Squad');
  await amy.click('#srvMenuBtn');
  await amy.click('#srvMenu .menu-item:has-text("Server settings")');
  await amy.click('#roleNew');
  await amy.fill('#roleName', 'Artists');
  // A plain mouse click: Playwright's own click check gets confused by two dialogs stacked on top of each other.
  const permBox = await amy.locator('#roleDlg [data-perm="2"]').boundingBox();
  await amy.mouse.click(permBox.x + 9, permBox.y + 9);
  await amy.click('#roleForm button.btn:not(.ghost):not(.danger)');
  await amy.waitForFunction(() => document.getElementById('roleList').textContent.includes('Artists'));
  ok(true, 'Amy makes an "Artists" role');
  await amy.click('#srvDlg [data-close]');
  await amy.click('.mem:has-text("Bob")');
  await amy.click('#userMenu .chip:has-text("Artists")');
  await bob.click('#srvList .rail-btn');
  await bob.waitForFunction(() => [...document.querySelectorAll('.badge.role')].some(e => e.textContent === 'Artists'));
  ok(true, 'she gives it to Bob from his profile card; it shows as a badge');
  await bob.waitForFunction(() => document.querySelector('.mem-group') && [...document.querySelectorAll('.mem-group')].some(e => e.textContent.startsWith('Artists')));
  ok(true, 'the member list groups people by role');
  await amy.click('#srvMenuBtn');
  await amy.click('#srvMenu .menu-item:has-text("Create category")');
  await amy.fill('#catName', 'Fun Stuff');
  await amy.click('#catForm button.btn:not(.ghost):not(.danger)');
  await amy.waitForSelector('.cat-head');
  await amy.click('.cat-head .mini[title^="Create a channel"]');
  await amy.fill('#chanName', 'memes');
  await amy.click('#chanOk');
  await bob.waitForFunction(() => [...document.querySelectorAll('#chanList .chan')].some(e => e.textContent.includes('memes')));
  ok(true, 'categories hold channels');

  console.log('Leaderboards and game invites');
  await amy.click('#lbBtn');
  await amy.click('#lbTabs .tab:has-text("Skyward")');
  await amy.waitForFunction(() => document.getElementById('lbList').textContent.includes('123'));
  ok(true, "Amy's Skyward height from the game's save is on the leaderboard");
  await amy.screenshot({ path: path.join(OUT, '4-leaderboard.png') });
  await amy.click('#lbDlg [data-close]');
  const share = await open('Amy (share)', { query: '&share=squint:654321' });
  await share.waitForSelector('#profileDlg[open], #shareDlg[open]');
  ok(await share.$('#profileDlg[open]'), "a fresh browser for the share link asks for a profile first (it's a different account)");
  // Use Amy's account in this tab, as if she pressed "Share to chat" in Squint.
  const amyUid = await amy.evaluate(() => JSON.parse(localStorage.getItem('chat-uid')));
  await share.evaluate(u => localStorage.setItem('chat-uid', JSON.stringify(u)), amyUid);
  await share.reload();
  await share.waitForSelector('#shareDlg[open] .share-row:has-text("general")');
  await share.click('#shareDlg .share-row:has-text("Study Squad · #general")');
  await bob.click('#chanList .chan:has-text("general")');
  await bob.waitForSelector('.invite-card');
  ok((await bob.getAttribute('.invite-card a', 'href')).endsWith('squint/index.html?room=654321'), '"Share to chat" posts an invite card whose Join opens the room');
  await bob.screenshot({ path: path.join(OUT, '2-server.png') });

  console.log('Phone layout');
  const phone = await open('Phone', { viewport: { width: 390, height: 780 } });
  await profile(phone, 'Pat');
  await phone.click('[data-add="join"]');
  await phone.fill('#codeInput', code);
  await phone.press('#codeInput', 'Enter');
  await phone.waitForFunction(() => document.getElementById('title').textContent.includes('general') && !document.getElementById('addDlg').open);
  await phone.click('#drawerBtn');
  await wait(300);
  ok(await phone.isVisible('#chanList'), 'on phones the channel list opens from ☰');
  await phone.screenshot({ path: path.join(OUT, '5-phone-drawer.png') });

  ok(errors.length === 0, 'no errors in the page' + (errors.length ? ': ' + errors.join(' | ') : ''));
  console.log(`\nAll ${n} checks passed. Screenshots in ${OUT}`);
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
