// Two players and a mod use the real chat page in Chromium. Needs `npm i playwright`.
//   (start wrangler dev as in server-test.mjs)
//   python3 -m http.server 8080          (from the games folder)
//   node chat/tools/browser-test.cjs [screenshot dir]
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

const PAGE = 'http://127.0.0.1:8080/chat/index.html?server=127.0.0.1:8787';
const OUT = process.argv[2] || path.join(__dirname, 'shots');
require('fs').mkdirSync(OUT, { recursive: true });
const wait = ms => new Promise(r => setTimeout(r, ms));
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('  ✓', label); };

(async () => {
  const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
  const errors = [];
  const open = async (who, url = PAGE) => {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://127.0.0.1:8080' });
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(`${who}: ${e.message}`));
    p.on('console', m => { if (m.type() === 'error' && !/favicon|games-live|YOUR-SUBDOMAIN|status of (403|429)/.test(m.text())) errors.push(`${who}: ${m.text()}`); });
    await p.goto(url);
    return p;
  };
  const join = async (p, name) => {
    await p.waitForSelector('#nameDlg[open]');
    await p.fill('#nameInput', name);
    await p.click('#nameOk');
    await p.waitForFunction(() => document.getElementById('status').textContent === 'Connected');
  };
  const say = async (p, text) => { await p.fill('#input', text); await p.press('#input', 'Enter'); await wait(1700); };

  // Start from an empty public room (the server test leaves messages behind).
  await fetch('http://127.0.0.1:8787/chat/admin', { method: 'POST', headers: { Origin: 'http://127.0.0.1:8080' }, body: JSON.stringify({ key: 'test-admin-key-123', action: 'clear', code: 'public' }) });

  const ana = await open('Ana');
  ok(await ana.isVisible('#rules'), 'first visit shows the rules and a name box');
  await ana.fill('#nameInput', 'x');
  await ana.click('#nameOk');
  ok((await ana.textContent('#nameErr')).includes('2 to 20'), 'too-short name is caught');
  await join(ana, 'Ana');
  ok(await ana.isVisible('text=No messages yet') || (await ana.$$('.msg')).length > 0, 'Ana is in the public chat');

  const ben = await open('Ben');
  await join(ben, 'Ben');
  await ana.waitForFunction(() => [...document.querySelectorAll('#userList .nm')].some(e => e.textContent === 'Ben'));
  ok(true, "Ben shows up in Ana's people list");

  await say(ana, 'hey @Ben welcome!');
  await ben.waitForSelector('.msg.mentioned');
  ok(true, 'Ben sees the message, highlighted because it mentions him');
  await ben.click('#stickerBtn');
  await ben.click('#stickers button[title="GG"]');
  await ana.waitForSelector('.msg .sticker');
  ok(true, 'stickers show up');
  await wait(1700);
  await ana.fill('#input', 'this is shit');
  await ana.press('#input', 'Enter');
  await ana.waitForSelector('#notice:not([hidden])');
  ok((await ana.textContent('#notice')).includes('filter'), 'filtered message shows a notice');
  ok((await ana.inputValue('#input')) === 'this is shit', 'the blocked text is put back so it can be fixed');
  await ana.fill('#input', '<img src=x onerror=alert(1)> <b>bold</b>');
  await wait(1700);
  await ana.press('#input', 'Enter');
  await ben.waitForFunction(() => [...document.querySelectorAll('.msg .text')].some(e => e.textContent.includes('<b>bold</b>')));
  ok(!(await ben.$('.msg .text b')) && !(await ben.$('.msg .text img')), 'HTML in messages shows as plain text');
  // Images: a big noisy photo through the button (gets shrunk), and a drag-and-drop from Ben.
  const bigPng = Buffer.from(await ana.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 2400; c.height = 1600;
    const g = c.getContext('2d');
    const grad = g.createLinearGradient(0, 0, 2400, 1600);
    grad.addColorStop(0, '#ff8a3c'); grad.addColorStop(1, '#3a6fe0');
    g.fillStyle = grad; g.fillRect(0, 0, 2400, 1600);
    for (let i = 0; i < 4000; i++) { g.fillStyle = `hsl(${i % 360},70%,60%)`; g.fillRect(Math.random() * 2400, Math.random() * 1600, 18, 18); }
    return c.toDataURL('image/png').split(',')[1];
  }), 'base64');
  ok(bigPng.length > 450 * 1024, `test photo is big (${Math.round(bigPng.length / 1024)} KB)`);
  await ana.setInputFiles('#imgFile', { name: 'photo.png', mimeType: 'image/png', buffer: bigPng });
  await ben.waitForFunction(() => { const i = document.querySelector('.imgmsg img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 15000 });
  const dims = await ben.evaluate(() => { const i = document.querySelector('.imgmsg img'); return { w: i.naturalWidth, h: i.naturalHeight, src: i.src }; });
  ok(dims.w === 1280 && dims.h === 853, `Ben sees Ana's photo, shrunk to ${dims.w}×${dims.h}`);
  const size = (await (await fetch(dims.src)).arrayBuffer()).byteLength;
  ok(size <= 450 * 1024, `it was sent as a small file (${Math.round(size / 1024)} KB)`);

  await ben.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = 300; c.height = 200;
    const g = c.getContext('2d'); g.fillStyle = '#2a9d63'; g.fillRect(0, 0, 300, 200);
    g.fillStyle = '#fff'; g.font = 'bold 60px sans-serif'; g.fillText('DROP', 70, 120);
    const blob = await new Promise(r => c.toBlob(r, 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'drop.png', { type: 'image/png' }));
    const main = document.getElementById('main');
    main.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }));
    main.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await ana.waitForFunction(() => document.querySelectorAll('.imgmsg img').length >= 2 && [...document.querySelectorAll('.imgmsg img')].every(i => i.complete && i.naturalWidth > 0), null, { timeout: 15000 });
  ok(true, 'Ben drags an image onto the chat and Ana sees it');

  await ana.setInputFiles('#imgFile', { name: 'again.png', mimeType: 'image/png', buffer: bigPng });
  await ana.waitForFunction(() => /another image in \d+s/.test(document.getElementById('notice').textContent));
  ok(true, 'sending images too fast shows a wait message');
  await ana.setInputFiles('#imgFile', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') });
  await ana.waitForFunction(() => document.getElementById('notice').textContent.includes('JPG, PNG, GIF or WebP'));
  ok(true, 'non-image files are refused with a clear message');

  await ben.click('.imgmsg');
  await ben.waitForSelector('#lightbox:not([hidden])');
  ok(true, 'clicking an image opens it full size');
  await ben.screenshot({ path: path.join(OUT, '1b-lightbox.png') });
  await ben.keyboard.press('Escape');
  await ben.waitForSelector('#lightbox', { state: 'hidden' });
  ok(true, 'Escape closes it');

  const anaImgRow = '.msg:has(.imgmsg):not(.mine)';
  await ana.hover(anaImgRow);
  ana.once('dialog', d => d.accept());
  await ana.click(`${anaImgRow} .acts button:has-text("Report")`);
  await ana.waitForFunction(() => document.getElementById('notice').textContent.includes('report'));
  ok(true, "Ana reports Ben's image with the Report button");

  await ana.screenshot({ path: path.join(OUT, '1-public.png') });

  // Private room
  await wait(1700);
  await ana.click('#newRoom');
  await ana.waitForFunction(() => /^Room [A-Z2-9]{6}/.test(document.getElementById('roomTitle').textContent) && document.getElementById('status').textContent === 'Connected');
  const code = (await ana.textContent('#roomTitle')).match(/[A-Z2-9]{6}/)[0];
  ok(true, 'Ana makes private room ' + code);
  ok(await ana.isVisible('#toolsBtn') && await ana.isVisible('#inviteBtn'), 'owner sees Room tools and the invite button');
  await ana.click('#inviteBtn');
  const link = await ana.evaluate(() => navigator.clipboard.readText());
  ok(link.includes('room=' + code), 'invite link is copied: ' + link);

  const ben2 = await ben.context().newPage();
  ben2.on('pageerror', e => errors.push('Ben2: ' + e.message));
  await ben2.goto(link);
  await ben2.waitForFunction(c => document.getElementById('roomTitle').textContent.includes(c) && document.getElementById('status').textContent === 'Connected', code);
  ok(true, 'Ben opens the invite link and lands in the room (name remembered)');
  ok(!(await ben2.isVisible('#toolsBtn')), 'Ben does not get Room tools');
  ok((await ben2.$$eval('#rooms .room', els => els.map(e => e.textContent))).some(t => t.includes(code)), 'the room is saved in his sidebar');
  await say(ben2, 'nice room');
  await ana.waitForFunction(() => [...document.querySelectorAll('.msg .text')].some(e => e.textContent === 'nice room'));
  ok(true, 'private messages arrive');

  await ana.selectOption('#slowSel', '10').catch(async () => { await ana.click('#toolsBtn'); await ana.selectOption('#slowSel', '10'); });
  await ben2.waitForFunction(() => document.getElementById('roomTitle').textContent.includes('Slow mode 10s'));
  ok(true, 'slow mode shows for everyone');
  await ben2.fill('#input', 'one');
  await ben2.press('#input', 'Enter');
  await wait(300);
  ok(/^\d+s$/.test(await ben2.textContent('#sendBtn')), 'Send button counts down in slow mode');

  // Mute Ben from his message menu
  await ana.hover('.msg:not(.mine)');
  await ana.click('.msg:not(.mine) .acts button[title="Mod actions"]');
  await ana.click('#userMenu >> text=Mute 5 minutes');
  await ben2.waitForFunction(() => document.getElementById('input').disabled);
  ok((await ben2.getAttribute('#input', 'placeholder')).includes('muted'), "Ben's box says he's muted");
  await ana.screenshot({ path: path.join(OUT, '2-private-owner.png') });
  await ben2.screenshot({ path: path.join(OUT, '3-private-muted.png') });

  // Mod tools
  const mod = await open('Mod');
  await join(mod, 'Simeon');
  await mod.click('#modBtn');
  await mod.fill('#modKey', 'nope');
  await mod.click('#modForm button:not([data-close])');
  await mod.waitForFunction(() => document.getElementById('modErr').textContent.includes('Wrong'));
  ok(true, 'wrong admin key is rejected');
  await mod.fill('#modKey', 'test-admin-key-123');
  await mod.click('#modForm button:not([data-close])');
  await mod.waitForSelector('#modPanel:not([hidden])');
  await mod.waitForFunction(c => document.getElementById('modRooms').textContent.includes(c), code);
  ok(true, 'mod panel lists the private room');
  await mod.waitForSelector('#modReports img.thumb');
  ok(await mod.evaluate(() => { const i = document.querySelector('#modReports img.thumb'); return i.complete && i.naturalWidth > 0; }), 'reported image shows as a thumbnail in Mod tools');
  ok(/Images are on/.test(await mod.textContent('#modPanel')), 'Mod tools has the images switch');
  await mod.screenshot({ path: path.join(OUT, '4-mod-panel.png') });
  await mod.click(`#modRooms tr:has-text("${code}") >> text=Open`);
  await mod.waitForFunction(c => document.getElementById('roomTitle').textContent.includes(c) && document.getElementById('status').textContent === 'Connected', code);
  ok(await mod.isVisible('#userList .badge.admin'), 'mod joins the room with a MOD badge');

  await mod.click('#userList button:has-text("Ben")');
  mod.once('dialog', d => d.accept());
  await mod.click('#userMenu >> text=Ban this device');
  await ben2.waitForSelector('#banner:not([hidden])');
  ok((await ben2.textContent('#bannerText')).includes('banned'), 'Ben is banned and told so');
  await ben.waitForFunction(() => document.getElementById('bannerText').textContent.includes('banned'));
  ok(true, "Ben's other tab (public room) is kicked out too");

  ana.once('dialog', d => d.accept());
  await ana.click('#toolsBtn');
  await ana.click('#closeRoomBtn');
  await mod.waitForFunction(() => document.getElementById('bannerText').textContent.includes('was deleted'));
  ok(true, 'owner deletes the room; everyone inside is told');
  ok(!(await ana.$$eval('#rooms .room', els => els.map(e => e.textContent))).some(t => t.includes(code)), 'it disappears from the sidebar');

  // Unban Ben so local reruns start clean
  await mod.click('#modBtn');
  await mod.waitForSelector('#modBans tr:has-text("Ben")');
  await mod.click('#modBans tr:has-text("Ben") >> text=Unban');
  await mod.waitForFunction(() => !document.getElementById('modBans').textContent.includes('Ben'));
  ok(true, 'mod unbans Ben from the panel');

  // Narrow Chromebook split-screen
  await ana.setViewportSize({ width: 683, height: 700 });
  await ana.click('text=Public chat');
  await wait(600);
  await ana.screenshot({ path: path.join(OUT, '5-narrow.png') });
  const overflow = await ana.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  ok(!overflow, 'no sideways scrolling at half-screen width');

  ok(!errors.length, 'no page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  console.log(`\n${n} browser checks passed`);
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
