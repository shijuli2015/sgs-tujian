// End-to-end check against a running `wrangler dev`.
//
//   terminal 1:  npm run dev:fast        (wrangler dev with DEV_FAST_CLOCK=1)
//   terminal 2:  npm run e2e
//
// API=http://host:port overrides the target. The timeout scenario needs the
// dev-only fast clock (one draft minute = one second); without it that
// scenario is reported as a failure with a hint, unless SKIP_TIMEOUT=1.

import assert from 'node:assert/strict';

const API = (process.env.API || 'http://localhost:8787').replace(/\/+$/, '');
const WS_API = API.replace(/^http/, 'ws');
const ORIGIN = 'http://localhost:8000';
const STEP_TIMEOUT = 8000;

const SPLIT = ['zhu', 'zhong', 'zhong', 'zhong', 'nei', 'fan', 'fan', 'fan'];
const PASS = ['zhu', 'fan', 'zhong', 'fan', 'zhong', 'nei', 'zhong', 'fan'];
const cands = (seat) => [1, 2, 3, 4, 5].map((k) => `e2e-s${seat}-c${k}`);

let passed = 0;
const failures = [];
async function scenario(name, fn) {
  const started = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`ok   - ${name} (${Date.now() - started} ms)`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL - ${name}\n       ${String(err && err.stack ? err.stack : err).replace(/\n/g, '\n       ')}`);
  }
}

class Client {
  constructor(label) {
    this.label = label;
    this.inbox = [];
    this.cursor = 0;
    this.waiters = [];
    this.token = null;
    this.state = null;
  }

  open(code, token) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${WS_API}/rooms/${code}/ws`, { headers: { Origin: ORIGIN } });
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error(`${this.label}: connect timeout`)), STEP_TIMEOUT);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        ws.send(JSON.stringify(token ? { t: 'hello', token } : { t: 'hello' }));
        resolve(this);
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error(`${this.label}: socket error`));
      });
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.t === 'welcome') this.token = msg.token;
        if (msg.t === 'state') this.state = msg;
        this.inbox.push(msg);
        this.waiters = this.waiters.filter((w) => !w());
      });
    });
  }

  send(msg) {
    this.ws.send(JSON.stringify(msg));
  }

  /** Resolves with the first message at or after the cursor matching `pred`. */
  next(pred, what) {
    return new Promise((resolve, reject) => {
      const check = () => {
        for (let i = this.cursor; i < this.inbox.length; i += 1) {
          if (pred(this.inbox[i])) {
            this.cursor = i + 1;
            clearTimeout(timer);
            resolve(this.inbox[i]);
            return true;
          }
        }
        return false;
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== check);
        const tail = this.inbox.slice(-3).map((m) => JSON.stringify(m).slice(0, 160)).join('\n         ');
        reject(new Error(`${this.label}: timed out waiting for ${what}. Last messages:\n         ${tail}`));
      }, STEP_TIMEOUT);
      if (!check()) this.waiters.push(check);
    });
  }

  /** Resolves at once if the latest state already matches, else waits for one that does. */
  nextState(pred, what) {
    if (this.state !== null && pred(this.state)) return Promise.resolve(this.state);
    return this.next((m) => m.t === 'state' && pred(m), `state: ${what}`);
  }

  nextNotice(kind) {
    return this.next((m) => m.t === 'notice' && m.kind === kind, `notice ${kind}`);
  }

  nextError(code) {
    return this.next((m) => m.t === 'error' && m.code === code, `error ${code}`);
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function createRoom() {
  const res = await fetch(`${API}/rooms`, { method: 'POST', headers: { Origin: ORIGIN } });
  assert.equal(res.status, 200, `POST /rooms -> ${res.status}`);
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  const body = await res.json();
  assert.match(body.code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/);
  return body.code;
}

function wsRejected(url, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    const done = (v) => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      resolve(v);
    };
    ws.addEventListener('open', () => done(false));
    ws.addEventListener('error', () => done(true));
    setTimeout(() => done(false), STEP_TIMEOUT);
  });
}

/**
 * Creates a room and fills it with `size` players; returns { code, players, host }.
 * A new room has 8 seats: for another size the host sits first and sends `config`.
 */
