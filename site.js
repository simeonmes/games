// Counts this page view and keeps a connection open while the page is open, so the
// views page can show who is on right now. It talks to our own Cloudflare Worker
// (see counter/), which ad-block lists don't know about.
(function () {
  var SERVER = 'games-live.simeonmeseret18.workers.dev';
  if (SERVER.indexOf('YOUR-SUBDOMAIN') !== -1) return;

  var path = location.pathname.replace(/index\.html$/, '');
  var vid;
  try {
    vid = localStorage.getItem('site-vid');
    if (!vid) localStorage.setItem('site-vid', vid = newId());
  } catch (e) {
    vid = newId();
  }

  var counted = false, leaving = false, ws = null, pingTimer = 0, retries = 0;

  function newId() {
    return Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  // Used only if WebSockets can't connect at all, so the view still counts.
  function countWithoutSocket() {
    if (counted) return;
    counted = true;
    var body = JSON.stringify({ path: path, vid: vid });
    var url = 'https://' + SERVER + '/p';
    if (!(navigator.sendBeacon && navigator.sendBeacon(url, body))) {
      fetch(url, { method: 'POST', body: body, keepalive: true }).catch(function () {});
    }
  }

  function connect() {
    if (ws) return;
    var opened = false;
    try {
      ws = new WebSocket('wss://' + SERVER + '/s?path=' + encodeURIComponent(path) + '&vid=' + vid + (counted ? '' : '&new=1'));
    } catch (e) {
      ws = null;
      return countWithoutSocket();
    }
    ws.onopen = function () {
      opened = counted = true;
      retries = 0;
      pingTimer = setInterval(function () { if (ws && ws.readyState === 1) ws.send('ping'); }, 30000);
    };
    ws.onclose = function () {
      clearInterval(pingTimer);
      ws = null;
      if (!opened && !counted) return countWithoutSocket();
      if (counted && !leaving && document.visibilityState === 'visible') {
        setTimeout(connect, Math.min(30000, 1000 * Math.pow(2, retries++)));
      }
    };
  }

  // Phones drop sockets in the background; reconnect (without counting a new view) on return.
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') connect();
  });
  addEventListener('pageshow', function (e) { leaving = false; if (e.persisted) connect(); });
  addEventListener('pagehide', function () { leaving = true; if (ws) ws.close(); });

  connect();
})();

