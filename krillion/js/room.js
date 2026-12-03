"use strict";
// Live rooms: one player hosts, friends join with a six-digit code, and everyone dives the
// same prompts at the same time. The host's browser runs the room: it picks the prompts,
// scores every answer itself and sends out the results. An answer nobody else in the room gave
// earns a bonus. Every browser keeps a WebSocket to the room on the site's own server
// (counter/krillion-room.js), which only passes messages between the host and the guests.

const Room = (() => {
  const PROTO = 4;
  const SERVER = "games-live.simeonmeseret18.workers.dev";
  const PING_MS = 30000;      // keeps idle connections open
  const HOST_RETRY_MS = 2000; // a host that loses its connection tries again this often…
  const HOST_RETRIES = 12;    // …this many times (the server holds the room for 30 seconds)
  const COLORS = ["#ff4f86", "#7fe3f5", "#ffd23f", "#63b7ff", "#c79bff", "#ff8a3d", "#45e0a0", "#ff9e9e"];
  const MAX_PLAYERS = COLORS.length;
  const ONLY_YOU = 15;
  const GRACE = 3;          // seconds the host waits past the timer for slow connections
  const COUNTS = [5, 7, 10, 15];
  const TIMES = [15, 20, 25, 30];
  const ADJ = ["Salty", "Drifting", "Sunken", "Brine", "Coral", "Murky", "Tidal", "Glowing", "Bubbly", "Sleepy", "Rogue", "Lucky", "Deep", "Stormy", "Pearl", "Inky"];
  const ANIMAL = ["Krill", "Squid", "Eel", "Urchin", "Otter", "Narwhal", "Puffer", "Walrus", "Shrimp", "Manta", "Seal", "Clam", "Lobster", "Gull", "Orca", "Octopus"];

  let sock = null, role = null, code = "", me = "", hostConn = null, leaving = false, joinTimer = 0;
  let hostToken = "", pingTimer = 0, retryTimer = 0, retries = 0;
  const conns = new Map();  // host only: guest id -> { open, send }
  let H = null;             // host only: the room's real state
  let view = null;          // everyone: the latest room snapshot from the host
  let ui = "";              // which room screen is showing
  let roundToken = 0;      // invalidates asynchronous work from an older prompt or room
  let roundDive = -1;
  let roundI = -1;          // index of the prompt on screen
  let picks = [];           // this player's results, for the progress squares
  let playing = false;      // this player's own answer is still playing out on screen
  let held = null;          // a reveal that arrived meanwhile, shown once it finishes
  let myName = "";
  let createOpts = { count: 7, secs: ROUND_SECS };
  try { myName = localStorage.getItem("krillion.name") || ""; } catch (e) {}
  const randomName = () => ADJ[Math.floor(Math.random() * ADJ.length)] + ANIMAL[Math.floor(Math.random() * ANIMAL.length)] + Math.floor(Math.random() * 90 + 10);
  if (!myName) myName = randomName();

  const urlParam = k => new URLSearchParams(location.search).get(k);

  // ?server=host:port points at a local copy of the server (wrangler dev), for testing. It
  // only works on a page opened from this computer.
  const localServer = () => /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && urlParam("server");
  function roomSocket(c, query) {
    const base = localServer() ? `ws://${localServer()}` : `wss://${SERVER}`;
    const ws = new WebSocket(`${base}/krillion/room/${c}?${query}`);
    clearInterval(pingTimer);
    pingTimer = setInterval(() => { if (ws.readyState === 1) ws.send("ping"); }, PING_MS);
    return ws;
  }
  const parse = e => { if (e.data === "pong") return null; try { return JSON.parse(e.data); } catch (err) { return null; } };

  function inviteLink() {
    const extra = localServer() ? `&server=${encodeURIComponent(localServer())}` : "";
    return `${location.origin}${location.pathname}?room=${code}${extra}`;
  }

  const newCode = () => String(Math.floor(100000 + Math.random() * 900000));
  const cleanCode = s => (s || "").replace(/\D/g, "").slice(0, 6);
  const meP = () => view && view.players.find(p => p.id === me);

  // ---------- connecting ----------

  function open(prefill) {
    clearTimers();
    curRound = null;
    onQuit = null;
    ui = "connect";
    Scene.banners(false);
    Scene.set(0, true);
    screen.className = "room";
    const join = cleanCode(prefill);
    screen.innerHTML = `
      <div class="topbar"><span></span>${muteBtn()}</div>
      <div class="panel room-panel">
        <h2 class="rtitle">Dive together</h2>
        <p class="rsub">Same prompts, same clock, one shared ocean. An answer nobody else in the room gave sinks you <b>+${ONLY_YOU}</b> further.</p>
        <div class="namehead"><span>Your name</span><b>Your best: ${fmtM(bestDepth())}</b></div>
        <div class="namerow">
          <input id="name" type="text" maxlength="16" value="${esc(myName)}" autocomplete="off" spellcheck="false" aria-label="Your name">
          <button class="nbtn" id="shuffle">Shuffle</button>
        </div>
        <div class="rcard ${join ? "" : "open"}" id="createCard">
          <button class="rcard-head" id="createHead"><span><b>Create a room</b><small>Prompts per dive, time to guess</small></span><i>+</i></button>
          <div class="rcard-body">
            <div class="opt"><span>Prompts</span><div class="seg2 sm" id="optCount">${COUNTS.map(n => `<button data-v="${n}" class="${n === createOpts.count ? "on" : ""}">${n}</button>`).join("")}</div></div>
            <div class="opt"><span>Seconds</span><div class="seg2 sm" id="optSecs">${TIMES.map(n => `<button data-v="${n}" class="${n === createOpts.secs ? "on" : ""}">${n}</button>`).join("")}</div></div>
            <button class="pbtn" id="create">Create room ▶</button>
          </div>
        </div>
        <div class="joinhead">Join a private room</div>
        <form id="joinForm" class="joinrow" autocomplete="off">
          <input id="code" type="text" inputmode="numeric" maxlength="6" placeholder="6-digit code" value="${join}" spellcheck="false" aria-label="Room code">
          <button class="${join ? "pbtn" : "nbtn"}" type="submit" id="joinBtn">Join</button>
        </form>
        <div id="rerr" class="rerr" aria-live="polite"></div>
        <button class="nbtn wide" id="back">◀ Dive on your own</button>
      </div>`;
    const nameIn = $("#name"), codeIn = $("#code");
    codeIn.addEventListener("input", () => { codeIn.value = cleanCode(codeIn.value); });
    $("#shuffle").addEventListener("click", () => { Sound.play("tap"); nameIn.value = randomName(); takeName(); });
    $("#createHead").addEventListener("click", () => { Sound.play("tap"); $("#createCard").classList.toggle("open"); });
    const seg = (id, key) => $(id).querySelectorAll("button").forEach(b => b.addEventListener("click", () => {
      Sound.play("tap");
      createOpts[key] = +b.dataset.v;
      $(id).querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
    }));
    seg("#optCount", "count");
    seg("#optSecs", "secs");
    $("#create").addEventListener("click", () => { Sound.init(); create(); });
    $("#joinForm").addEventListener("submit", e => {
      e.preventDefault();
      Sound.init();
      const c = cleanCode(codeIn.value);
      if (c.length !== 6) return error("Room codes are six digits.");
      joinRoom(c);
    });
    $("#back").addEventListener("click", () => { Sound.play("tap"); cleanup(); home(); });
    (join ? $("#joinBtn") : $("#create")).focus({ preventScroll: true });
  }

  function takeName() {
    const n = ($("#name") && $("#name").value.trim()) || myName || randomName();
    myName = n.slice(0, 16);
    try { localStorage.setItem("krillion.name", myName); } catch (e) {}
    return myName;
  }

  function busy(msg) {
    screen.querySelectorAll(".room-panel button, .room-panel input").forEach(b => { b.disabled = true; });
    const e = $("#rerr");
    if (e) { e.className = "rerr info"; e.textContent = msg; }
  }

  function error(msg) {
    if (!$("#rerr")) open(code);
    screen.querySelectorAll(".room-panel button, .room-panel input").forEach(b => { b.disabled = false; });
    const e = $("#rerr");
    if (e) { e.className = "rerr"; e.textContent = msg; }
    Sound.play("wrong");
  }

  const NO_SERVER = "Couldn't reach the room server. Check your internet connection and try again.";

  function create() {
    takeName();
    busy("Creating a room…");
    tryHost(0);
  }

  // Asks the server for a room with a new code; another host may already have it.
  function tryHost(attempt) {
    code = newCode();
    leaving = false;
    hostConnect(attempt);
  }

  // The host's socket. With a token it takes back its own room after a dropped connection.
  function hostConnect(attempt, token) {
    const ws = roomSocket(code, "role=host" + (token ? "&token=" + encodeURIComponent(token) : ""));
    sock = ws;
    ws.onmessage = e => {
      if (sock !== ws) return;
      const m = parse(e);
      if (!m) return;
      if (m.t === "open") hostOpen(m);
      else if (m.t === "taken") {
        if (H) return roomLost();
        if (attempt < 5) tryHost(attempt + 1);
        else { cleanup(); error("Couldn't find a free room code. Try again."); }
      }
      else if (m.t === "join") conns.set(m.from, guestConn(m.from));
      else if (m.t === "leave") { const c = conns.get(m.from); if (c) c.open = false; conns.delete(m.from); hostDrop(m.from); }
      else if (m.from) hostReceive(m.from, m.m, conns.get(m.from) || guestConn(m.from));
    };
    ws.onclose = () => {
      if (sock !== ws || leaving) return;
      if (!H) { cleanup(); return error(NO_SERVER); }
      hostRetry();
    };
  }

  function hostOpen(m) {
    hostToken = m.token;
    retries = 0;
    clearTimeout(retryTimer);
    if (H) {
      // Back after a dropped connection: forget guests who left meanwhile.
      const still = new Set(m.guests);
      for (const p of H.players.slice()) if (p.id !== me && !still.has(p.id)) { conns.delete(p.id); hostDrop(p.id); }
      toast("Reconnected");
      return hostSync();
    }
    role = "host"; me = m.id;
    H = {
      players: [{ id: me, name: myName, color: COLORS[0], score: 0, picks: [], conn: null }],
      count: createOpts.count, secs: createOpts.secs, phase: "lobby", prompts: [], i: -1, dive: 0, answers: {}, timer: 0, currentPrompt: null, lastReveal: null,
    };
    history.replaceState(null, "", inviteLink());
    Sound.play("ping");
    hostSync();
  }

  // Each failed try closes its socket, which lands back here.
  function hostRetry() {
    if (retries === 0) toast("Connection lost. Reconnecting…");
    if (retries++ >= HOST_RETRIES) return roomLost();
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { if (H && !leaving) hostConnect(0, hostToken); }, HOST_RETRY_MS);
  }

  function roomLost() {
    cleanup();
    home();
    toast("Lost the connection, so the room closed");
  }

  // What the host's room code uses to talk to one guest.
  function guestConn(id) {
    const c = { peer: id, open: true, send: msg => { if (c.open && sock && sock.readyState === 1) sock.send(JSON.stringify({ to: id, m: msg })); } };
    return c;
  }

  function joinRoom(c) {
    takeName();
    code = c;
    busy(`Joining room ${c}…`);
    leaving = false;
    const ws = roomSocket(c, "role=guest");
    sock = ws;
    const fail = msg => { clearTimeout(joinTimer); cleanup(); error(msg); };
    joinTimer = setTimeout(() => { if (role !== "guest") fail(`Couldn't connect to room ${c}. Check the code and try again.`); }, 15000);
    ws.onmessage = e => {
      if (sock !== ws) return;
      const m = parse(e);
      if (!m) return;
      if (m.t === "open") {
        clearTimeout(joinTimer);
        role = "guest";
        me = m.id;
        hostConn = { open: true, send: msg => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); } };
        hostConn.send({ t: "hello", name: myName, v: PROTO });
      }
      else if (m.t === "nohost") fail(`There's no room ${c}. Check the code with your host.`);
      else if (m.t === "full") fail("That room is full.");
      else if (m.t === "hostgone") hostGone();
      else onMsg(m);
    };
    ws.onclose = () => {
      if (sock !== ws || leaving) return;
      if (role === "guest") hostGone("Lost the connection to the room");
      else fail(NO_SERVER);
    };
  }

  function hostGone(msg) {
    if (leaving || role !== "guest") return;
    cleanup();
    home();
    toast(msg || "The host closed the room");
  }

  function cleanup() {
    clearTimeout(joinTimer);
    clearTimeout(retryTimer);
    clearInterval(pingTimer);
    if (H) clearTimeout(H.timer);
    const ws = sock;
    sock = null; role = null; hostConn = null; H = null; view = null; ui = ""; roundI = -1; picks = [];
    hostToken = ""; retries = 0; conns.clear();
    roundToken++; roundDive = -1;
    playing = false; held = null;
    if (ws) { leaving = true; try { ws.close(); } catch (e) {} }
    if (urlParam("room")) history.replaceState(null, "", location.pathname + (localServer() ? `?server=${encodeURIComponent(localServer())}` : ""));
  }

  function leave() {
    leaving = true;
    if (role === "host" && H) {
      for (const p of H.players) if (p.conn && p.conn.open) p.conn.send({ t: "bye", msg: "The host closed the room" });
      if (sock && sock.readyState === 1) sock.send(JSON.stringify({ close: true }));
    }
    cleanup();
    home();
  }

  // Messages from this browser to the host. The host hands its own straight to itself.
  function send(msg) {
    if (role === "host") hostReceive(me, msg);
    else if (hostConn && hostConn.open) hostConn.send(msg);
  }

  // ---------- host ----------

  function snapshot() {
    return {
      t: "room", code, dive: H.dive, phase: H.phase, i: H.i, total: H.prompts.length || H.count, count: H.count, secs: H.secs,
      players: H.players.map(p => ({ id: p.id, name: p.name, color: p.color, score: p.score, host: p.id === me, done: H.phase !== "prompt" || p.waiting || !!H.answers[p.id] })),
    };
  }
  function broadcast(msg) {
    for (const p of H.players) if (p.conn && p.conn.open) p.conn.send(msg);
    onMsg(msg);
  }
  const hostSync = () => broadcast(snapshot());
  const allIn = () => H.players.every(p => p.waiting || H.answers[p.id]);

  function hostReceive(id, m, conn) {
    if (!H || !m || typeof m !== "object") return;
    if (m.t === "hello" && conn) {
      const refuse = msg => { conn.send({ t: "bye", msg }); if (sock && sock.readyState === 1) sock.send(JSON.stringify({ kick: id })); };
      if (m.v !== PROTO) { refuse("Your game is out of date. Refresh the page and try again."); return; }
      if (H.players.some(p => p.id === id)) return;
      if (H.players.length >= MAX_PLAYERS) { refuse("That room is full."); return; }
      const used = new Set(H.players.map(p => p.color));
      H.players.push({
        id, conn, score: 0, picks: [], waiting: H.phase === "prompt",   // sits out a prompt already running
        name: String(m.name || "Diver").slice(0, 16),
        color: COLORS.find(c => !used.has(c)) || COLORS[0],
      });
      conn.send({ t: "welcome", you: id });
      Sound.play("bubbles");
      hostSync();
      if (H.phase === "reveal" && H.lastReveal) conn.send(H.lastReveal);
    } else if (m.t === "answer") {
      if (H.phase !== "prompt" || m.dive !== H.dive || m.i !== H.i || H.answers[id] || !H.players.some(p => p.id === id && !p.waiting)) return;
      H.answers[id] = { typed: String(m.typed || "").slice(0, 60), how: m.how === "pass" ? "pass" : m.typed ? "hit" : "time" };
      hostSync();
      if (allIn()) {
        const i = H.i, dive = H.dive;
        setTimeout(() => hostClose(i, dive), 900);
      }
    }
  }

  function hostDrop(id) {
    if (!H) return;
    const before = H.players.length;
    H.players = H.players.filter(p => p.id !== id);
    if (H.players.length === before) return;
    hostSync();
    if (H.phase === "prompt" && allIn()) hostClose(H.i, H.dive);
  }

  function hostStart() {
    if (!H || H.phase !== "lobby") return;
    clearTimeout(H.timer);
    H.dive++;
    H.prompts = drawPrompts(H.count);
    H.players.forEach(p => { p.score = 0; p.picks = []; });
    H.i = -1;
    hostNext();
  }

  function hostNext(expectedI = H && H.i, expectedDive = H && H.dive) {
    if (!H || H.i !== expectedI || H.dive !== expectedDive || !["lobby", "reveal"].includes(H.phase)) return;
    if (H.i + 1 >= H.prompts.length) return hostEnd();
    H.i++;
    H.phase = "prompt";
    H.answers = {};
    H.lastReveal = null;
    H.players.forEach(p => { p.waiting = false; });
    const i = H.i, dive = H.dive, pi = H.prompts[i];
    H.currentPrompt = {
      t: "prompt", dive, i, secs: H.secs, total: H.prompts.length,
      question: { text: PROMPTS[pi][0], category: categoryOf(pi), tiers: tiersFor(pi) },
    };
    broadcast(H.currentPrompt);
    hostSync();
    clearTimeout(H.timer);
    H.timer = setTimeout(() => hostClose(i, dive), (COUNTDOWN + H.secs + GRACE) * 1000);
  }

  // Scores the prompt. The host checks every typed answer against the bank itself.
  function hostClose(i, dive) {
    if (!H || H.phase !== "prompt" || H.i !== i || H.dive !== dive) return;
    clearTimeout(H.timer);
    const pi = H.prompts[i], bank = bankFor(pi);
    const divers = H.players.filter(p => !p.waiting);
    const hits = divers.map(p => {
      const a = H.answers[p.id];
      return a && a.typed ? Match.find(bank, a.typed) : null;
    });
    const rows = divers.map((p, n) => {
      const hit = hits[n], a = H.answers[p.id];
      const others = hits.filter((h, m) => m !== n && h === hit).length;
      const pts = hit ? TIERS[hit.tier].pts : 0;
      const bonus = hit && divers.length > 1 && others === 0 ? ONLY_YOU : 0;
      p.score += pts + bonus;
      p.picks.push(hit ? { shown: hit.shown, tier: hit.tier } : null);
      return {
        id: p.id, name: p.name, color: p.color, typed: a ? a.typed : "", how: hit ? "hit" : a ? a.how : "time",
        shown: hit ? hit.shown : null, tier: hit ? hit.tier : null, pts, bonus,
      };
    });
    H.phase = "reveal";
    H.lastReveal = { t: "reveal", dive, i, question: H.currentPrompt.question, total: H.prompts.length, rows, last: i + 1 >= H.prompts.length };
    hostSync();                 // scores reach everyone before the reveal that shows them
    broadcast(H.lastReveal);
  }

  function hostEnd() {
    H.phase = "end";
    const players = H.players.slice().sort((a, b) => b.score - a.score).map(p => {
      const best = p.picks.filter(Boolean).sort((a, b) => TIER_ORDER.indexOf(b.tier) - TIER_ORDER.indexOf(a.tier))[0] || null;
      return { id: p.id, name: p.name, color: p.color, score: p.score, best };
    });
    hostSync();
    broadcast({ t: "end", dive: H.dive, players, total: H.prompts.length });
  }

  function hostLobby() {
    if (!H || H.phase !== "end") return;
    clearTimeout(H.timer);
    H.answers = {}; H.currentPrompt = null; H.lastReveal = null;
    H.phase = "lobby";
    H.i = -1;
    H.prompts = [];
    H.players.forEach(p => { p.score = 0; p.picks = []; });
    hostSync();
  }

  // ---------- everyone: react to the host ----------

  function onMsg(m) {
    if (!m || typeof m !== "object") return;
    if (["room", "prompt", "reveal", "end"].includes(m.t)) {
      if (!Number.isSafeInteger(m.dive) || m.dive < roundDive) return;
      if (["prompt", "reveal"].includes(m.t) && m.dive === roundDive && m.i < roundI) return;
    }
    switch (m.t) {
      case "welcome": me = m.you; break;
      case "room":
        view = m;
        if (m.phase === "lobby") renderLobby();
        else if (ui === "prompt" && m.phase === "prompt" && m.i === roundI) updateStatus();
        else if (ui === "connect" || ui === "lobby" || ui === "") renderWaiting();
        break;
      case "prompt": startPrompt(m); break;
      case "reveal": renderReveal(m); break;
      case "end": renderEnd(m); break;
      case "bye":
        leaving = true;
        cleanup();
        home();
        toast(m.msg || "You left the room");
        break;
    }
  }

  const dotsHTML = () => view ? view.players.map(q => `<i class="pdot ${q.done ? "done" : ""}" style="--c:${q.color}" title="${esc(q.name)}"></i>`).join("") : "";

  function hud(i, total) {
    return hudHTML(squaresHTML(total, picks, i), `Room ${code} · ${Math.min(i + 1, total)} of ${total}`) +
      `<div class="pstrip" id="pstrip">${dotsHTML()}</div>`;
  }

  function renderLobby() {
    roundToken++; roundDive = view.dive; roundI = -1;
    playing = false; held = null;
    ui = "lobby";
    clearTimers();
    curRound = null;
    onQuit = leave;
    picks = [];
    Scene.banners(false);
    Scene.set(0, true);
    const isHost = role === "host";
    screen.className = "room";
    screen.innerHTML = `
      <div class="topbar"><span></span>${muteBtn()}</div>
      <div class="panel room-panel">
        <div class="codehead">Room code</div>
        <div class="code-big" aria-label="Room code ${code.split("").join(" ")}">${code.split("").map(ch => `<span>${ch}</span>`).join("")}</div>
        <button class="nbtn wide" id="copyLink">Copy invite link</button>
        <button class="nbtn wide" id="chatShare">Share to chat</button>
        <div class="plisthead"><span>Divers</span><span>${view.players.length}/${MAX_PLAYERS}</span></div>
        <ul class="plist">${view.players.map(p => `
          <li><i class="pdot done" style="--c:${p.color}"></i><span class="pn">${esc(p.name)}</span>
            ${p.host ? `<span class="tag">Host</span>` : ""}${p.id === me ? `<span class="tag you">You</span>` : ""}</li>`).join("")}
        </ul>
        <div class="rules">${view.count} prompts · ${view.secs}s each</div>
        ${isHost ? `
          <button class="pbtn big" id="start">▼ Start descent ▼</button>
          ${view.players.length < 2 ? `<div class="hint">Share the code so friends can join. You can also start on your own.</div>` : ""}`
        : `<div class="hint wait-host">Waiting for the host to start</div>`}
        <button class="nbtn wide" id="leave">Leave room</button>
      </div>`;
    $("#copyLink").addEventListener("click", () => copyInvite());
    // Opens chat in a new tab (so this room stays open) with a "send this invite to…" picker.
    $("#chatShare").addEventListener("click", () => { Sound.play("tap"); window.open("../chat/index.html?share=krillion:" + encodeURIComponent(code), "_blank"); });
    $("#leave").addEventListener("click", () => { Sound.play("tap"); leave(); });
    if (isHost) $("#start").addEventListener("click", () => { Sound.play("ping"); hostStart(); });
  }

  function copyInvite() {
    const link = inviteLink();
    Sound.play("tap");
    const done = () => toast("Invite link copied");
    if (navigator.share && matchMedia("(pointer: coarse)").matches) {
      navigator.share({ text: `Join my Krillion room: ${code}`, url: link }).catch(() => {});
    } else if (navigator.clipboard) navigator.clipboard.writeText(link).then(done, () => fallbackCopy(link) && done());
    else if (fallbackCopy(link)) done();
  }

  function renderWaiting() {
    if (!view) return;
    ui = "waiting";
    clearTimers();
    curRound = null;
    onQuit = leave;
    screen.className = "room";
    screen.innerHTML = `
      <div class="topbar"><span></span>${muteBtn()}</div>
      <div class="panel room-panel">
        <h2 class="rtitle">You're in</h2>
        <p class="rsub">A dive is already under way in room ${code}. You'll join at the next prompt.</p>
        ${standingsHTML(view.players)}
        <button class="nbtn wide" id="leave">Leave room</button>
      </div>`;
    $("#leave").addEventListener("click", () => leave());
  }

  function startPrompt(m) {
    if (!m.question || typeof m.question.text !== "string" || !m.question.tiers) return;
    if (m.dive === roundDive && m.i === roundI && ui === "prompt") return;
    const token = ++roundToken;
    roundDive = m.dive;
    ui = "prompt";
    roundI = m.i;
    onQuit = leave;
    if (m.i === 0) { picks = []; Scene.set(0, true); Sound.play("ping"); }
    playing = false; held = null;
    playRound({
      prompt: m.question, secs: m.secs, hud: hud(m.i, m.total),
      onResolve: async (hit, typed, r, how) => {
        if (token !== roundToken || r !== curRound) return;
        send({ t: "answer", dive: m.dive, i: m.i, typed: hit ? typed : "", how });
        const p = meP();
        playing = true;
        await revealSequence({ hit, typed, how, bank: r.bank, depth: ((p ? p.score : 0) + (hit ? TIERS[hit.tier].pts : 0)) * METRES_PER_PT });
        if (token !== roundToken) return;
        playing = false;
        if (held) { const h = held; held = null; renderReveal(h); return; }
        $("#bottom").innerHTML = `<div class="waitbar" id="waitMsg"></div>`;
        updateStatus();
      },
    });
  }

  function updateStatus() {
    if (!view) return;
    const s = $("#pstrip");
    if (s) s.innerHTML = dotsHTML();
    const w = $("#waitMsg");
    if (w) {
      const left = view.players.filter(q => !q.done && q.id !== me);
      w.innerHTML = left.length ? `waiting for ${left.map(q => `<b style="color:${q.color}">${esc(q.name)}</b>`).join(", ")}…` : "everyone's in. revealing…";
    }
  }

  function renderReveal(m) {
    // Let this player's own answer finish sinking before showing everyone's.
    if (playing) { held = m; return; }
    // The host closed the prompt (time's up everywhere): stop this browser's clock too.
    if (curRound && !curRound.over) { curRound.over = true; clearTimers(); Sound.play("timeout"); }
    curRound = null;
    ui = "reveal";
    roundI = m.i;
    onQuit = leave;
    const isHost = role === "host";
    roundDive = m.dive;
    const mine = m.rows.find(r => r.id === me);
    if (mine && picks.length === m.i) picks.push({ tier: mine.tier });
    const rows = m.rows.slice().sort((a, b) => (b.pts + b.bonus) - (a.pts + a.bonus));
    const p = meP();
    Scene.set((p ? p.score : 0) * METRES_PER_PT);
    screen.className = "play room-reveal";
    screen.innerHTML = `
      ${hud(m.i, m.total)}
      <div class="stage" id="stage">
        <div class="panel reveal">
          <div class="pcat">${esc(m.question.category)}</div>
          <h2 class="ptext sm">${esc(m.question.text)}</h2>
          <ul class="answers">${rows.map(r => `
            <li class="${r.id === me ? "me" : ""}">
              <i class="pdot done" style="--c:${r.color}"></i>
              <span class="an">${esc(r.name)}</span>
              <span class="aa">${r.shown ? esc(r.shown) : `<i>${r.how === "pass" ? "passed" : r.typed ? esc(r.typed) : "out of air"}</i>`}</span>
              <span class="pills">
                <span class="tagc" style="--c:${r.tier ? TIERS[r.tier].color : "#59647f"}">${r.tier ? `${TIERS[r.tier].name} +${r.pts}` : "+0"}</span>
                ${r.bonus ? `<span class="tagc" style="--c:#ffd23f">only you +${r.bonus}</span>` : ""}
              </span>
            </li>`).join("")}
          </ul>
          ${standingsHTML(view ? view.players : [])}
        </div>
      </div>
      <div class="bottom" id="bottom">
        ${isHost ? `<button class="pbtn next" id="next">${m.last ? "Final results" : "Next"} ▶</button>` : `<div class="waitbar wait-host">waiting for the host…</div>`}
      </div>`;
    if (isHost) {
      const next = $("#next");
      next.focus({ preventScroll: true });
      next.addEventListener("click", () => { Sound.play("tap"); hostNext(m.i, m.dive); });
    }
  }

  function standingsHTML(players) {
    const list = players.slice().sort((a, b) => b.score - a.score);
    return `<ol class="standings">${list.map((p, n) => `
      <li class="${p.id === me ? "me" : ""}"><span class="rk">${n + 1}</span><i class="pdot done" style="--c:${p.color}"></i>
        <span class="sn">${esc(p.name)}</span><span class="sd">${fmtM(p.score * METRES_PER_PT)}</span></li>`).join("")}</ol>`;
  }

  function renderEnd(m) {
    roundToken++; roundDive = m.dive;
    playing = false; held = null;
    ui = "end";
    clearTimers();
    curRound = null;
    onQuit = leave;
    Scene.banners(false);
    const isHost = role === "host";
    const p = m.players.find(q => q.id === me);
    const myRank = m.players.indexOf(p);
    Scene.set((p ? p.score : 0) * METRES_PER_PT);
    Sound.play("bubbles");
    screen.className = "end";
    screen.innerHTML = `
      <div class="topbar"><span></span>${muteBtn()}</div>
      <div class="panel endp">
        <div class="elabel">Room ${code} · ${m.total} prompts</div>
        <div class="edepth">${myRank === 0 && m.players.length > 1 ? "You win!" : `#${myRank + 1}`}</div>
        <div class="ezone">${p ? `${fmtM(p.score * METRES_PER_PT)} · ${Scene.zone(p.score * METRES_PER_PT).name}` : ""}</div>
        <ol class="podium">${m.players.map((q, n) => `
          <li class="${q.id === me ? "me" : ""}">
            <span class="medal">${n + 1}</span>
            <i class="pdot done" style="--c:${q.color}"></i>
            <span class="pn">${esc(q.name)}</span>
            <span class="pd">${fmtM(q.score * METRES_PER_PT)}<small>${fmt(q.score)} pts</small></span>
            ${q.best ? `<span class="pb">best: <b style="color:${TIERS[q.best.tier].color}">${esc(q.best.shown)}</b></span>` : ""}
          </li>`).join("")}
        </ol>
        ${isHost ? `<button class="pbtn" id="again">Play again ▶</button>` : `<div class="hint wait-host">Waiting for the host to start another dive</div>`}
        <button class="nbtn wide" id="leave">Leave room</button>
      </div>`;
    if (isHost) $("#again").addEventListener("click", () => { Sound.play("tap"); hostLobby(); });
    $("#leave").addEventListener("click", () => { Sound.play("tap"); leave(); });
  }

  // A shared invite link opens straight onto the join screen.
  const invited = cleanCode(urlParam("room"));
  if (invited.length === 6) open(invited);

  return { open, leave, get active() { return !!role; } };
})();
