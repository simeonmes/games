// Krillion live rooms. One object per six-digit room code passes messages between the host's
// browser, which runs the room (picks the prompts, scores every answer), and the guests'.
// It doesn't read the game messages; it only knows which socket is the host and which are
// guests, and stamps each guest message with that guest's id so nobody can pretend to be
// someone else. Sockets hibernate between messages, so a quiet room costs next to nothing.
//
//   GET /krillion/room/<code>?role=host[&token=…]   WebSocket for the host
//   GET /krillion/room/<code>?role=guest            WebSocket for a guest
//
// Server → host:  {"t":"open","id":"h","token":…,"guests":[ids]}  room is yours (token resumes it)
//                 {"t":"taken"}            someone else hosts that code; pick another
//                 {"t":"join","from":id}   a guest connected
//                 {"t":"leave","from":id}  a guest disconnected
//                 {"from":id,"m":…}        a message from a guest
// Host → server:  {"to":id|"*","m":…}      send m to one guest or all of them
//                 {"kick":id}              disconnect a guest (after a "bye")
//                 {"close":true}           end the room now
// Server → guest: {"t":"open","id":…}, {"t":"nohost"}, {"t":"full"}, {"t":"hostgone"},
//                 otherwise exactly what the host sent.
// Guest → server: any JSON message, delivered to the host as {"from":id,"m":…}.
// Either side may send the text "ping"; the answer "pong" comes without waking the object.

import { DurableObject } from 'cloudflare:workers';

const HOST_GRACE_MS = 30 * 1000;   // a host whose connection drops has this long to come back
const MAX_GUESTS = 12;             // the game allows 7 guests; a few spare for reconnects
const GUEST_MSG_MAX = 4 * 1024;    // guests only send names and answers
const HOST_MSG_MAX = 1024 * 1024;  // a prompt carries its whole answer list

export class KrillionRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  host() { return this.ctx.getWebSockets('host')[0] || null; }
  guests() { return this.ctx.getWebSockets('guest'); }
  guestIds() { return this.guests().map(ws => (ws.deserializeAttachment() || {}).id).filter(Boolean); }

  async fetch(req) {
    const role = new URL(req.url).searchParams.get('role');
    const token = new URL(req.url).searchParams.get('token') || '';
    const [client, server] = Object.values(new WebSocketPair());
    const reply = msg => {
      server.accept();
      server.send(JSON.stringify(msg));
      server.close(1000, msg.t);
      return new Response(null, { status: 101, webSocket: client });
    };

    if (role === 'host') {
      const saved = await this.ctx.storage.get('token');
      if (saved && token !== saved) return reply({ t: 'taken' });
      // Coming back: the old socket may not have noticed it's gone yet.
      for (const old of this.ctx.getWebSockets('host')) { try { old.close(1000, 'replaced'); } catch (e) {} }
      const t = saved || crypto.randomUUID();
      if (!saved) await this.ctx.storage.put('token', t);
      await this.ctx.storage.deleteAlarm();
      this.ctx.acceptWebSocket(server, ['host']);
      server.serializeAttachment({ role: 'host' });
      server.send(JSON.stringify({ t: 'open', id: 'h', token: t, guests: this.guestIds() }));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (role === 'guest') {
      const host = this.host();
      if (!host) return reply({ t: 'nohost' });
      if (this.guests().length >= MAX_GUESTS) return reply({ t: 'full' });
      const n = ((await this.ctx.storage.get('n')) || 0) + 1;
      await this.ctx.storage.put('n', n);
      const id = 'g' + n;
      this.ctx.acceptWebSocket(server, ['guest', id]);
      server.serializeAttachment({ role: 'guest', id });
      server.send(JSON.stringify({ t: 'open', id }));
      host.send(JSON.stringify({ t: 'join', from: id }));
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('role must be host or guest', { status: 400 });
  }

  async webSocketMessage(ws, msg) {
    if (typeof msg !== 'string') return;
    const me = ws.deserializeAttachment() || {};
    let m;
    if (me.role === 'guest') {
      if (msg.length > GUEST_MSG_MAX) return;
      try { m = JSON.parse(msg); } catch (e) { return; }
      const host = this.host();
      if (host) host.send(JSON.stringify({ from: me.id, m }));
      return;
    }
    if (me.role !== 'host' || msg.length > HOST_MSG_MAX) return;
    try { m = JSON.parse(msg); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.close) return this.end();
    if (m.kick) {
      for (const g of this.ctx.getWebSockets(String(m.kick))) { try { g.close(1000, 'kicked'); } catch (e) {} }
      return;
    }
    const out = JSON.stringify(m.m);
    if (out === undefined) return;
    const to = m.to === '*' ? this.guests() : this.ctx.getWebSockets(String(m.to)).filter(g => (g.deserializeAttachment() || {}).role === 'guest');
    for (const g of to) { try { g.send(out); } catch (e) {} }
  }

  async webSocketClose(ws, code) {
    try { ws.close(code, 'bye'); } catch (e) {}
    const me = ws.deserializeAttachment() || {};
    if (me.role === 'guest') {
      const host = this.host();
      if (host) host.send(JSON.stringify({ t: 'leave', from: me.id }));
    } else if (me.role === 'host' && !this.ctx.getWebSockets('host').some(h => h !== ws)) {
      await this.ctx.storage.setAlarm(Date.now() + HOST_GRACE_MS);
    }
  }

  async webSocketError(ws) {
    return this.webSocketClose(ws, 1011);
  }

  // The host didn't come back in time.
  async alarm() {
    if (!this.host()) await this.end();
  }

  // Tells the guests, disconnects everyone and forgets the room, so the code can be used again.
  async end() {
    for (const g of this.guests()) {
      try { g.send(JSON.stringify({ t: 'hostgone' })); g.close(1000, 'room closed'); } catch (e) {}
    }
    for (const h of this.ctx.getWebSockets('host')) { try { h.close(1000, 'room closed'); } catch (e) {} }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
