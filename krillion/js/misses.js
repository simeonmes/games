"use strict";
// Sends answers the bank didn't accept to the site's server (counter/worker.js), so the bank
// can grow where players actually look. misses.html shows the list (it needs the mod key).
//
// Each miss is the prompt and the typed answer, normalised by Match.norm. With them goes this
// browser's random visitor id from site.js, so one player typing the same thing twice in a
// day counts once; the server keeps that id for the day only. Nothing else is sent, and
// nothing is sent from a copy of the game that isn't on the real site.

const Misses = (() => {
  const SERVER = "games-live.simeonmeseret18.workers.dev";
  const URL = `https://${SERVER}/krillion/miss`;
  const PER_SEND = 20;
  // The bank tools load this file in Node, where there is no page to send from.
  const browser = typeof document !== "undefined";
  const live = browser && location.hostname === "simeonmes.github.io";
  const queue = [];

  let vid = null;
  try { vid = browser && localStorage.getItem("site-vid"); } catch (e) {}
  if (!/^[a-z0-9]{8,40}$/.test(vid || "")) vid = Math.random().toString(36).slice(2) + Date.now().toString(36);

  function add(prompt, typed) {
    const a = Match.norm(String(typed || "")).slice(0, 40).trim();
    if (!live || !prompt || a.length < 2 || queue.length >= 60) return;
    if (!queue.some(m => m.q === prompt && m.a === a)) queue.push({ q: prompt, a });
  }

  // sendBeacon sends plain text, which needs no CORS preflight and still arrives when the page
  // is closing. If the browser refuses (too much queued), the misses are dropped, not retried.
  function flush() {
    while (queue.length) {
      const body = JSON.stringify({ vid, misses: queue.splice(0, PER_SEND) });
      if (!(navigator.sendBeacon && navigator.sendBeacon(URL, body))) {
        fetch(URL, { method: "POST", body, keepalive: true }).catch(() => {});
      }
    }
  }

  if (browser) {
    addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });
  }

  return { add, flush };
})();