async function seatedRoom(draftMinutes, size = 8) {
  const code = await createRoom();
  const players = [];
  for (let i = 1; i <= size; i += 1) {
    const c = await new Client(`P${i}`).open(code);
    await c.next((m) => m.t === 'welcome', 'welcome');
    const first = await c.nextState(() => true, 'first state');
    if (i === 1) {
      assert.equal(first.size, 8, 'a new room has 8 seats');
      assert.equal(first.seats.length, 8);
    }
    c.send({ t: 'sit', seat: i, name: `玩家${i}` });
    await c.nextState((s) => s.you.seat === i, `seated at ${i}`);
    players.push(c);
    if (i === 1 && size !== 8) {
      c.send({ t: 'config', size });
      await c.nextState((s) => s.size === size && s.seats.length === size, `size ${size} applied`);
    }
  }
  const host = players[0];
  assert.equal(host.state.you.isHost, true);
  assert.equal(host.state.size, size);
  assert.equal(host.state.seats.length, size);
  if (draftMinutes !== undefined) {
    host.send({ t: 'config', draftMinutes });
    await host.nextState((s) => s.draftMinutes === draftMinutes, 'config applied');
  }
  return { code, players, host };
}

/** No client may see another seat's unrevealed role / main / backup / slugs. */
function assertViewsClean(players, extra, truth) {
  for (const c of [...players, ...extra]) {
    const s = c.state;
    const me = s.you.seat;
    const json = JSON.stringify(s);
    const settled = s.phase === 'play' || s.phase === 'ended';
    const ended = s.phase === 'ended';
    for (const seat of s.seats) {
      if (seat.seat === me) continue;
      const t = truth[seat.seat];
      const zhuPublic = s.lastVerdict === 'pass' && s.phase !== 'identity' && s.phase !== 'lobby';
      // `revealed`: the scenario marks seats that died or killed during play
      if (!(ended || (zhuPublic && t.role === 'zhu') || (settled && t.revealed))) {
        assert.equal(seat.role, null, `${c.label} sees role of seat ${seat.seat} in ${s.phase}`);
      }
      if (!settled) assert.equal(seat.main, null, `${c.label} sees main of seat ${seat.seat}`);
      if (!(ended || seat.deployed)) {
        assert.equal(seat.backup, null, `${c.label} sees backup of seat ${seat.seat}`);
      }
      for (const slug of t.slugs) {
        const visible =
          (settled && seat.main === slug) || ((ended || seat.deployed) && seat.backup === slug);
        if (!visible) {
          assert.equal(json.includes(`"${slug}"`), false, `${c.label} received slug ${slug} of seat ${seat.seat}`);
        }
      }
    }
    for (const other of players) {
      if (other !== c) assert.equal(json.includes(other.token), false, `${c.label} received a foreign token`);
    }
  }
}

async function submitRoles(players, layout) {
  players.forEach((c, i) => c.send({ t: 'identity', role: layout[i] }));
}

// ---------------------------------------------------------------------------

await scenario('HTTP: create room, CORS preflight, origin rules, unknown room 404', async () => {
  const code = await createRoom();

  const pre = await fetch(`${API}/rooms`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://shijuli2015.github.io', 'Access-Control-Request-Method': 'POST' },
  });
  assert.ok(pre.status === 204 || pre.status === 200, `OPTIONS -> ${pre.status}`);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://shijuli2015.github.io');
  assert.match(pre.headers.get('access-control-allow-methods') || '', /POST/);

  const evil = await fetch(`${API}/rooms`, { method: 'POST', headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get('access-control-allow-origin'), null);

  const loop = await fetch(`${API}/rooms`, { method: 'POST', headers: { Origin: 'http://127.0.0.1:5500' } });
  assert.equal(loop.status, 200);

  // A plain GET (no upgrade) on an unknown but well-formed code, and a malformed code.
  const unknown = [...'ABCDEFGHJKMNPQRSTUVWXYZ23456789'].find((ch) => ch !== code[0]) + code.slice(1);
  assert.equal(await wsRejected(`${WS_API}/rooms/${unknown}/ws`, { Origin: ORIGIN }), true, 'unknown room must not upgrade');
  assert.equal(await wsRejected(`${WS_API}/rooms/abc/ws`, { Origin: ORIGIN }), true, 'malformed code must not upgrade');
  assert.equal(
    await wsRejected(`${WS_API}/rooms/${code}/ws`, { Origin: 'https://evil.example' }),
    true,
    'foreign origin must not upgrade',
  );
  const ok = await new Client('probe').open(code);
  await ok.next((m) => m.t === 'welcome', 'welcome');
  const st = await ok.nextState(() => true, 'first state');
  assert.equal(st.code, code);
  assert.equal(st.phase, 'lobby');
  assert.equal(st.size, 8);
  assert.equal(st.seats.length, 8);
  ok.close();
});

