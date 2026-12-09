// Worker entry: routing, CORS/Origin checks, room creation.
// The Durable Object `Room` is a thin shell around the pure state machine in
// machine.js: it persists state, routes messages, manages sockets and alarms.

import { DurableObject } from 'cloudflare:workers';
import {
  createRoom,
  migrateRoom,
  reduce,
  tick,
  viewFor,
  nextAlarmAt,
  isExpired,
  DEFAULT_MINUTE_MS,
} from './machine.js';

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 4;
const CODE_RE = new RegExp(`^[${CODE_CHARS}]{${CODE_LENGTH}}$`);
const MAX_FRAME = 4096;

const ALLOWED_ORIGIN = 'https://shijuli2015.github.io';
const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

export function isAllowedOrigin(origin) {
  return typeof origin === 'string' && (origin === ALLOWED_ORIGIN || LOCAL_ORIGIN_RE.test(origin));
}

function corsHeaders(origin) {
  const h = { Vary: 'Origin' };
  if (isAllowedOrigin(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Content-Type';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(origin) },
  });
}

function randomCode() {
  // Rejection sampling keeps the 31-character alphabet unbiased.
  let out = '';
  const buf = new Uint8Array(16);
  while (out.length < CODE_LENGTH) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < 248 && out.length < CODE_LENGTH) out += CODE_CHARS[b % CODE_CHARS.length];
    }
  }
  return out;
}

function randomToken() {
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    const wsMatch = /^\/rooms\/([^/]+)\/ws$/.exec(path);
    const known = path === '/rooms' || wsMatch !== null;
    if (!known) return json({ error: 'not_found' }, 404, origin);

    // Only our site and local development addresses may talk to the server.
    if (!isAllowedOrigin(origin)) return json({ error: 'forbidden_origin' }, 403, origin);

    if (path === '/rooms') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, origin);
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const code = randomCode();
        const stub = env.ROOM.get(env.ROOM.idFromName(code));
        const res = await stub.fetch('https://room/init', {
          method: 'POST',
          headers: { 'X-Room-Code': code },
        });
        if (res.status === 200) return json({ code }, 200, origin);
      }
      return json({ error: 'no_free_code' }, 503, origin);
    }

    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, origin);
    const code = wsMatch[1];
    if (!CODE_RE.test(code)) return json({ error: 'not_found' }, 404, origin);
    const stub = env.ROOM.get(env.ROOM.idFromName(code));
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      // A browser cannot read the status of a failed WebSocket handshake, so
      // the page probes with a plain GET: a missing room must answer 404 here.
      const probe = await stub.fetch('https://room/exists');
      if (probe.status !== 200) return json({ error: 'not_found' }, 404, origin);
      return json({ error: 'expected_websocket' }, 426, origin);
    }
    return stub.fetch('https://room/ws', request);
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.room = null;
    // Dev-only: DEV_FAST_CLOCK=1 makes one "draft minute" last one second so
    // the deadline can be exercised end to end. Off by default.
    const fast = env.DEV_FAST_CLOCK === '1' || env.DEV_FAST_CLOCK === 1 || env.DEV_FAST_CLOCK === true;
    this.minuteMs = fast ? 1000 : DEFAULT_MINUTE_MS;
    ctx.blockConcurrencyWhile(async () => {
      // Rooms stored before the table size became configurable have no
      // `size`; migrateRoom treats them as 8-seat rooms.
      this.room = migrateRoom((await ctx.storage.get('room')) ?? null);
    });
  }

  machineCtx() {
    return { now: Date.now(), rng: Math.random, newToken: randomToken, minuteMs: this.minuteMs };
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/init') {
      if (this.room !== null) return new Response('exists', { status: 409 });
      const code = request.headers.get('X-Room-Code');
      if (!CODE_RE.test(code || '')) return new Response('bad code', { status: 400 });
      this.room = createRoom(code, Date.now());
      await this.save();
      return new Response('ok', { status: 200 });
    }

    if (url.pathname === '/exists') {
      return new Response(null, { status: this.room === null ? 404 : 200 });
    }

    if (url.pathname === '/ws') {
      if (this.room === null) {
        return json({ error: 'not_found' }, 404, request.headers.get('Origin'));
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ token: null });
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('not found', { status: 404 });
  }

  async save() {
    await this.ctx.storage.put('room', this.room);
    await this.ctx.storage.setAlarm(nextAlarmAt(this.room));
  }

  tokenOf(ws) {
    try {
      const att = ws.deserializeAttachment();
      return att && typeof att.token === 'string' ? att.token : null;
    } catch {
      return null;
    }
  }

  send(ws, msg) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Socket already gone; its close handler will update `connected`.
    }
  }

  /** Sends each identified socket its own view, then any room-wide events. */
  broadcast(events, except) {
    const sockets = this.ctx.getWebSockets().filter((ws) => ws !== except);
    const identified = [];
    const connected = new Set();
    for (const ws of sockets) {
      const token = this.tokenOf(ws);
      if (token !== null) {
        identified.push([ws, token]);
        connected.add(token);
      }
    }
    const now = Date.now();
    for (const [ws, token] of identified) {
      this.send(ws, viewFor(this.room, token, { now, connected }));
      for (const ev of events) if (ev.to === 'all') this.send(ws, ev.msg);
    }
  }

  async webSocketMessage(ws, message) {
    if (this.room === null) {
      ws.close(4004, 'room closed');
      return;
    }
    let msg = null;
    if (typeof message === 'string' && message.length <= MAX_FRAME) {
      try {
        msg = JSON.parse(message);
      } catch {
        msg = null;
      }
    }
    if (msg !== null && typeof msg === 'object' && msg.t === 'say') {
      // At most one voice line per connection per second; extras are dropped.
      const att = ws.deserializeAttachment() || {};
      const nowMs = Date.now();
      if (typeof att.lastSay === 'number' && nowMs - att.lastSay < 1000) return;
      const said = reduce(this.room, this.tokenOf(ws), msg, this.machineCtx());
      for (const ev of said.events) {
        if (ev.to === 'self') this.send(ws, ev.msg);
        else {
          ws.serializeAttachment({ ...att, lastSay: nowMs });
          for (const peer of this.ctx.getWebSockets()) {
            if (this.tokenOf(peer) !== null) this.send(peer, ev.msg);
          }
        }
      }
      return;
    }
    const result = reduce(this.room, this.tokenOf(ws), msg, this.machineCtx());
    if (result.changed) {
      this.room = result.state;
      await this.save();
      if (result.token !== null) ws.serializeAttachment({ token: result.token });
    }
    for (const ev of result.events) if (ev.to === 'self') this.send(ws, ev.msg);
    if (result.changed) this.broadcast(result.events, null);
  }

  async webSocketClose(ws, code, reason) {
    try {
      const valid = code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code);
      if (valid) ws.close(code, reason);
      else ws.close();
    } catch {
      // Already closed.
    }
    if (this.room !== null) this.broadcast([], ws);
  }

  async webSocketError(ws) {
    if (this.room !== null) this.broadcast([], ws);
  }

  async alarm() {
    if (this.room === null) return;
    const ctx = this.machineCtx();
    const result = tick(this.room, ctx);
    if (result.changed) {
      this.room = result.state;
      await this.save();
      this.broadcast(result.events, null);
      return;
    }
    if (isExpired(this.room, ctx.now)) {
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(4004, 'room expired');
        } catch {
          // ignore
        }
      }
      this.room = null;
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return;
    }
    // Woke early (e.g. activity moved the idle horizon): sleep again.
    await this.ctx.storage.setAlarm(nextAlarmAt(this.room));
  }
}
