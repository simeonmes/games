// Voice and video calls for chat's voice channels, with WebRTC.
//
// Everyone in a call has one RTCPeerConnection to every other person in it (a "mesh"), so this
// file never talks to the chat server itself: chat.js passes messages in and out.
//
//   const call = new ChatVoice.Call({ sid, ice, relay, send, onChange, onSpeaking });
//   call.start(mic, peers)      join: offer a connection to everyone already there
//   call.signal(from, data)     a vc-sig message from another tab in the call
//   call.sync(users)            the server's list of who's in the call (closes connections to leavers)
//   call.setMic / setCam / setScreen / setDeaf, call.leave()
//
// How two browsers connect:
//   1. The newcomer makes an "offer" (what it can send and receive) and sends it through the chat
//      server with send(to, { sdp }). The other side replies with an "answer" the same way.
//   2. Both sides then send "ICE candidates", ways they might be reached ({ ice }). With relay on,
//      the only candidates are addresses on the TURN relay, so nobody learns anyone's IP address.
//   3. Once a route works, sound and video flow between the browsers (through the relay).
//
// Every connection has exactly three slots, always in the same order: 0 sound, 1 camera,
// 2 screen share. Turning the camera or screen share on or off just puts a picture in a slot or
// takes it out (replaceTrack), so the connection never has to be set up again. Which slots are
// switched on comes from the chat server's vc messages, not from the connection.
(() => {
  const SLOTS = ['audio', 'video', 'video'];
  const MIC = 0, CAM = 1, SCR = 2;
  // Upload per stream, per person: with 5 others, a camera costs about 5 × 450 kbit/s.
  const RATE = [null, 450e3, 1200e3];
  const SPEAK_LEVEL = 0.025;           // loudness (0 to 1) that counts as talking
  const SPEAK_HOLD_MS = 350;           // stay "talking" this long after the last loud moment

  const micConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

  class Peer {
    constructor(call, sid, offerer) {
      this.call = call;
      this.sid = sid;
      this.offerer = offerer;          // only the newcomer ever makes offers, so offers never cross
      this.tracks = [null, null, null]; // what this person sends us, by slot
      this.state = 'connecting';
      this.waiting = [];               // ICE candidates that came before the offer or answer
      this.queue = Promise.resolve();  // signaling messages are handled one at a time, in order
      this.audio = null;
      this.closed = false;
      const pc = this.pc = new RTCPeerConnection({ iceServers: call.ice, iceTransportPolicy: call.relay ? 'relay' : 'all' });
      pc.onicecandidate = e => { if (e.candidate) call.send(sid, { ice: e.candidate.toJSON() }); };
      pc.ontrack = e => {
        const slot = pc.getTransceivers().indexOf(e.transceiver);
        if (slot < 0 || slot > 2) return;
        this.tracks[slot] = e.track;
        if (slot === MIC) this.playAudio(e.track);
        call.changed();
      };
      pc.onconnectionstatechange = () => this.onState();
      if (offerer) {
        this.tx = SLOTS.map(kind => pc.addTransceiver(kind, { direction: 'sendrecv' }));
        this.fill();
        this.run(() => this.offer());
      }
    }

    run(fn) { this.queue = this.queue.then(fn).catch(e => console.warn('call:', e && e.message || e)); }

    // Puts our microphone, camera and screen into the three slots.
    fill() {
      const l = this.call.local;
      [l.mic, l.cam, l.scr].forEach((track, i) => this.put(i, track));
    }
    put(slot, track) {
      if (!this.tx || !this.tx[slot]) return;
      const sender = this.tx[slot].sender;
      if (sender.track === track) return;
      sender.replaceTrack(track || null).then(() => this.limit(slot)).catch(() => {});
    }
    // Caps how much upload a camera or screen share uses.
    limit(slot) {
      if (!RATE[slot] || !this.tx) return;
      const sender = this.tx[slot].sender;
      try {
        const p = sender.getParameters();
        if (!p.encodings || !p.encodings.length) return;
        if (p.encodings[0].maxBitrate === RATE[slot]) return;
        p.encodings[0].maxBitrate = RATE[slot];
        sender.setParameters(p).catch(() => {});
      } catch (e) {}
    }

    async offer(restart) {
      if (this.closed) return;
      const pc = this.pc;
      const desc = await pc.createOffer(restart ? { iceRestart: true } : undefined);
      await pc.setLocalDescription(desc);
      this.call.send(this.sid, { sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
    }

    signal(data) {
      this.run(async () => {
        if (this.closed) return;
        const pc = this.pc;
        if (data.sdp && (data.sdp.type === 'offer' || data.sdp.type === 'answer') && typeof data.sdp.sdp === 'string') {
          if (data.sdp.type === 'offer' && this.offerer) return; // we offer to them, never the other way
          if (data.sdp.type === 'answer' && !this.offerer) return;
          await pc.setRemoteDescription(data.sdp);
          if (data.sdp.type === 'offer') {
            if (!this.tx) {
              // The offer made the three slots; send our side in them too.
              this.tx = pc.getTransceivers().slice(0, 3);
              for (const t of this.tx) t.direction = 'sendrecv';
              this.fill();
            }
            await pc.setLocalDescription(await pc.createAnswer());
            this.call.send(this.sid, { sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
          }
          for (const c of this.waiting.splice(0)) await pc.addIceCandidate(c).catch(() => {});
          [CAM, SCR].forEach(s => this.limit(s));
        } else if (data.ice && typeof data.ice === 'object') {
          if (!pc.remoteDescription) this.waiting.push(data.ice);
          else await pc.addIceCandidate(data.ice).catch(() => {});
        }
      });
    }

    onState() {
      const s = this.pc.connectionState;
      clearTimeout(this.retry);
      if (s === 'connected') this.state = 'connected';
      else if (s === 'failed') {
        this.state = 'failed';
        // A dropped route (a phone switching from Wi-Fi to data): the offerer looks for a new one.
        if (this.offerer) this.run(() => this.offer(true));
      } else if (s === 'disconnected') {
        this.state = 'connecting';
        // Often comes back by itself; if not after a few seconds, look for a new route.
        if (this.offerer) this.retry = setTimeout(() => this.run(() => this.offer(true)), 5000);
      }
      this.call.changed();
    }

    playAudio(track) {
      if (!this.audio) {
        this.audio = document.createElement('audio');
        this.audio.autoplay = true;
        this.call.box().append(this.audio);
      }
      const stream = new MediaStream([track]);
      this.audio.srcObject = stream;
      this.audio.play().catch(() => {});
      this.call.watch(this.sid, stream);
      this.call.applyAudio(this);
    }

    close() {
      this.closed = true;
      clearTimeout(this.retry);
      try { this.pc.close(); } catch (e) {}
      if (this.audio) { this.audio.srcObject = null; this.audio.remove(); }
      this.call.unwatch(this.sid);
    }
  }

  class Call {
    constructor(o) {
      this.sid = o.sid;
      this.ice = o.ice || [];
      this.relay = !!o.relay;
      this.sendOut = o.send;
      this.onChange = o.onChange || (() => {});
      this.onSpeaking = o.onSpeaking || (() => {});
      this.peers = new Map();          // sid → Peer
      this.local = { mic: null, cam: null, scr: null };
      this.micOn = false;
      this.deaf = false;
      this.silenced = () => false;     // set by chat.js: sid → true if we shouldn't hear them
      this.meters = new Map();         // sid → { analyser, buf, last }
      this.talking = new Set();
      this.ended = false;
      this.timer = setInterval(() => this.measure(), 100);
      try { this.ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { this.ctx = null; }
    }

    send(to, data) { if (!this.ended) this.sendOut(to, data); }
    changed() { if (!this.ended) this.onChange(); }
    box() {
      let b = document.getElementById('callAudio');
      if (!b) { b = document.createElement('div'); b.id = 'callAudio'; b.hidden = true; document.body.append(b); }
      return b;
    }

    // mic: the microphone track (null to listen only). peers: sids already in the channel.
    start(mic, peers) {
      this.local.mic = mic || null;
      this.micOn = !!mic;
      if (mic) this.watch(this.sid, new MediaStream([mic]));
      for (const sid of peers) if (sid !== this.sid && !this.peers.has(sid)) this.peers.set(sid, new Peer(this, sid, true));
      this.changed();
    }

    signal(from, data) {
      if (this.ended || from === this.sid) return;
      let p = this.peers.get(from);
      if (!p) {
        // Someone new: only their offer starts a connection.
        if (!data.sdp || data.sdp.type !== 'offer') return;
        p = new Peer(this, from, false);
        this.peers.set(from, p);
      }
      p.signal(data);
    }

    // users: the server's list for this voice channel. Anyone gone from it is hung up on.
    sync(users) {
      const here = new Set(users.map(u => u.sid));
      for (const [sid, p] of this.peers) if (!here.has(sid)) { p.close(); this.peers.delete(sid); }
      this.applyAudioAll();
    }

    setMic(on) {
      this.micOn = !!on && !!this.local.mic;
      if (this.local.mic) this.local.mic.enabled = this.micOn;
      this.changed();
    }

    // Swaps the microphone for another one (or adds one after listening only).
    useMic(track) {
      const old = this.local.mic;
      this.local.mic = track;
      if (old && old !== track) old.stop();
      for (const p of this.peers.values()) p.put(MIC, track);
      this.unwatch(this.sid);
      if (track) this.watch(this.sid, new MediaStream([track]));
      this.setMic(!!track);
    }

    async setCam(on) {
      if (on && !this.local.cam) {
        const s = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 30 } } });
        if (this.ended) { s.getTracks().forEach(t => t.stop()); return; }
        this.local.cam = s.getVideoTracks()[0];
        this.local.cam.onended = () => this.setCam(false).then(() => this.onEnded && this.onEnded('cam'));
      } else if (!on && this.local.cam) {
        this.local.cam.stop();
        this.local.cam = null;
      } else return;
      for (const p of this.peers.values()) p.put(CAM, this.local.cam);
      this.changed();
    }

    async setScreen(on) {
      if (on && !this.local.scr) {
        const s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 30 } }, audio: false });
        if (this.ended) { s.getTracks().forEach(t => t.stop()); return; }
        const t = s.getVideoTracks()[0];
        t.contentHint = 'detail';
        // The browser's own "Stop sharing" button.
        t.onended = () => this.setScreen(false).then(() => this.onEnded && this.onEnded('scr'));
        this.local.scr = t;
      } else if (!on && this.local.scr) {
        this.local.scr.stop();
        this.local.scr = null;
      } else return;
      for (const p of this.peers.values()) p.put(SCR, this.local.scr);
      this.changed();
    }

    setDeaf(on) {
      this.deaf = !!on;
      this.applyAudioAll();
      this.changed();
    }

    applyAudio(p) { if (p.audio) p.audio.muted = this.deaf || this.silenced(p.sid); }
    applyAudioAll() { for (const p of this.peers.values()) this.applyAudio(p); }

    // A MediaStream with a video track for one person, or null: what to show on their tile.
    video(sid, slot) {
      if (sid === this.sid) {
        const t = slot === SCR ? this.local.scr : this.local.cam;
        return t ? this.streamFor('me:' + slot, t) : null;
      }
      const p = this.peers.get(sid);
      const t = p && p.tracks[slot];
      return t ? this.streamFor(sid + ':' + slot, t) : null;
    }
    // The same MediaStream object each time for the same track, so videos don't flicker on redraw.
    streamFor(key, track) {
      this.streams = this.streams || new Map();
      const had = this.streams.get(key);
      if (had && had.track === track) return had.stream;
      const stream = new MediaStream([track]);
      this.streams.set(key, { track, stream });
      return stream;
    }

    peerState(sid) { const p = this.peers.get(sid); return p ? p.state : sid === this.sid ? 'connected' : 'connecting'; }

    // ---- who's talking: loudness of each person's sound, ten times a second ----
    watch(sid, stream) {
      if (!this.ctx) return;
      this.unwatch(sid);
      try {
        const src = this.ctx.createMediaStreamSource(stream);
        const analyser = this.ctx.createAnalyser();
        analyser.fftSize = 512;
        src.connect(analyser);
        this.meters.set(sid, { src, analyser, buf: new Uint8Array(analyser.fftSize), last: 0 });
      } catch (e) {}
    }
    unwatch(sid) {
      const m = this.meters.get(sid);
      if (m) { try { m.src.disconnect(); } catch (e) {} this.meters.delete(sid); }
      if (this.talking.delete(sid)) this.onSpeaking(this.talking);
    }
    measure() {
      if (!this.ctx) return;
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      const now = performance.now();
      let changed = false;
      for (const [sid, m] of this.meters) {
        m.analyser.getByteTimeDomainData(m.buf);
        let sum = 0;
        for (let i = 0; i < m.buf.length; i++) { const v = (m.buf[i] - 128) / 128; sum += v * v; }
        const muted = sid === this.sid ? !this.micOn : this.deaf || this.silenced(sid);
        if (!muted && Math.sqrt(sum / m.buf.length) > SPEAK_LEVEL) m.last = now;
        const on = now - m.last < SPEAK_HOLD_MS;
        if (on !== this.talking.has(sid)) { changed = true; if (on) this.talking.add(sid); else this.talking.delete(sid); }
      }
      if (changed) this.onSpeaking(this.talking);
    }

    leave() {
      if (this.ended) return;
      this.ended = true;
      clearInterval(this.timer);
      for (const p of this.peers.values()) p.close();
      this.peers.clear();
      for (const t of Object.values(this.local)) if (t) t.stop();
      this.local = { mic: null, cam: null, scr: null };
      for (const sid of [...this.meters.keys()]) this.unwatch(sid);
      if (this.ctx) this.ctx.close().catch(() => {});
    }
  }

  // Asks for the microphone. Throws if there's none or the person said no.
  const getMic = async () => (await navigator.mediaDevices.getUserMedia({ audio: micConstraints })).getAudioTracks()[0];

  const supported = () => !!(window.RTCPeerConnection && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const canShare = () => !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);

  window.ChatVoice = { Call, getMic, supported, canShare, MIC, CAM, SCR };
})();