await scenario('full game: split -> pass -> 8 locks -> deaths and revive -> end, with a 9th observer', async () => {
  const { code, players, host } = await seatedRoom();
  const truth = {};
  for (let i = 1; i <= 8; i += 1) truth[i] = { role: null, slugs: [] };

  // 9th person: sees the lobby, cannot sit.
  const ninth = await new Client('ninth').open(code);
  await ninth.nextState((s) => s.seats.every((x) => x.name !== null), 'ninth sees 8 seated');
  ninth.send({ t: 'sit', seat: 5, name: '第九人' });
  await ninth.nextError('room_full');
  assert.equal(ninth.state.you.seat, null);

  // A non-host cannot start.
  players[4].send({ t: 'start' });
  await players[4].nextError('not_host');

  host.send({ t: 'start' });
  await Promise.all(players.map((c) => c.nextState((s) => s.phase === 'identity' && s.round === 1, 'identity round 1')));

  // --- split layout
  SPLIT.forEach((r, i) => (truth[i + 1].role = r));
  for (let i = 0; i < 7; i += 1) players[i].send({ t: 'identity', role: SPLIT[i] });
  await Promise.all([...players, ninth].map((c) => c.nextState((s) => s.progress.identity === 7, '7/8 submitted')));
  assertViewsClean(players, [ninth], truth);
  players[0].send({ t: 'identity', role: 'fan' });
  await players[0].nextError('already_submitted');
  players[7].send({ t: 'identity', role: SPLIT[7] });
  await Promise.all([...players, ninth].map((c) => c.nextNotice('split')));
  for (const c of [...players, ninth]) {
    const s = c.state;
    assert.equal(s.phase, 'identity', `${c.label} phase after split`);
    assert.equal(s.round, 2);
    assert.equal(s.lastVerdict, 'split');
    assert.equal(s.you.role, null);
    assert.equal(s.progress.identity, 0);
    assert.ok(s.seats.every((x) => x.role === null));
  }

  // --- valid layout
  PASS.forEach((r, i) => (truth[i + 1].role = r));
  await submitRoles(players, PASS);
  await Promise.all([...players, ninth].map((c) => c.nextNotice('pass')));
  await Promise.all([...players, ninth].map((c) => c.nextState((s) => s.phase === 'draft', 'draft')));
  for (const [i, c] of players.entries()) {
    const s = c.state;
    assert.equal(s.lastVerdict, 'pass');
    assert.equal(s.seats[0].role, 'zhu');
    assert.equal(s.you.role, PASS[i]);
    assert.equal(typeof s.deadline, 'number');
    assert.ok(s.deadline > s.now);
  }
  assertViewsClean(players, [ninth], truth);

  // --- candidates + lock for all 8
  for (const [i, c] of players.entries()) {
    const list = cands(i + 1);
    truth[i + 1].slugs = list;
    c.send({ t: 'candidates', list });
    await c.nextState((s) => s.you.candidates.length === 5, 'candidates stored');
  }
  assertViewsClean(players, [ninth], truth);
  players[1].send({ t: 'lock', main: cands(2)[0], backup: cands(1)[0] });
  await players[1].nextError('invalid_pick');
  for (let i = 0; i < 7; i += 1) {
    players[i].send({ t: 'lock', main: cands(i + 1)[0], backup: cands(i + 1)[1] });
    await players[i].nextState((s) => s.you.locked === true, 'locked');
  }
  await Promise.all([...players, ninth].map((c) => c.nextState((s) => s.progress.locked === 7, '7/8 locked')));
  assertViewsClean(players, [ninth], truth);
  players[0].send({ t: 'candidates', list: [] });
  await players[0].nextError('locked');

  // Reconnect in the middle of the draft: seat and private data come back.
  const oldToken = players[2].token;
  players[2].close();
  await host.nextState((s) => s.seats[2].connected === false, 'seat 3 shown offline');
  const back = await new Client('P3b').open(code, oldToken);
  const backState = await back.nextState((s) => s.you.seat === 3, 'seat restored');
  assert.equal(back.token, oldToken);
  assert.equal(backState.you.role, PASS[2]);
  assert.deepEqual(backState.you.candidates, cands(3));
  assert.equal(backState.you.main, cands(3)[0]);
  assert.equal(backState.you.locked, true);
  players[2] = back;
  await host.nextState((s) => s.seats[2].connected === true, 'seat 3 shown online');

  players[7].send({ t: 'lock', main: cands(8)[0], backup: cands(8)[1] });
  await Promise.all([...players, ninth].map((c) => c.nextState((s) => s.phase === 'play', 'play')));
  for (const c of [...players, ninth]) {
    const s = c.state;
    assert.equal(s.deadline, null);
    s.seats.forEach((x, j) => {
      assert.equal(x.main, cands(j + 1)[0]);
      assert.equal(x.picked, true);
    });
    assert.equal(c.inbox.some((m) => m.t === 'notice' && m.kind === 'timeout'), false);
  }
  assertViewsClean(players, [ninth], truth);

  // --- deaths. At 8 the old `deploy` is refused; `die` brings the backup on by itself.
  const all = [...players, ninth];
  for (const c of all) assert.deepEqual(c.state.quota, { zhu: 2, fan: 2 });
  players[3].send({ t: 'deploy' });
  await players[3].nextError('use_die');

  // seat 4 (fan) is killed by seat 5 (zhong): backup on, both roles public, fan quota 1
  players[3].send({ t: 'say', general: cands(4)[0], skill: '阵亡', text: '遗言' });
  players[3].send({ t: 'die', killer: 5 });
  const death = await Promise.all(all.map((c) => c.nextNotice('death')));
  for (const d of death) {
    assert.deepEqual(d, { t: 'notice', kind: 'death', seat: 4, killer: 5, out: false, deployed: true });
  }
  // the death line went out first, to everybody
  for (const c of all) assert.ok(c.inbox.some((m) => m.t === 'said' && m.seat === 4 && m.skill === '阵亡'), `${c.label} death line`);
  truth[4].revealed = true;
  truth[5].revealed = true;
  for (const c of all) {
    const s = c.state;
    assert.equal(s.seats[3].deployed, true);
    assert.equal(s.seats[3].mainDead, true);
    assert.equal(s.seats[3].out, false);
    assert.equal(s.seats[3].backup, cands(4)[1]);
    assert.equal(s.seats[3].role, 'fan');
    assert.equal(s.seats[4].role, 'zhong');
    assert.deepEqual(s.quota, { zhu: 2, fan: 1 });
  }
  assertViewsClean(players, [ninth], truth);

  // seat 2 (fan) dies with no killer: only seat 2 is revealed, fan quota 0
  players[1].send({ t: 'die', killer: null });
  await Promise.all(all.map((c) => c.nextState((s) => s.quota.fan === 0, 'fan quota used up')));
  truth[2].revealed = true;
  assertViewsClean(players, [ninth], truth);

  // seat 8 (fan) has a backup but the quota is gone: out, backup stays secret
  players[7].send({ t: 'die', killer: null });
  await Promise.all(all.map((c) => c.nextState((s) => s.seats[7].out === true, 'seat 8 out')));
  truth[8].revealed = true;
  for (const c of all) {
    assert.equal(c.state.seats[7].deployed, false);
    assert.equal(c.state.seats[7].backup, c === players[7] ? cands(8)[1] : null);
    assert.equal(c.state.seats[7].role, 'fan');
    assert.deepEqual(c.state.quota, { zhu: 2, fan: 0 });
  }
  players[7].send({ t: 'die', killer: null });
  await players[7].nextError('is_out');
  players[6].send({ t: 'die', killer: 8 }); // an out seat cannot be the killer
  await players[6].nextError('bad_request');
  assertViewsClean(players, [ninth], truth);

  // only the host can undo; undoing seat 4's death gives the quota back
  players[3].send({ t: 'revive', seat: 4 });
  await players[3].nextError('not_host');
  host.send({ t: 'revive', seat: 4 });
  await Promise.all(all.map((c) => c.nextState((s) => s.seats[3].mainDead === false, 'seat 4 revived')));
  for (const c of all) {
    assert.equal(c.state.seats[3].deployed, false);
    assert.equal(c.state.seats[3].backup, c === players[3] ? cands(4)[1] : null);
    assert.equal(c.state.seats[3].role, 'fan'); // stays revealed
    assert.deepEqual(c.state.quota, { zhu: 2, fan: 1 });
  }
  host.send({ t: 'revive', seat: 1 });
  await host.nextError('no_death');
  assertViewsClean(players, [ninth], truth);

  // --- the host turns the table: old seat 3 becomes seat 1. Nobody reconnects;
  // every socket learns its new seat from the next state.
  players[4].send({ t: 'rotate', first: 3 });
  await players[4].nextError('not_host');
  host.send({ t: 'rotate', first: 3 });
  for (const n of await Promise.all(all.map((c) => c.nextNotice('rotate')))) {
    assert.deepEqual(n, { t: 'notice', kind: 'rotate', from: 3, random: false });
  }
  for (const [i, c] of players.entries()) {
    const s = c.state;
    const seat = ((i + 1 - 3 + 8) % 8) + 1;
    assert.equal(s.you.seat, seat, `${c.label} new seat`);
    assert.equal(s.you.role, PASS[i]);
    assert.equal(s.you.main, cands(i + 1)[0]);
    assert.equal(s.seats[seat - 1].name, `玩家${i + 1}`);
    assert.equal(s.hostSeat, 7);
    assert.equal(s.you.isHost, i === 0);
    assert.equal(s.seats[1].role, 'fan'); // old seat 4, revealed earlier
    assert.equal(s.seats[5].out, true); // old seat 8
  }
  players[2].send({ t: 'say', general: cands(3)[0], skill: '测试', text: '换座后' });
  assert.equal((await ninth.next((m) => m.t === 'said' && m.text === '换座后', 'said after rotate')).seat, 1);
  // the server's own draw: some occupied seat, announced as random
  host.send({ t: 'rotate', first: null });
  const drawn = await ninth.nextNotice('rotate');
  assert.equal(drawn.random, true);
  assert.ok(drawn.from >= 1 && drawn.from <= 8);
  await Promise.all(players.map((c) => c.nextNotice('rotate')));
  // turn back so that the original numbering holds for the rest of the scenario
  const hostAt = host.state.you.seat;
  if (hostAt !== 1) {
    host.send({ t: 'rotate', first: hostAt });
    await Promise.all(all.map((c) => c.nextState((s) => s.hostSeat === 1, 'turned back')));
  }
  for (const [i, c] of players.entries()) assert.equal(c.state.you.seat, i + 1);
  assertViewsClean(players, [ninth], truth);

  // --- end
  players[5].send({ t: 'end' });
  await players[5].nextError('not_host');
  host.send({ t: 'end' });
  await Promise.all([...players, ninth].map((c) => c.nextState((s) => s.phase === 'ended', 'ended')));
  for (const c of [...players, ninth]) {
    c.state.seats.forEach((x, j) => {
      assert.equal(x.role, PASS[j]);
      assert.equal(x.main, cands(j + 1)[0]);
      assert.equal(x.backup, cands(j + 1)[1]);
    });
  }

  // --- again keeps seats and names
  host.send({ t: 'again' });
  await Promise.all(players.map((c) => c.nextState((s) => s.phase === 'identity' && s.round === 3, 'again')));
  for (const [i, c] of players.entries()) {
    assert.equal(c.state.you.seat, i + 1);
    assert.equal(c.state.seats[i].name, `玩家${i + 1}`);
    assert.equal(c.state.you.role, null);
    assert.deepEqual(c.state.you.candidates, []);
    assert.deepEqual(c.state.quota, { zhu: 2, fan: 2 });
    assert.ok(c.state.seats.every((x) => x.out === false && x.mainDead === false && x.role === null));
  }
  for (const c of [...players, ninth]) c.close();
});

