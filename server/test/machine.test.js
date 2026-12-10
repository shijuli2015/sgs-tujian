import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, PASS_LAYOUT, SPLIT_LAYOUT, INVALID_LAYOUT, SMALL_LAYOUTS, slugs } from './helpers.js';
import { nextAlarmAt, isExpired, IDLE_MS, createRoom, viewFor } from '../src/machine.js';

const errCode = (r) => (r.error ? r.error.code : null);
const lastOf = (conn, t) => conn.inbox.filter((m) => m.t === t).at(-1);

// ---------------------------------------------------------------- hello

test('hello: issues a token, replies welcome then state', () => {
  const h = new Harness();
  const c = h.connect();
  assert.equal(c.inbox[0].t, 'welcome');
  assert.equal(typeof c.inbox[0].token, 'string');
  assert.equal(c.inbox[1].t, 'state');
  assert.equal(c.inbox[1].phase, 'lobby');
  assert.equal(c.inbox[1].you.seat, null);
  assert.equal(c.inbox[1].hostSeat, null);
  assert.equal(c.inbox[1].seats.length, 8);
  assert.equal(c.inbox[1].size, 8);
  assert.equal(c.inbox[1].round, 0);
  assert.equal(c.inbox[1].draftMinutes, 10);
});

test('hello: known token is kept, unknown token is replaced', () => {
  const h = new Harness();
  const a = h.connect();
  const again = h.connect(a.token);
  assert.equal(again.token, a.token);
  const stranger = h.connect('made-up-token');
  assert.notEqual(stranger.token, 'made-up-token');
  assert.equal(stranger.inbox[0].token, stranger.token);
});

test('hello: malformed token and messages before hello are rejected', () => {
  const h = new Harness();
  const conn = { token: null, inbox: [], closed: false };
  h.conns.push(conn);
  assert.equal(errCode(h.send(conn, { t: 'sit', seat: 1, name: 'x' })), 'bad_request');
  assert.equal(errCode(h.send(conn, { t: 'hello', token: 42 })), 'bad_request');
  assert.equal(conn.token, null);
});

