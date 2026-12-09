import { createRoom, reduce, tick, viewFor } from '../src/machine.js';

export const PASS_LAYOUT = ['zhu', 'fan', 'zhong', 'fan', 'zhong', 'nei', 'zhong', 'fan'];
export const SPLIT_LAYOUT = ['zhu', 'zhong', 'zhong', 'zhong', 'nei', 'fan', 'fan', 'fan'];
export const INVALID_LAYOUT = ['zhu', 'zhu', 'zhong', 'zhong', 'nei', 'fan', 'fan', 'fan'];

/**
 * Layouts for tables of 2..7. Nothing is checked below 8, so these are
 * deliberately odd: no zhu, several zhu, everyone on one team, teams seated
 * together.
 */
export const SMALL_LAYOUTS = {
  2: ['fan', 'fan'], // no zhu
  3: ['zhu', 'zhu', 'nei'], // two zhu
  4: ['zhu', 'zhong', 'nei', 'fan'],
  5: ['zhong', 'nei', 'fan', 'fan', 'zhong'], // no zhu
  6: ['zhu', 'zhong', 'zhu', 'nei', 'fan', 'fan'], // two zhu
  7: ['zhu', 'zhong', 'zhong', 'zhong', 'nei', 'fan', 'fan'], // would be "split" at 8
};

/**
 * A fake shell around the pure machine: fake clock, deterministic RNG,
 * sequential tokens, and a record of everything each connection receives.
 */
export class Harness {
  constructor({ minuteMs } = {}) {
    this.now = 1_765_300_000_000;
    this.state = createRoom('TEST', this.now);
    this.minuteMs = minuteMs;
    this.nextToken = 0;
    this.conns = []; // { token, inbox: [] }
    this.onDeliver = null; // (conn, msg) => void
    let seed = 12345;
    this.rng = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x80000000;
    };
  }

  ctx() {
    return {
      now: this.now,
      rng: this.rng,
      newToken: () => `tok-${(this.nextToken += 1)}`,
      minuteMs: this.minuteMs,
    };
  }

  connected() {
    return new Set(this.conns.filter((c) => c.token !== null && !c.closed).map((c) => c.token));
  }

  deliver(conn, msg) {
    conn.inbox.push(msg);
    if (this.onDeliver) this.onDeliver(conn, msg);
  }

  apply(result, conn) {
    if (result.changed) {
      this.state = result.state;
      if (conn && result.token !== null) conn.token = result.token;
    }
    if (conn) for (const ev of result.events) if (ev.to === 'self') this.deliver(conn, ev.msg);
    if (result.changed) {
      const connected = this.connected();
      for (const c of this.conns) {
        if (c.token === null || c.closed) continue;
        this.deliver(c, viewFor(this.state, c.token, { now: this.now, connected }));
        for (const ev of result.events) if (ev.to === 'all') this.deliver(c, ev.msg);
      }
    }
    return result;
  }

  /** Opens a connection and says hello. Returns the connection. */
  connect(token) {
    const conn = { token: null, inbox: [], closed: false };
    this.conns.push(conn);
    this.send(conn, token === undefined ? { t: 'hello' } : { t: 'hello', token });
    return conn;
  }

  send(conn, msg) {
    const before = conn.inbox.length;
    const result = this.apply(reduce(this.state, conn.token, msg, this.ctx()), conn);
    result.received = conn.inbox.slice(before);
    result.error = result.received.find((m) => m.t === 'error') ?? null;
    return result;
  }

  tick() {
    return this.apply(tick(this.state, this.ctx()), null);
  }

  view(conn) {
    return viewFor(this.state, conn.token, { now: this.now, connected: this.connected() });
  }

  /**
   * A full table of `n` players named P1..Pn; players[0] is the host, who
   * sets the room size first when it is not the default 8.
   */
  seatAll(n = 8) {
    const players = [];
    for (let i = 1; i <= n; i += 1) {
      const c = this.connect();
      const r = this.send(c, { t: 'sit', seat: i, name: `P${i}` });
      if (r.error) throw new Error(`sit failed: ${r.error.code}`);
      players.push(c);
      if (i === 1 && n !== 8) {
        const cfg = this.send(c, { t: 'config', size: n });
        if (cfg.error) throw new Error(`config failed: ${cfg.error.code}`);
      }
    }
    return players;
  }

  seatEight() {
    return this.seatAll(8);
  }

  submitRoles(players, layout) {
    players.forEach((p, i) => {
      const r = this.send(p, { t: 'identity', role: layout[i] });
      if (r.error) throw new Error(`identity failed: ${r.error.code}`);
    });
  }

  /** Lobby -> draft. `layout` sets the table size; default is PASS_LAYOUT (8). */
  toDraft(layout = PASS_LAYOUT) {
    const players = this.seatAll(layout.length);
    this.send(players[0], { t: 'start' });
    this.submitRoles(players, layout);
    return players;
  }

  /** Lobby -> play; seat i picks cands `s{i}-c1..c5`, main c1, backup c2. */
  toPlay(layout = PASS_LAYOUT) {
    const players = this.toDraft(layout);
    players.forEach((p, i) => {
      const list = slugs(i + 1);
      this.send(p, { t: 'candidates', list });
      const r = this.send(p, { t: 'lock', main: list[0], backup: list[1] });
      if (r.error) throw new Error(`lock failed: ${r.error.code}`);
    });
    return players;
  }
}

export const slugs = (seat) => [1, 2, 3, 4, 5].map((k) => `s${seat}-cand${k}-x`);