await scenario('draft deadline: a player who never locks is filled by the server', async () => {
  if (process.env.SKIP_TIMEOUT === '1') throw new Error('skipped by SKIP_TIMEOUT=1 (counted as not run)');
  const { players, host } = await seatedRoom(1);
  host.send({ t: 'start' });
  await Promise.all(players.map((c) => c.nextState((s) => s.phase === 'identity', 'identity')));
  await submitRoles(players, PASS);
  await Promise.all(players.map((c) => c.nextState((s) => s.phase === 'draft', 'draft')));
  const window = host.state.deadline - host.state.now;
  assert.ok(
    window <= 5000,
    `deadline is ${window} ms away: start the server with "npm run dev:fast" (DEV_FAST_CLOCK=1)`,
  );
  const t0 = Date.now();

  // Seats 1..6 lock. Seat 7 has 3 candidates and never locks. Seat 8 has one candidate.
  for (let i = 0; i < 6; i += 1) {
    players[i].send({ t: 'candidates', list: cands(i + 1) });
    players[i].send({ t: 'lock', main: cands(i + 1)[2], backup: cands(i + 1)[3] });
  }
  players[6].send({ t: 'candidates', list: cands(7).slice(0, 3) });
  players[7].send({ t: 'candidates', list: cands(8).slice(0, 1) });

  await Promise.all(players.map((c) => c.nextNotice('timeout')));
  await Promise.all(players.map((c) => c.nextState((s) => s.phase === 'play', 'play after timeout')));
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 300, `deadline fired suspiciously early (${elapsed} ms)`);

  const s7 = players[6].state;
  assert.ok(cands(7).slice(0, 3).includes(s7.you.main), 'seat 7 main filled from its candidates');
  assert.ok(cands(7).slice(0, 3).includes(s7.you.backup), 'seat 7 backup filled from its candidates');
  assert.notEqual(s7.you.main, s7.you.backup);
  const s8 = players[7].state;
  assert.equal(s8.you.main, cands(8)[0]);
  assert.equal(s8.you.backup, null);
  const seen = host.state;
  assert.equal(seen.seats[0].main, cands(1)[2]);
  assert.equal(seen.seats[6].main, s7.you.main);
  assert.equal(seen.seats[6].backup, null); // still secret
  assert.equal(seen.seats[7].main, cands(8)[0]);
  assert.equal(seen.seats[7].picked, true);
  assert.equal(seen.deadline, null);
  assert.equal(seen.progress.locked, 8);

  // reset returns to the lobby with seats and names intact
  host.send({ t: 'reset' });
  await Promise.all(players.map((c) => c.nextState((s) => s.phase === 'lobby', 'lobby after reset')));
  assert.ok(players[3].state.seats.every((x, j) => x.name === `玩家${j + 1}` && x.main === null));
  for (const c of players) c.close();
});

