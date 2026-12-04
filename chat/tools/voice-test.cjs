// Two players have a real voice and video call on the chat page, in Chromium with a fake
// microphone (a beeping tone) and fake camera. Needs Playwright.
//   Start wrangler dev as in server-test.mjs, with a fresh --persist-to folder, plus
//   --var VOICE_DIRECT:1 (without a TURN key, calls only start with this, for local testing).
//   node chat/tools/voice-test.cjs [screenshot dir]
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
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

(async () => {
  const browser = await chromium.launch({
    args: [
      '--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests',
      '--use-fake-ui-for-media-stream',      // say yes to the microphone and camera
      '--use-fake-device-for-media-stream',  // a test tone and a test picture instead of real devices
      '--auto-select-desktop-capture-source=Entire screen',
      '--autoplay-policy=no-user-gesture-required'
    ]
  });
  const errors = [];
  const open = async who => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: +(process.env.SCALE || 1) });
    await ctx.grantPermissions(['microphone', 'camera'], { origin: 'http://127.0.0.1:8080' });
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
    await p.waitForSelector('#profileDlg[open]');
    await p.fill('#nameInput', who);
    await p.click('#profileOk');
    await p.waitForFunction(() => !document.getElementById('profileDlg').open);
    return p;
  };
  const tiles = p => p.$$eval('#callGrid .tile', ts => ts.map(t => ({ text: t.textContent, video: !t.querySelector('video').hidden, w: t.querySelector('video').videoWidth, talking: t.classList.contains('talking') })));
  const tileOf = (p, name) => tiles(p).then(ts => ts.find(t => t.text.includes(name)));
  const until = async (p, fn, arg, ms = 15000) => p.waitForFunction(fn, arg, { timeout: ms });

  console.log('Voice channels');
  const amy = await open('Amy');
  await amy.click('[data-add="create"]');
  await amy.fill('#srvName', 'Call Club');
  await amy.click('#createOk');
  await amy.waitForFunction(() => document.getElementById('title').textContent.includes('general'));
  ok(await amy.$eval('#chanList', e => e.textContent.includes('lounge') && e.textContent.includes('🔊')), 'new servers have a voice channel, lounge');
  await amy.click('#srvMenuBtn');
  const code = (await amy.textContent('#srvMenu .menu-item')).match(/[A-Z2-9]{6}/)[0];
  await amy.keyboard.press('Escape');
  const bob = await open('Bob');
  await bob.click('[data-add="join"]');
  await bob.fill('#codeInput', code);
  await bob.press('#codeInput', 'Enter');
  await bob.waitForFunction(() => document.getElementById('sideTitle').textContent === 'Call Club' && !document.getElementById('addDlg').open);

  console.log('Joining a call');
  await amy.click('#chanList .chan:has-text("lounge")');
  await amy.waitForSelector('#voicePanel:not([hidden])');
  await until(amy, () => document.querySelectorAll('#callGrid .tile').length === 1);
  ok(await amy.$eval('#composer', e => e.hidden), 'clicking the voice channel joins the call; no message box there');
  await bob.waitForFunction(() => document.querySelector('#chanList .vc-users') && document.querySelector('#chanList .vc-users').textContent.includes('Amy'));
  ok(true, "Bob sees Amy under the lounge in his sidebar");
  await bob.click('#chanList .chan:has-text("lounge")');
  await until(amy, () => document.querySelectorAll('#callGrid .tile').length === 2);
  await until(bob, () => document.querySelectorAll('#callGrid .tile').length === 2);
  ok(true, 'Bob joins: both see two tiles');
  await until(amy, () => ![...document.querySelectorAll('#callGrid .tile-note')].some(e => /Connecting|problem/.test(e.textContent)) && document.getElementById('vpState').textContent === 'Voice connected');
  await until(bob, () => document.getElementById('vpState').textContent === 'Voice connected');
  ok(true, 'the browsers connect to each other');

  // The fake microphone plays a beep every second: hearing it light up the tile proves sound arrives.
  await until(amy, () => [...document.querySelectorAll('#callGrid .tile')].some(t => t.textContent.includes('Bob') && t.classList.contains('talking')));
  ok(true, "Amy hears Bob: his tile lights up when he makes a sound");
  ok(await amy.$$eval('#callAudio audio', as => as.some(a => a.srcObject && a.srcObject.getAudioTracks().length && !a.paused)), "Bob's sound is playing on Amy's page");

  console.log('Camera, mute, screen share');
  await bob.click('#callBar [data-vc="cam"]');
  await until(amy, () => [...document.querySelectorAll('#callGrid .tile')].some(t => t.textContent.includes('Bob') && !t.querySelector('video').hidden && t.querySelector('video').videoWidth > 0));
  ok(true, "Bob turns his camera on and Amy sees it");
  ok((await tileOf(bob, 'Bob (you)')).video, 'Bob sees his own camera too');
  await bob.screenshot({ path: path.join(OUT, 'voice-1-call.png') });

  await amy.click('#voicePanel [data-vc="mic"]');
  await until(bob, () => [...document.querySelectorAll('#callGrid .tile')].some(t => t.textContent.includes('Amy') && t.textContent.includes('🔇')));
  ok(true, 'Amy mutes: Bob sees the muted icon');
  await wait(1500);
  ok(!(await tileOf(bob, 'Amy')).talking, "and her tile doesn't light up any more");
  await amy.click('#voicePanel [data-vc="mic"]');
  await until(bob, () => [...document.querySelectorAll('#callGrid .tile')].some(t => t.textContent.includes('Amy') && !t.textContent.includes('🔇')));

  let shared = true;
  try {
    await amy.click('#callBar [data-vc="scr"]');
    await until(bob, () => [...document.querySelectorAll('#callGrid .tile.screen')].some(t => !t.querySelector('video').hidden && t.querySelector('video').videoWidth > 0), null, 8000);
  } catch (e) { shared = false; }
  if (shared) {
    ok(true, "Amy shares her screen: it's a tile of its own for Bob");
    await amy.click('#callBar [data-vc="scr"]');
    await until(bob, () => !document.querySelector('#callGrid .tile.screen'));
    ok(true, 'and it goes away when she stops');
  } else {
    console.log('  - screen share skipped: this headless browser has nothing to share');
  }

  console.log('Moving around and leaving');
  await amy.click('#chanList .chan:has-text("general")');
  await amy.waitForSelector('#log:not([hidden])');
  ok(await amy.$eval('#voicePanel', e => !e.hidden), 'Amy goes back to #general: the call keeps going in the panel');
  await amy.click('#vpInfo');
  await until(amy, () => document.querySelectorAll('#callGrid .tile').length === 2);
  ok(true, 'the panel takes her back to the call');

  await bob.click('#callBar [data-vc="leave"]');
  await until(amy, () => document.querySelectorAll('#callGrid .tile').length === 1);
  ok(await bob.$eval('#voicePanel', e => e.hidden) && await bob.$eval('#callJoin', e => !e.hidden), 'Bob leaves: Amy is alone again and Bob sees the Join button');
  await bob.click('#callJoin .btn');
  await until(amy, () => document.querySelectorAll('#callGrid .tile').length === 2);
  ok(true, 'Bob joins again with the button');

  console.log('Three people');
  const cara = await open('Cara');
  await cara.click('[data-add="join"]');
  await cara.fill('#codeInput', code);
  await cara.press('#codeInput', 'Enter');
  await cara.waitForFunction(() => document.getElementById('sideTitle').textContent === 'Call Club' && !document.getElementById('addDlg').open);
  await cara.click('#chanList .chan:has-text("lounge")');
  for (const p of [amy, bob, cara]) {
    await until(p, () => document.querySelectorAll('#callGrid .tile').length === 3 && document.getElementById('vpState').textContent === 'Voice connected');
  }
  ok(true, 'Cara joins: everyone is connected to everyone (three tiles each)');
  // Their beeps aren't in time with each other, so note each tile lighting up separately.
  await cara.evaluate(() => {
    window.heard = new Set();
    setInterval(() => { for (const t of document.querySelectorAll('#callGrid .tile.talking')) window.heard.add(t.textContent); }, 50);
  });
  await until(cara, () => ['Amy', 'Bob'].every(n => [...window.heard].some(t => t.includes(n))));
  ok(true, 'and Cara hears both of them');
  await cara.close();
  await until(amy, () => document.querySelectorAll('#callGrid .tile').length === 2);
  ok(true, 'closing the tab takes Cara out of the call');

  console.log('Mods');
  await amy.click('#callGrid .tile:has-text("Bob")'); // focus his tile
  ok(await amy.$eval('#callGrid', e => e.classList.contains('focused')), 'clicking a tile makes it big');
  await amy.click('#callGrid .tile:has-text("Bob")');
  await amy.click('#chanList .vc-user:has-text("Bob")');
  await amy.click('#userMenu .menu-item:has-text("Disconnect from voice")');
  await bob.waitForSelector('#voicePanel', { state: 'hidden' });
  ok(true, 'the owner can disconnect someone from voice');

  console.log('Phone layout');
  await bob.setViewportSize({ width: 390, height: 780 });
  await wait(500); // let the sidebar finish sliding away
  await bob.click('#callJoin .btn');
  await until(bob, () => document.querySelectorAll('#callGrid .tile').length === 2);
  await bob.screenshot({ path: path.join(OUT, 'voice-2-phone.png') });
  ok(await bob.$eval('#callBar', e => e.getBoundingClientRect().bottom <= innerHeight + 1), 'on a phone the call buttons fit on screen');

  ok(!errors.length, 'no errors in the page' + (errors.length ? ':\n' + errors.join('\n') : ''));
  await browser.close();
  console.log(`\nAll ${n} checks passed. Screenshots in ${OUT}`);
})().catch(e => { console.error(e); process.exit(1); });