test('malformed frames are bad_request', () => {
  const h = new Harness();
  const c = h.connect();
  for (const bad of [null, 5, 'x', [], {}, { t: 7 }, { t: 'nope' }, { t: '__proto__' }]) {
    assert.equal(errCode(h.send(c, bad)), 'bad_request', JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------- lobby

test('sit: first sitter becomes host; seat and name are public', () => {
  const h = new Harness();
  const a = h.connect();
  const b = h.connect();
  h.send(a, { t: 'sit', seat: 3, name: '阿明' });
  h.send(b, { t: 'sit', seat: 1, name: 'B' });
  const v = h.view(b);
  assert.equal(v.hostSeat, 3);
  assert.equal(v.you.isHost, false);
  assert.equal(v.you.seat, 1);
  assert.equal(v.seats[2].name, '阿明');
  assert.equal(v.seats[2].connected, true);
  assert.equal(h.view(a).you.isHost, true);
});

test('sit: validation', () => {
  const h = new Harness();
  const a = h.connect();
  const bad = [
    { t: 'sit', seat: 0, name: 'a' },
    { t: 'sit', seat: 9, name: 'a' },
    { t: 'sit', seat: 1.5, name: 'a' },
    { t: 'sit', seat: '1', name: 'a' },
    { t: 'sit', seat: 1 },
    { t: 'sit', seat: 1, name: '' },
    { t: 'sit', seat: 1, name: '   ' },
    { t: 'sit', seat: 1, name: 'x'.repeat(13) },
    { t: 'sit', seat: 1, name: 'a\nb' },
    { t: 'sit', seat: 1, name: 5 },
  ];
  for (const m of bad) assert.equal(errCode(h.send(a, m)), 'bad_request', JSON.stringify(m));
  assert.equal(errCode(h.send(a, { t: 'sit', seat: 1, name: '十二个汉字的名字也可以用' })), null);
  assert.equal(h.view(a).seats[0].name.length, 12);
});

test('sit: seat_taken, change seat, rename', () => {
  const h = new Harness();
  const a = h.connect();
  const b = h.connect();
  h.send(a, { t: 'sit', seat: 1, name: 'A' });
  assert.equal(errCode(h.send(b, { t: 'sit', seat: 1, name: 'B' })), 'seat_taken');
  h.send(b, { t: 'sit', seat: 2, name: 'B' });
  // change seat
  assert.equal(errCode(h.send(a, { t: 'sit', seat: 5, name: 'A2' })), null);
  let v = h.view(a);
  assert.equal(v.seats[0].name, null);
  assert.equal(v.seats[4].name, 'A2');
  assert.equal(v.hostSeat, 5); // host follows the person
  // rename in place
  h.send(a, { t: 'sit', seat: 5, name: 'A3' });
  v = h.view(a);
  assert.equal(v.seats[4].name, 'A3');
  assert.equal(v.seats.filter((s) => s.name !== null).length, 2);
});

test('sit: ninth person gets room_full and sees only the lobby', () => {
  const h = new Harness();
  h.seatEight();
  const ninth = h.connect();
  assert.equal(errCode(h.send(ninth, { t: 'sit', seat: 4, name: 'late' })), 'room_full');
  const v = h.view(ninth);
  assert.equal(v.you.seat, null);
  assert.equal(v.you.isHost, false);
  assert.equal(v.seats.filter((s) => s.name !== null).length, 8);
});

test('leave: frees the seat; host passes to the lowest seat', () => {
  const h = new Harness();
  const a = h.connect();
  const b = h.connect();
  const c = h.connect();
  h.send(a, { t: 'sit', seat: 6, name: 'A' });
  h.send(b, { t: 'sit', seat: 4, name: 'B' });
  h.send(c, { t: 'sit', seat: 2, name: 'C' });
  assert.equal(h.view(a).hostSeat, 6);
  assert.equal(errCode(h.send(a, { t: 'leave' })), null);
  assert.equal(h.view(a).hostSeat, 2);
  assert.equal(h.view(c).you.isHost, true);
  assert.equal(h.view(a).you.seat, null);
  assert.equal(errCode(h.send(a, { t: 'leave' })), 'not_seated');
  h.send(c, { t: 'leave' });
  h.send(b, { t: 'leave' });
  assert.equal(h.view(a).hostSeat, null);
  // next sitter becomes host
  h.send(a, { t: 'sit', seat: 8, name: 'A' });
  assert.equal(h.view(a).you.isHost, true);
});

test('config: host only, 1..30 integers', () => {
  const h = new Harness();
  const a = h.connect();
  const b = h.connect();
  h.send(a, { t: 'sit', seat: 1, name: 'A' });
  h.send(b, { t: 'sit', seat: 2, name: 'B' });
  assert.equal(errCode(h.send(b, { t: 'config', draftMinutes: 5 })), 'not_host');
  for (const v of [0, 31, 2.5, '5', null, undefined]) {
    assert.equal(errCode(h.send(a, { t: 'config', draftMinutes: v })), 'bad_request', String(v));
  }
  assert.equal(errCode(h.send(a, { t: 'config' })), 'bad_request');
  assert.equal(errCode(h.send(a, { t: 'config', draftMinutes: 30 })), null);
  assert.equal(h.view(b).draftMinutes, 30);
  assert.equal(h.view(b).size, 8); // untouched when absent
  const unseated = h.connect();
  assert.equal(errCode(h.send(unseated, { t: 'config', draftMinutes: 5 })), 'not_host');
});

test('kick: host only; clears the seat; kicked player can sit again', () => {
  const h = new Harness();
  const a = h.connect();
  const b = h.connect();
  h.send(a, { t: 'sit', seat: 1, name: 'A' });
  h.send(b, { t: 'sit', seat: 2, name: 'B' });
  assert.equal(errCode(h.send(b, { t: 'kick', seat: 1 })), 'not_host');
  assert.equal(errCode(h.send(a, { t: 'kick', seat: 0 })), 'bad_request');
  assert.equal(errCode(h.send(a, { t: 'kick', seat: 2 })), null);
  assert.equal(h.view(b).you.seat, null);
  assert.equal(h.view(a).seats[1].name, null);
  assert.equal(errCode(h.send(a, { t: 'kick', seat: 7 })), null); // empty seat: no-op
  assert.equal(errCode(h.send(b, { t: 'sit', seat: 3, name: 'B' })), null);
  // host kicking themselves hands the room over
  h.send(a, { t: 'kick', seat: 1 });
  assert.equal(h.view(b).you.isHost, true);
});

test('start: host only and needs 8 seated; lobby -> identity, round 1', () => {
  const h = new Harness();
  const a = h.connect();
  const b = h.connect();
  h.send(a, { t: 'sit', seat: 1, name: 'A' });
  h.send(b, { t: 'sit', seat: 2, name: 'B' });
  assert.equal(errCode(h.send(b, { t: 'start' })), 'not_host');
  assert.equal(errCode(h.send(a, { t: 'start' })), 'bad_request');
  assert.equal(h.view(a).phase, 'lobby');

  const h2 = new Harness();
  const players = h2.seatEight();
  assert.equal(errCode(h2.send(players[3], { t: 'start' })), 'not_host');
  assert.equal(errCode(h2.send(players[0], { t: 'start' })), null);
  const v = h2.view(players[3]);
  assert.equal(v.phase, 'identity');
  assert.equal(v.round, 1);
  assert.equal(v.lastVerdict, null);
  assert.deepEqual(v.progress, { identity: 0, locked: 0 });
});

// ---------------------------------------------------------------- wrong phase

test('wrong_phase matrix', () => {
  const allowed = {
    sit: ['lobby'],
    leave: ['lobby'],
    config: ['lobby'],
    configSize: ['lobby'],
    kick: ['lobby'],
    start: ['lobby'],
    identity: ['identity'],
    candidates: ['draft'],
    lock: ['draft'],
    deploy: ['play'],
    die: ['play'],
    revive: ['play'],
    end: ['play'],
    again: ['ended'],
  };
  const sample = {
    sit: { t: 'sit', seat: 1, name: 'P1' },
    leave: { t: 'leave' },
    config: { t: 'config', draftMinutes: 5 },
    configSize: { t: 'config', size: 8 },
    kick: { t: 'kick', seat: 2 },
    start: { t: 'start' },
    identity: { t: 'identity', role: 'zhu' },
    candidates: { t: 'candidates', list: ['a'] },
    lock: { t: 'lock', main: 'a', backup: 'b' },
    deploy: { t: 'deploy' },
    die: { t: 'die', killer: null },
    revive: { t: 'revive', seat: 2 },
    end: { t: 'end' },
    again: { t: 'again' },
  };
  const build = {
    lobby: () => {
      const h = new Harness();
      return [h, h.seatEight()];
    },
    identity: () => {
      const h = new Harness();
      const p = h.seatEight();
      h.send(p[0], { t: 'start' });
      return [h, p];
    },
    draft: () => {
      const h = new Harness();
      return [h, h.toDraft()];
    },
    play: () => {
      const h = new Harness();
      return [h, h.toPlay()];
    },
    ended: () => {
      const h = new Harness();
      const p = h.toPlay();
      h.send(p[0], { t: 'end' });
      return [h, p];
    },
  };
  for (const phase of Object.keys(build)) {
    for (const [type, phases] of Object.entries(allowed)) {
      const [h, players] = build[phase]();
      assert.equal(h.state.phase, phase);
      const r = h.send(players[0], sample[type]); // players[0] is host
      if (phases.includes(phase)) {
        assert.notEqual(errCode(r), 'wrong_phase', `${type} in ${phase}`);
      } else {
        assert.equal(errCode(r), 'wrong_phase', `${type} in ${phase}`);
        assert.equal(r.changed, false);
      }
    }
  }
});

test('host-only actions are refused for others in their proper phase', () => {
  let h = new Harness();
  let p = h.toPlay();
  assert.equal(errCode(h.send(p[1], { t: 'end' })), 'not_host');
  assert.equal(errCode(h.send(p[1], { t: 'reset' })), 'not_host');
  h.send(p[0], { t: 'end' });
  assert.equal(errCode(h.send(p[1], { t: 'again' })), 'not_host');
  const outsider = h.connect();
  assert.equal(errCode(h.send(outsider, { t: 'reset' })), 'not_host');
  assert.equal(errCode(h.send(outsider, { t: 'again' })), 'not_host');
  assert.equal(h.state.phase, 'ended');
});

test('unseated connections cannot act in a running game', () => {
  const h = new Harness();
  const p = h.seatEight();
  const ninth = h.connect();
  h.send(p[0], { t: 'start' });
  assert.equal(errCode(h.send(ninth, { t: 'identity', role: 'zhu' })), 'not_seated');
  assert.equal(errCode(h.send(ninth, { t: 'sit', seat: 1, name: 'x' })), 'room_full');
  h.submitRoles(p, PASS_LAYOUT);
  assert.equal(errCode(h.send(ninth, { t: 'candidates', list: ['a'] })), 'not_seated');
  assert.equal(errCode(h.send(ninth, { t: 'lock', main: 'a', backup: 'b' })), 'not_seated');
  assert.equal(h.view(ninth).progress.identity, 8);
});

// ---------------------------------------------------------------- identity

test('identity: validation, once per round, progress only', () => {
  const h = new Harness();
  const p = h.seatEight();
  h.send(p[0], { t: 'start' });
  for (const role of ['king', '', null, 3, 'ZHU', undefined]) {
    assert.equal(errCode(h.send(p[0], { t: 'identity', role })), 'bad_request', String(role));
  }
  assert.equal(errCode(h.send(p[0], { t: 'identity', role: 'zhu' })), null);
  assert.equal(errCode(h.send(p[0], { t: 'identity', role: 'fan' })), 'already_submitted');
  assert.equal(h.view(p[0]).you.role, 'zhu');
  const other = h.view(p[1]);
  assert.equal(other.progress.identity, 1);
  assert.equal(other.seats[0].role, null);
  assert.equal(other.phase, 'identity');
});

test('verdict invalid: notice, roles cleared, round + 1, stays in identity', () => {
  const h = new Harness();
  const p = h.seatEight();
  h.send(p[0], { t: 'start' });
  h.submitRoles(p, INVALID_LAYOUT);
  for (const c of p) {
    assert.equal(lastOf(c, 'notice').kind, 'invalid');
    const v = h.view(c);
    assert.equal(v.phase, 'identity');
    assert.equal(v.round, 2);
    assert.equal(v.lastVerdict, 'invalid');
    assert.equal(v.you.role, null);
    assert.equal(v.deadline, null);
    assert.deepEqual(v.progress, { identity: 0, locked: 0 });
    assert.ok(v.seats.every((s) => s.role === null));
  }
  assert.ok(h.state.seats.every((s) => s.role === null));
  // and everyone may submit again
  assert.equal(errCode(h.send(p[0], { t: 'identity', role: 'zhu' })), null);
});

test('verdict split: notice, roles cleared, round + 1, stays in identity', () => {
  const h = new Harness();
  const p = h.seatEight();
  h.send(p[0], { t: 'start' });
  h.submitRoles(p, SPLIT_LAYOUT);
  for (const c of p) {
    assert.equal(lastOf(c, 'notice').kind, 'split');
    const v = h.view(c);
    assert.equal(v.phase, 'identity');
    assert.equal(v.round, 2);
    assert.equal(v.lastVerdict, 'split');
    assert.equal(v.you.role, null);
  }
  assert.ok(h.state.seats.every((s) => s.role === null));
});

test('verdict runs only when the 8th identity arrives', () => {
  const h = new Harness();
  const p = h.seatEight();
  h.send(p[0], { t: 'start' });
  for (let i = 0; i < 7; i += 1) {
    h.send(p[i], { t: 'identity', role: PASS_LAYOUT[i] });
    assert.equal(h.state.phase, 'identity');
    assert.equal(h.state.lastVerdict, null);
    assert.equal(h.view(p[7]).progress.identity, i + 1);
  }
  assert.ok(p.every((c) => !c.inbox.some((m) => m.t === 'notice')));
  h.send(p[7], { t: 'identity', role: PASS_LAYOUT[7] });
  assert.equal(h.state.phase, 'draft');
});

test('verdict pass: notice, zhu seat public, draft with deadline', () => {
  const h = new Harness();
  const p = h.seatEight();
  h.send(p[0], { t: 'config', draftMinutes: 7 });
  h.send(p[0], { t: 'start' });
  h.now += 5000;
  h.submitRoles(p, PASS_LAYOUT);
  for (const [i, c] of p.entries()) {
    assert.equal(lastOf(c, 'notice').kind, 'pass');
    const v = h.view(c);
    assert.equal(v.phase, 'draft');
    assert.equal(v.round, 1);
    assert.equal(v.lastVerdict, 'pass');
    assert.equal(v.deadline, h.now + 7 * 60 * 1000);
    assert.equal(v.now, h.now);
    assert.equal(v.seats[0].role, 'zhu');
    assert.equal(v.you.role, PASS_LAYOUT[i]);
    v.seats.forEach((s, j) => {
      if (j !== 0 && j !== i) assert.equal(s.role, null);
      assert.equal(s.picked, false);
    });
  }
  assert.equal(nextAlarmAt(h.state), h.now + 7 * 60 * 1000);
});

test('minuteMs override scales the deadline (dev fast clock)', () => {
  const h = new Harness({ minuteMs: 1000 });
  const p = h.seatEight();
  h.send(p[0], { t: 'config', draftMinutes: 2 });
  h.send(p[0], { t: 'start' });
  h.submitRoles(p, PASS_LAYOUT);
  assert.equal(h.state.deadline, h.now + 2000);
});

// ---------------------------------------------------------------- draft

test('candidates: validation and overwrite', () => {
  const h = new Harness();
  const p = h.toDraft();
  const bad = [
    'a',
    null,
    ['a', 'a'],
    ['a', 'b', 'c', 'd', 'e', 'f'],
    ['x'.repeat(81)],
    [''],
    [1],
    [null],
    { 0: 'a', length: 1 },
  ];
  for (const list of bad) {
    assert.equal(errCode(h.send(p[2], { t: 'candidates', list })), 'bad_request', JSON.stringify(list));
  }
  assert.equal(errCode(h.send(p[2], { t: 'candidates', list: ['a', 'b', 'c', 'd', 'e'] })), null);
  assert.equal(errCode(h.send(p[2], { t: 'candidates', list: ['x'.repeat(80)] })), null);
  assert.deepEqual(h.view(p[2]).you.candidates, ['x'.repeat(80)]);
  assert.equal(errCode(h.send(p[2], { t: 'candidates', list: [] })), null);
  assert.deepEqual(h.view(p[2]).you.candidates, []);
  assert.deepEqual(h.view(p[3]).you.candidates, []);
});

test('lock: invalid_pick, then locked forever', () => {
  const h = new Harness();
  const p = h.toDraft();
  h.send(p[2], { t: 'candidates', list: ['a', 'b', 'c'] });
  assert.equal(errCode(h.send(p[2], { t: 'lock', main: 'a' })), 'bad_request');
  assert.equal(errCode(h.send(p[2], { t: 'lock', main: 1, backup: 'a' })), 'bad_request');
  assert.equal(errCode(h.send(p[2], { t: 'lock', main: 'a', backup: 'a' })), 'invalid_pick');
  assert.equal(errCode(h.send(p[2], { t: 'lock', main: 'a', backup: 'z' })), 'invalid_pick');
  assert.equal(errCode(h.send(p[2], { t: 'lock', main: 'z', backup: 'a' })), 'invalid_pick');
  assert.equal(h.view(p[2]).you.locked, false);
  assert.equal(errCode(h.send(p[2], { t: 'lock', main: 'c', backup: 'a' })), null);
  const v = h.view(p[2]);
  assert.equal(v.you.locked, true);
  assert.equal(v.you.main, 'c');
  assert.equal(v.you.backup, 'a');
  assert.equal(v.seats[2].main, 'c');
  assert.equal(v.progress.locked, 1);
  assert.equal(errCode(h.send(p[2], { t: 'lock', main: 'a', backup: 'b' })), 'locked');
  assert.equal(errCode(h.send(p[2], { t: 'candidates', list: ['q'] })), 'locked');
  assert.deepEqual(h.view(p[2]).you.candidates, ['a', 'b', 'c']);
  // others see only the count
  const o = h.view(p[5]);
  assert.equal(o.progress.locked, 1);
  assert.equal(o.seats[2].main, null);
  assert.equal(o.seats[2].backup, null);
  assert.equal(o.phase, 'draft');
});

test('draft ends early when all 8 lock: no timeout notice, mains public', () => {
  const h = new Harness();
  const p = h.toDraft();
  p.forEach((c, i) => {
    const list = slugs(i + 1);
    h.send(c, { t: 'candidates', list });
    assert.equal(h.state.phase, 'draft');
    h.send(c, { t: 'lock', main: list[0], backup: list[1] });
  });
  assert.equal(h.state.phase, 'play');
  assert.ok(p.every((c) => !c.inbox.some((m) => m.t === 'notice' && m.kind === 'timeout')));
  const v = h.view(p[4]);
  assert.equal(v.deadline, null);
  assert.equal(v.progress.locked, 8);
  v.seats.forEach((s, j) => {
    assert.equal(s.main, slugs(j + 1)[0]);
    assert.equal(s.picked, true);
    assert.equal(s.deployed, false);
    assert.equal(s.backup, j === 4 ? slugs(5)[1] : null);
  });
  // the tick after an early finish does nothing
  h.now += 3_600_000;
  assert.equal(h.tick().changed, false);
});

test('deadline: tick before it does nothing, after it fills and notifies', () => {
  const h = new Harness();
  const p = h.toDraft();
  const deadline = h.state.deadline;
  // seat 1 locks; seat 2 has 5 candidates; seat 3 has 1; seat 4 has 2; others none
  h.send(p[0], { t: 'candidates', list: slugs(1) });
  h.send(p[0], { t: 'lock', main: slugs(1)[3], backup: slugs(1)[4] });
  h.send(p[1], { t: 'candidates', list: slugs(2) });
  h.send(p[2], { t: 'candidates', list: slugs(3).slice(0, 1) });
  h.send(p[3], { t: 'candidates', list: slugs(4).slice(0, 2) });

  h.now = deadline - 1;
  assert.equal(h.tick().changed, false);
  assert.equal(h.state.phase, 'draft');

  h.now = deadline;
  const r = h.tick();
  assert.equal(r.changed, true);
  assert.equal(h.state.phase, 'play');
  assert.equal(h.state.deadline, null);
  for (const c of p) assert.equal(lastOf(c, 'notice').kind, 'timeout');

  const s = h.state.seats;
  assert.equal(s[0].main, slugs(1)[3]); // locked choice untouched
  assert.equal(s[0].backup, slugs(1)[4]);
  assert.ok(slugs(2).includes(s[1].main));
  assert.ok(slugs(2).includes(s[1].backup));
  assert.notEqual(s[1].main, s[1].backup);
  assert.equal(s[2].main, slugs(3)[0]);
  assert.equal(s[2].backup, null);
  assert.deepEqual([s[3].main, s[3].backup].sort(), slugs(4).slice(0, 2).sort());
  for (let i = 4; i < 8; i += 1) {
    assert.equal(s[i].main, null);
    assert.equal(s[i].backup, null);
  }
  const v = h.view(p[7]);
  assert.equal(v.phase, 'play');
  assert.equal(v.seats[4].picked, true); // "未选" rather than "未公开"
  assert.equal(v.seats[4].main, null);
  assert.equal(v.you.locked, true);
  assert.equal(errCode(h.send(p[1], { t: 'lock', main: slugs(2)[0], backup: slugs(2)[1] })), 'wrong_phase');
});

// ---------------------------------------------------------------- play / ended

test('deploy (tables of 2..7): reveals own backup to everyone, idempotent, needs a backup', () => {
  const h = new Harness();
  const p = h.toPlay(SMALL_LAYOUTS[7]);
  assert.equal(h.view(p[0]).seats[5].backup, null);
  assert.equal(errCode(h.send(p[5], { t: 'deploy' })), null);
  for (const c of p) {
    const v = h.view(c);
    assert.equal(v.seats[5].deployed, true);
    assert.equal(v.seats[5].backup, slugs(6)[1]);
    assert.equal(v.seats[4].backup, c === p[4] ? slugs(5)[1] : null);
  }
  const again = h.send(p[5], { t: 'deploy' });
  assert.equal(errCode(again), null);
  assert.equal(again.changed, false);

  // a player whose backup slot stayed empty cannot deploy
  const h2 = new Harness();
  const p2 = h2.toDraft(SMALL_LAYOUTS[7]);
  h2.now = h2.state.deadline;
  h2.tick();
  assert.equal(errCode(h2.send(p2[3], { t: 'deploy' })), 'invalid_pick');
});

test('end: everything revealed to everyone, including the unseated', () => {
  const h = new Harness();
  const p = h.toPlay();
  const ninth = h.connect();
  assert.equal(errCode(h.send(p[0], { t: 'end' })), null);
  for (const c of [...p, ninth]) {
    const v = h.view(c);
    assert.equal(v.phase, 'ended');
    v.seats.forEach((s, j) => {
      assert.equal(s.role, PASS_LAYOUT[j]);
      assert.equal(s.main, slugs(j + 1)[0]);
      assert.equal(s.backup, slugs(j + 1)[1]);
      assert.equal(s.picked, true);
    });
  }
  assert.deepEqual(h.view(ninth).you.candidates, []);
});

test('again: ended -> identity, keeps seats and names, clears the rest', () => {
  const h = new Harness();
  const p = h.toPlay();
  h.send(p[2], { t: 'die', killer: null });
  h.send(p[0], { t: 'end' });
  assert.equal(errCode(h.send(p[0], { t: 'again' })), null);
  for (const [i, c] of p.entries()) {
    const v = h.view(c);
    assert.equal(v.phase, 'identity');
    assert.equal(v.round, 2);
    assert.equal(v.lastVerdict, null);
    assert.equal(v.hostSeat, 1);
    assert.deepEqual(v.progress, { identity: 0, locked: 0 });
    assert.deepEqual(v.you, {
      seat: i + 1,
      isHost: i === 0,
      role: null,
      candidates: [],
      main: null,
      backup: null,
      locked: false,
    });
    v.seats.forEach((s, j) => {
      assert.deepEqual(s, {
        seat: j + 1,
        name: `P${j + 1}`,
        connected: true,
        role: null,
        main: null,
        backup: null,
        deployed: false,
        picked: false,
        mainDead: false,
        out: false,
      });
    });
  }
});

test('reset: from every phase back to lobby, keeping seats and names', () => {
  const stages = [
    (h) => h.seatEight(),
    (h) => {
      const p = h.seatEight();
      h.send(p[0], { t: 'start' });
      h.send(p[1], { t: 'identity', role: 'fan' });
      return p;
    },
    (h) => {
      const p = h.toDraft();
      h.send(p[1], { t: 'candidates', list: ['a', 'b'] });
      h.send(p[1], { t: 'lock', main: 'a', backup: 'b' });
      return p;
    },
    (h) => h.toPlay(),
    (h) => {
      const p = h.toPlay();
      h.send(p[0], { t: 'end' });
      return p;
    },
  ];
  for (const stage of stages) {
    const h = new Harness();
    const p = stage(h);
    h.send(p[0], { t: 'config', draftMinutes: 3 }); // only succeeds in lobby
    const before = h.state.phase;
    assert.equal(errCode(h.send(p[0], { t: 'reset' })), null, before);
    const v = h.view(p[1]);
    assert.equal(v.phase, 'lobby', before);
    assert.equal(v.deadline, null);
    assert.equal(v.lastVerdict, null);
    assert.equal(v.hostSeat, 1);
    assert.deepEqual(v.progress, { identity: 0, locked: 0 });
    assert.deepEqual(v.you, {
      seat: 2,
      isHost: false,
      role: null,
      candidates: [],
      main: null,
      backup: null,
      locked: false,
    });
    v.seats.forEach((s, j) => {
      assert.equal(s.name, `P${j + 1}`);
      assert.equal(s.role, null);
      assert.equal(s.main, null);
      assert.equal(s.backup, null);
      assert.equal(s.deployed, false);
      assert.equal(s.picked, false);
    });
    // lobby actions work again, and a fresh start enters identity
    assert.equal(errCode(h.send(p[0], { t: 'kick', seat: 8 })), null);
    assert.equal(errCode(h.send(p[7], { t: 'sit', seat: 8, name: 'P8' })), null);
    const roundBefore = h.state.round;
    assert.equal(errCode(h.send(p[0], { t: 'start' })), null);
    assert.equal(h.state.round, roundBefore + 1);
  }
});

// ---------------------------------------------------------------- connections

test('reconnect by token restores the seat and all own data', () => {
  const h = new Harness();
  const p = h.toDraft();
  h.send(p[3], { t: 'candidates', list: slugs(4) });
  h.send(p[3], { t: 'lock', main: slugs(4)[2], backup: slugs(4)[0] });
  const token = p[3].token;
  p[3].closed = true;
  assert.equal(h.view(p[0]).seats[3].connected, false);
  assert.equal(h.view(p[0]).seats[3].name, 'P4');

  const back = h.connect(token);
  assert.equal(back.token, token);
  const v = back.inbox.at(-1);
  assert.equal(v.t, 'state');
  assert.equal(v.phase, 'draft');
  assert.equal(v.you.seat, 4);
  assert.equal(v.you.role, PASS_LAYOUT[3]);
  assert.deepEqual(v.you.candidates, slugs(4));
  assert.equal(v.you.main, slugs(4)[2]);
  assert.equal(v.you.backup, slugs(4)[0]);
  assert.equal(v.you.locked, true);
  assert.equal(h.view(p[0]).seats[3].connected, true);
});

test('connected reflects live sockets, including two tabs on one token', () => {
  const h = new Harness();
  const a = h.connect();
  h.send(a, { t: 'sit', seat: 1, name: 'A' });
  const tab2 = h.connect(a.token);
  assert.equal(h.view(a).seats[0].connected, true);
  a.closed = true;
  assert.equal(h.view(tab2).seats[0].connected, true);
  tab2.closed = true;
  const viewer = h.connect();
  assert.equal(h.view(viewer).seats[0].connected, false);
  assert.equal(h.view(viewer).seats[1].connected, false);
});

// ---------------------------------------------------------------- misc

test('rejected actions leave the state object untouched', () => {
  const h = new Harness();
  const p = h.toDraft();
  const before = h.state;
  const snapshot = JSON.stringify(before);
  h.send(p[1], { t: 'end' });
  h.send(p[1], { t: 'lock', main: 'a', backup: 'b' });
  h.send(p[1], { t: 'candidates', list: ['a', 'a'] });
  assert.equal(h.state, before);
  assert.equal(JSON.stringify(h.state), snapshot);
});

test('reduce does not mutate the previous state', () => {
  const h = new Harness();
  const p = h.toDraft();
  const before = h.state;
  const snapshot = JSON.stringify(before);
  h.send(p[1], { t: 'candidates', list: ['a', 'b'] });
  assert.notEqual(h.state, before);
  assert.equal(JSON.stringify(before), snapshot);
});

test('idle expiry and alarm time follow the last activity', () => {
  const h = new Harness();
  const a = h.connect();
  h.now += 1000;
  h.send(a, { t: 'sit', seat: 1, name: 'A' });
  assert.equal(nextAlarmAt(h.state), h.now + IDLE_MS);
  assert.equal(isExpired(h.state, h.now + IDLE_MS - 1), false);
  assert.equal(isExpired(h.state, h.now + IDLE_MS), true);
  // rejected requests do not count as activity
  const stamp = h.state.lastActivity;
  h.now += 5000;
  h.send(a, { t: 'start' });
  assert.equal(h.state.lastActivity, stamp);
});

test('state message has exactly the protocol fields', () => {
  const room = createRoom('ABCD', 1);
  const v = viewFor(room, null, { now: 2, connected: new Set() });
  assert.deepEqual(Object.keys(v), [
    't',
    'code',
    'phase',
    'round',
    'hostSeat',
    'draftMinutes',
    'size',
    'deadline',
    'now',
    'progress',
    'lastVerdict',
    'quota',
    'you',
    'seats',
  ]);
  assert.deepEqual(Object.keys(v.you), ['seat', 'isHost', 'role', 'candidates', 'main', 'backup', 'locked']);
  assert.deepEqual(Object.keys(v.seats[0]), [
    'seat',
    'name',
    'connected',
    'role',
    'main',
    'backup',
    'deployed',
    'picked',
    'mainDead',
    'out',
  ]);
  assert.equal(v.code, 'ABCD');
  assert.equal(v.now, 2);
});