await scenario('size 4: config, 4 sit, unchecked identities pass, 4 locks, deploy, end, again', async () => {
  // Below 8 nothing is checked: this layout has two zhu and no zhong.
  const ROLES4 = ['zhu', 'fan', 'zhu', 'nei'];
  const code = await createRoom();
  const truth = {};
  for (let i = 1; i <= 4; i += 1) truth[i] = { role: null, slugs: [] };

  const host = await new Client('P1').open(code);
  await host.next((m) => m.t === 'welcome', 'welcome');
  host.send({ t: 'sit', seat: 1, name: '玩家1' });
  await host.nextState((s) => s.you.seat === 1, 'host seated');
  const p6 = await new Client('P6').open(code);
  await p6.next((m) => m.t === 'welcome', 'welcome');
  p6.send({ t: 'sit', seat: 6, name: '六号' });
  await p6.nextState((s) => s.you.seat === 6, 'seat 6 taken');

  // config: bad values, non-host, shrink refused while seat 6 is occupied
  host.send({ t: 'config', size: 9 });
  await host.nextError('bad_request');
  host.send({ t: 'config' });
  await host.nextError('bad_request');
  p6.send({ t: 'config', size: 4 });
  await p6.nextError('not_host');
  host.send({ t: 'config', size: 4 });
  const refused = await host.nextError('bad_request');
  assert.match(refused.msg, /6/);
  assert.equal(host.state.size, 8);
  p6.send({ t: 'leave' });
  await host.nextState((s) => s.seats[5].name === null, 'seat 6 empty');
  host.send({ t: 'config', size: 4, draftMinutes: 2 });
  await Promise.all(
    [host, p6].map((c) => c.nextState((s) => s.size === 4 && s.seats.length === 4 && s.draftMinutes === 2, 'size 4')),
  );

  // seats 5..8 no longer exist
  p6.send({ t: 'sit', seat: 6, name: '六号' });
  await p6.nextError('bad_request');
  host.send({ t: 'start' });
  await host.nextError('bad_request'); // 1 of 4 seated

  const players = [host];
  p6.label = 'P2';
  p6.send({ t: 'sit', seat: 2, name: '玩家2' });
  await p6.nextState((s) => s.you.seat === 2, 'seated at 2');
  players.push(p6);
  for (let i = 3; i <= 4; i += 1) {
    const c = await new Client(`P${i}`).open(code);
    await c.next((m) => m.t === 'welcome', 'welcome');
    c.send({ t: 'sit', seat: i, name: `玩家${i}` });
    await c.nextState((s) => s.you.seat === i, `seated at ${i}`);
    players.push(c);
  }
  const fifth = await new Client('fifth').open(code);
  await fifth.nextState((s) => s.seats.every((x) => x.name !== null), 'fifth sees 4 seated');
  assert.equal(fifth.state.seats.length, 4);
  fifth.send({ t: 'sit', seat: 2, name: '第五人' });
  await fifth.nextError('room_full');
  const everyone = [...players, fifth];

  host.send({ t: 'start' });
  await Promise.all(everyone.map((c) => c.nextState((s) => s.phase === 'identity' && s.round === 1, 'identity')));
  host.send({ t: 'config', size: 5 });
  await host.nextError('wrong_phase');

  ROLES4.forEach((r, i) => (truth[i + 1].role = r));
  for (let i = 0; i < 3; i += 1) players[i].send({ t: 'identity', role: ROLES4[i] });
  await Promise.all(everyone.map((c) => c.nextState((s) => s.progress.identity === 3, '3/4 submitted')));
  assert.equal(host.state.phase, 'identity');
  assertViewsClean(players, [fifth], truth);
  players[3].send({ t: 'identity', role: ROLES4[3] });
  await Promise.all(everyone.map((c) => c.nextNotice('pass')));
  await Promise.all(everyone.map((c) => c.nextState((s) => s.phase === 'draft', 'draft')));
  for (const c of everyone) {
    assert.equal(c.state.round, 1);
    assert.equal(c.state.lastVerdict, 'pass');
    assert.equal(c.inbox.some((m) => m.t === 'notice' && m.kind !== 'pass'), false, 'only a pass notice');
    // both submitted zhu are public, nothing else
    const shown = c.state.seats.filter((x) => x.role !== null && x.seat !== c.state.you.seat);
    assert.deepEqual(
      shown.map((x) => [x.seat, x.role]),
      [[1, 'zhu'], [3, 'zhu']].filter(([seat]) => seat !== c.state.you.seat),
      `${c.label} public roles`,
    );
  }
  assertViewsClean(players, [fifth], truth);

  for (const [i, c] of players.entries()) {
    truth[i + 1].slugs = cands(i + 1);
    c.send({ t: 'candidates', list: cands(i + 1) });
    c.send({ t: 'lock', main: cands(i + 1)[0], backup: cands(i + 1)[1] });
    if (i === 2) {
      await Promise.all(everyone.map((x) => x.nextState((s) => s.progress.locked === 3, '3/4 locked')));
      assert.equal(host.state.phase, 'draft');
      assertViewsClean(players, [fifth], truth);
    }
  }
  await Promise.all(everyone.map((c) => c.nextState((s) => s.phase === 'play', 'play')));
  for (const c of everyone) {
    assert.equal(c.state.seats.length, 4);
    assert.equal(c.state.progress.locked, 4);
    c.state.seats.forEach((x, j) => assert.equal(x.main, cands(j + 1)[0]));
    assert.equal(c.inbox.some((m) => m.t === 'notice' && m.kind === 'timeout'), false);
  }
  assertViewsClean(players, [fifth], truth);

  players[3].send({ t: 'deploy' });
  await Promise.all(everyone.map((c) => c.nextState((s) => s.seats[3].deployed === true, 'seat 4 deployed')));
  assertViewsClean(players, [fifth], truth);
  players[3].send({ t: 'say', general: cands(4)[1], skill: '测试', text: '台词' });
  const said = await players[0].next((m) => m.t === 'said', 'said');
  assert.deepEqual(said, { t: 'said', seat: 4, general: cands(4)[1], skill: '测试', text: '台词' });

  // below 8 there is no quota: seat 2 dies by seat 1's hand, the backup comes on
  for (const c of everyone) assert.equal(c.state.quota, null);
  players[1].send({ t: 'die', killer: 1 });
  await Promise.all(everyone.map((c) => c.nextState((s) => s.seats[1].mainDead === true, 'seat 2 backup on')));
  truth[1].revealed = true;
  truth[2].revealed = true;
  for (const c of everyone) {
    assert.equal(c.state.seats[1].role, ROLES4[1]);
    assert.equal(c.state.seats[1].backup, cands(2)[1]);
    assert.equal(c.state.quota, null);
  }
  assertViewsClean(players, [fifth], truth);

  host.send({ t: 'end' });
  await Promise.all(everyone.map((c) => c.nextState((s) => s.phase === 'ended', 'ended')));
  for (const c of everyone) {
    c.state.seats.forEach((x, j) => {
      assert.equal(x.role, ROLES4[j]);
      assert.equal(x.backup, cands(j + 1)[1]);
    });
  }
  host.send({ t: 'again' });
  await Promise.all(players.map((c) => c.nextState((s) => s.phase === 'identity' && s.round === 2, 'again')));
  assert.equal(players[3].state.size, 4);
  assert.equal(players[3].state.you.seat, 4);
  host.send({ t: 'reset' });
  await Promise.all(players.map((c) => c.nextState((s) => s.phase === 'lobby', 'lobby')));
  assert.equal(players[3].state.size, 4);
  for (const c of everyone) c.close();
});