// "Playing …" in chat. If this browser has a chat account (made on the chat page), a game page
// keeps one small connection open so people in your servers see which game you're playing.
// Turn it off in chat: Profile → "Show what game I'm playing".
(function () {
  var SERVER = 'games-live.simeonmeseret18.workers.dev';
  var m = location.pathname.match(/\/(rocket-league|brawl-arena|mount-veil|skyward|idle-miner|pack-rips|krillion|squint)\//);
  if (!m) return;
  var uid = null;
  try { uid = JSON.parse(localStorage.getItem('chat-uid') || 'null'); } catch (e) {}
  if (!/^[a-z0-9]{16,40}$/.test(uid || '')) return;

  var ws = null, timer = 0, stopped = false, leaving = false;
  function connect() {
    if (ws || stopped || leaving) return;
    try { ws = new WebSocket('wss://' + SERVER + '/chat/ws/play?uid=' + uid + '&game=' + m[1]); } catch (e) { ws = null; return; }
    ws.onmessage = function (e) {
      // Refused (no chat profile, chat closed, banned): don't keep trying.
      if (String(e.data).indexOf('"refused"') !== -1) stopped = true;
    };
    ws.onopen = function () { timer = setInterval(function () { if (ws && ws.readyState === 1) ws.send('ping'); }, 40000); };
    ws.onclose = function () { clearInterval(timer); ws = null; };
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') connect(); });
  addEventListener('pageshow', function () { leaving = false; connect(); });
  addEventListener('pagehide', function () { leaving = true; if (ws) ws.close(); });
  connect();
})();

// Feedback box. On the hub it sits in the page (<div id="site-feedback">); on a game page it's a
// small "Feedback" tab on the right edge that opens a panel. Messages go to our Worker
// (POST /feedback) and are read in chat's Mod tools. It lives in a shadow root so the games'
// styles can't change it, and its keys and clicks are kept from reaching the game underneath.
(function () {
  var SERVER = 'games-live.simeonmeseret18.workers.dev';
  var path = location.pathname.replace(/index\.html$/, '');
  var isGame = /\/(rocket-league|brawl-arena|mount-veil|skyward|idle-miner|pack-rips|krillion|squint)\//.test(path);
  var slot = document.getElementById('site-feedback');
  if (!isGame && !slot) return;

  var game = isGame ? (document.title.split(/\s+[—–-]\s+/)[0] || 'this game') : '';
  var QS = isGame ? [
    ['add', 'What could I add to ' + game + '?', 'New levels, characters, modes, power-ups…'],
    ['bug', 'Found a bug?', 'What happened, and what were you doing when it did?'],
    ['other', 'Something else', 'Anything at all…']
  ] : [
    ['games', 'What games should I add?', 'A game idea, or a kind of game you love…'],
    ['site', 'What could make the site better?', 'Ideas, annoyances, anything…'],
    ['other', 'Something else', 'Anything at all…']
  ];
  var MAX = 500;

  function run() {
    var host = document.createElement('div');
    host.setAttribute('data-site-feedback', '');
    var root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>' +
      ':host { all: initial; }' +
      '* { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }' +
      '.box { color: #e8ecf8; background: #151a2e; border: 1px solid #2c3556; border-radius: 14px; padding: 18px; width: 100%; max-width: 560px; margin: 0 auto; text-align: left; }' +
      'h2 { margin: 0 0 4px; font-size: 18px; } .sub { color: #9aa4c4; font-size: 13px; margin: 0 0 12px; }' +
      '.qs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }' +
      '.qs button { font: inherit; font-size: 13px; color: #c9d1ec; background: #1e2540; border: 1px solid #2c3556; border-radius: 999px; padding: 6px 12px; cursor: pointer; }' +
      '.qs button[aria-pressed="true"] { color: #fff; background: #3b5bdb; border-color: #5c7cfa; }' +
      'textarea { width: 100%; min-height: 96px; resize: vertical; font: inherit; font-size: 14px; color: #e8ecf8; background: #0d1122; border: 1px solid #2c3556; border-radius: 10px; padding: 10px; }' +
      'textarea:focus { outline: 2px solid #5c7cfa; border-color: transparent; }' +
      '.stars { display: flex; align-items: center; gap: 2px; margin: 10px 0 0; font-size: 13px; color: #9aa4c4; }' +
      '.stars button { font-size: 22px; line-height: 1; color: #3a4466; background: none; border: 0; padding: 0 2px; cursor: pointer; }' +
      '.stars button.on { color: #ffd43b; } .stars span { margin-right: 6px; }' +
      '.row { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 10px; }' +
      '.note { color: #7d87a8; font-size: 12px; } .count { color: #7d87a8; font-size: 12px; margin-left: 6px; }' +
      '.send { font: inherit; font-weight: 600; font-size: 14px; color: #fff; background: #3b5bdb; border: 0; border-radius: 10px; padding: 9px 18px; cursor: pointer; white-space: nowrap; }' +
      '.send:disabled { opacity: .5; cursor: default; }' +
      '.msg { font-size: 13px; margin-top: 8px; min-height: 1em; } .msg.err { color: #ff8787; }' +
      '.done { text-align: center; padding: 18px 0 6px; } .done b { display: block; font-size: 16px; margin-bottom: 6px; }' +
      '.link { font: inherit; font-size: 13px; color: #74c0fc; background: none; border: 0; cursor: pointer; text-decoration: underline; }' +
      '.tab { position: fixed; right: 0; top: 50%; transform: translateY(-50%); writing-mode: vertical-rl; rotate: 180deg; font: inherit; font-size: 12px; font-weight: 600; letter-spacing: .04em; color: #e8ecf8; background: rgba(21,26,46,.85); border: 1px solid #2c3556; border-left: 0; border-radius: 0 8px 8px 0; padding: 10px 6px; cursor: pointer; z-index: 2147483000; opacity: .75; }' +
      '.tab:hover, .tab:focus-visible { opacity: 1; }' +
      '.panel { position: fixed; right: 12px; top: 50%; transform: translateY(-50%); width: min(380px, calc(100vw - 24px)); max-height: calc(100vh - 24px); overflow: auto; z-index: 2147483001; box-shadow: 0 12px 40px rgba(0,0,0,.5); }' +
      '.x { float: right; font-size: 16px; color: #9aa4c4; background: none; border: 0; cursor: pointer; padding: 2px 4px; }' +
      '</style>';

    var q = QS[0][0], rating = 0;
    var box = document.createElement('div');
    box.className = 'box';
    box.innerHTML =
      (isGame ? '<button class="x" title="Close" aria-label="Close">✕</button>' : '') +
      '<h2>' + (isGame ? 'Feedback on ' + esc(game) : 'Help me make this site better') + '</h2>' +
      '<p class="sub">' + (isGame ? 'Ideas, bugs, anything. I read every message.' : 'Tell me what to add next. I read every message.') + '</p>' +
      '<div class="form"><div class="qs" role="group" aria-label="Question"></div>' +
      '<textarea maxlength="' + MAX + '" aria-label="Your feedback"></textarea>' +
      (isGame ? '<div class="stars" role="group" aria-label="How fun is it?"><span>How fun is it? (optional)</span></div>' : '') +
      '<div class="row"><span class="note">Don\'t include your name, email or anything personal.<span class="count"></span></span><button class="send">Send</button></div>' +
      '<div class="msg" aria-live="polite"></div></div>' +
      '<div class="done" hidden><b>Thanks! 🙌</b><button class="link">Send another</button></div>';
    var $ = function (s) { return box.querySelector(s); };
    var ta = $('textarea'), send = $('.send'), msg = $('.msg');

    QS.forEach(function (x) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = x[1];
      b.dataset.q = x[0];
      b.addEventListener('click', function () { pick(x[0]); ta.focus(); });
      $('.qs').append(b);
    });
    function pick(id) {
      q = id;
      box.querySelectorAll('.qs button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.q === id)); });
      ta.placeholder = QS.filter(function (x) { return x[0] === id; })[0][2];
    }
    pick(q);

    if (isGame) {
      for (var i = 1; i <= 5; i++) (function (n) {
        var s = document.createElement('button');
        s.type = 'button';
        s.textContent = '★';
        s.title = n + ' out of 5';
        s.addEventListener('click', function () { rating = rating === n ? 0 : n; paint(); });
        $('.stars').append(s);
      })(i);
    }
    function paint() { box.querySelectorAll('.stars button').forEach(function (s, i) { s.classList.toggle('on', i < rating); }); }

    function update() {
      var n = ta.value.trim().length;
      send.disabled = n < 2;
      $('.count').textContent = ta.value.length > MAX - 100 ? ' · ' + ta.value.length + '/' + MAX : '';
    }
    ta.addEventListener('input', update);
    update();

    send.addEventListener('click', function () {
      var text = ta.value.trim();
      if (text.length < 2) return;
      send.disabled = true;
      msg.className = 'msg';
      msg.textContent = 'Sending…';
      fetch('https://' + SERVER + '/feedback', {
        method: 'POST', headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ path: path, q: q, text: text, rating: rating })
      }).then(function (r) { return r.json().catch(function () { return {}; }); }).then(function (d) {
        if (d.ok) {
          ta.value = ''; rating = 0; paint(); msg.textContent = '';
          $('.form').hidden = true; $('.done').hidden = false;
        } else {
          msg.className = 'msg err';
          msg.textContent = d.error === 'slow' ? 'Thanks! Give it ' + Math.ceil((d.wait || 1000) / 1000) + 's before sending another.'
            : d.error === 'many' ? "That's a lot of feedback for one day. Thank you! Try again tomorrow."
            : "Couldn't send that. Try again.";
        }
      }).catch(function () {
        msg.className = 'msg err';
        msg.textContent = "Couldn't reach the server. Try again in a bit.";
      }).then(update);
    });
    $('.done .link').addEventListener('click', function () { $('.done').hidden = true; $('.form').hidden = false; ta.focus(); });

    // Keep typing and clicking in the box from reaching the game (jumping on space, etc.).
    ['keydown', 'keyup', 'keypress', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'touchstart', 'touchend', 'wheel', 'contextmenu'].forEach(function (t) {
      host.addEventListener(t, function (e) { e.stopPropagation(); });
    });

    if (!isGame) {
      root.append(box);
      slot.append(host);
      return;
    }

    var tab = document.createElement('button');
    tab.className = 'tab';
    tab.textContent = '💬 Feedback';
    tab.setAttribute('aria-expanded', 'false');
    box.classList.add('panel');
    box.hidden = true;
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Feedback');
    function open(on) {
      box.hidden = !on;
      tab.hidden = on;
      tab.setAttribute('aria-expanded', String(on));
      if (on) ta.focus(); else tab.blur();
    }
    tab.addEventListener('click', function () { open(true); });
    $('.x').addEventListener('click', function () { open(false); });
    box.addEventListener('keydown', function (e) { if (e.key === 'Escape') open(false); });
    root.append(tab, box);
    document.body.append(host);
  }

  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  if (document.body) run(); else document.addEventListener('DOMContentLoaded', run);
})();