await scenario('size 6: a layout that would be "split" at 8 passes unchecked; no zhu at all also passes', async () => {
  const { players, host } = await seatedRoom(1, 6);
  // Teams seated in two blocks: nothing below 8 is checked.
  const BLOCKS = ['zhu', 'zhong', 'zhong', 'nei', 'fan', 'fan'];
  const NO_ZHU = ['fan', 'fan', 'nei', 'zhong', 'zhong', 'fan'];
  const truth = {};
  for (let i = 1; i <= 6; i += 1) truth[i] = { role: null, slugs: [] };

  host.send({ t: 'start' });
  await Promise.all(players.map((c) => c.nextState((s) => s.phase === 'identity', 'identity')));
  BLOCKS.forEach((r, i) => (truth[i + 1].role = r));
  await submitRoles(players, BLOCKS);
  await Promise.all(players.map((c) => c.nextNotice('pass')));
  await Promise.all(players.map((c) => c.nextState((s) => s.phase === 'draft', 'draft')));
  for (const c of players) {
    assert.equal(c.state.round, 1);
    assert.equal(c.state.seats.length, 6);
    assert.equal(c.state.seats[0].role, 'zhu');
    assert.equal(c.inbox.some((m) => m.t === 'notice' && m.kind !== 'pass'), false);
  }
  assertViewsClean(players, [], truth);

  // back to the lobby and round 2 with no zhu: passes, and no role is public
  host.send({ t: 'reset' });
  await Promise.all(players.map((c) => c.nextState((s) => s.phase === 'lobby', 'lobby')));
  host.send({ t: 'start' });
  await Promise.all(players.map((c) => c.nextState((s) => s.phase === 'identity' && s.round === 2, 'identity 2')));
  NO_ZHU.forEach((r, i) => (truth[i + 1].role = r));
  await submitRoles(players, NO_ZHU);
  await Promise.all(players.map((c) => c.nextState((s) => s.phase === 'draft' && s.round === 2, 'draft 2')));
  for (const c of players) {
    assert.equal(c.state.lastVerdict, 'pass');
    assert.ok(c.state.seats.every((x) => x.role === null || x.seat === c.state.you.seat), `${c.label} sees a role`);
  }
  assertViewsClean(players, [], truth);

  // nobody locks: the (fast) timer ends the draft for all 6
  const window = host.state.deadline - host.state.now;
  assert.ok(window <= 5000, `deadline is ${window} ms away: start the server with "npm run dev:fast"`);
  players[0].send({ t: 'candidates', list: cands(1) });
  truth[1].slugs = cands(1);
  await Promise.all(players.map((c) => c.nextNotice('timeout')));
  await Promise.all(players.map((c) => c.nextState((s) => s.phase === 'play', 'play')));
  assert.ok(cands(1).includes(players[3].state.seats[0].main));
  assert.equal(players[3].state.seats[5].main, null);
  assert.equal(players[3].state.progress.locked, 6);
  assertViewsClean(players, [], truth);
  for (const c of players) c.close();
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length === 0 ? 0 : 1);
