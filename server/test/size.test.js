// Room size: the host picks 2..8 seats in the lobby. Only a table of 8 has
// its identities checked; smaller tables always pass.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, PASS_LAYOUT, SPLIT_LAYOUT, INVALID_LAYOUT, SMALL_LAYOUTS, slugs } from './helpers.js';
import { viewFor, reduce, migrateRoom } from '../src/machine.js';

const errCode = (r) => (r.error ? r.error.code : null);
const lastOf = (conn, t) => conn.inbox.filter((m) => m.t === t).at(-1);

// ---------------------------------------------------------------- config

test('config size: host sets 2..8 in the lobby; seats follow; state carries size', () => {
  const h = new Harness();
  const a = h.connect();
  const b = h.connect();
  h.send(a, { t: 'sit', seat: 1, name: 'A' });
  h.send(b, { t: 'sit', seat: 2, name: 'B' });
  for (let n = 2; n <= 8; n += 1) {
    assert.equal(errCode(h.send(a, { t: 'config', size: n })), null, `size ${n}`);
    for (const c of [a, b]) {
      const v = h.view(c);
      assert.equal(v.size, n);
      assert.equal(v.seats.length, n);
      assert.deepEqual(v.seats.map((s) => s.seat), Array.from({ length: n }, (_, i) => i + 1));
      assert.equal(v.seats[0].name, 'A');
      assert.equal(v.seats[1].name, 'B');
      assert.equal(v.draftMinutes, 10);
    }
    assert.equal(h.state.seats.length, n);
  }
  // setting the current size again is accepted
  assert.equal(errCode(h.send(a, { t: 'config', size: 8 })), null);
  // both fields in one message
  assert.equal(errCode(h.send(a, { t: 'config', size: 5, draftMinutes: 4 })), null);
  assert.equal(h.view(b).size, 5);
  assert.equal(h.view(b).draftMinutes, 4);
  // draftMinutes alone leaves the size alone
  assert.equal(errCode(h.send(a, { t: 'config', draftMinutes: 6 })), null);
  assert.equal(h.view(b).size, 5);
});

test('config size: invalid values, and one bad field rejects the whole message', () => {
  const h = new Harness();
  const a = h.connect();
  h.send(a, { t: 'sit', seat: 1, name: 'A' });
  for (const v of [0, 1, 9, -2, 2.5, '4', null, true, [4], {}]) {
    assert.equal(errCode(h.send(a, { t: 'config', size: v })), 'bad_request', JSON.stringify(v));
  }
  assert.equal(errCode(h.send(a, { t: 'config' })), 'bad_request');
  assert.equal(errCode(h.send(a, { t: 'config', size: 4, draftMinutes: 0 })), 'bad_request');
  assert.equal(errCode(h.send(a, { t: 'config', size: 9, draftMinutes: 5 })), 'bad_request');
  assert.equal(errCode(h.send(a, { t: 'config', size: 4, draftMinutes: null })), 'bad_request');
  assert.equal(errCode(h.send(a, { t: 'config', size: null, draftMinutes: 5 })), 'bad_request');
  const v = h.view(a);
  assert.equal(v.size, 8);
  assert.equal(v.draftMinutes, 10);
  assert.equal(v.seats.length, 8);
});

test('config size: shrinking is refused while a higher seat is occupied, and nothing is applied', () => {
  const h = new Harness();
  const a = h.connect();
  const b = h.connect();
  const c = h.connect();
  h.send(a, { t: 'sit', seat: 1, name: 'A' });
  h.send(b, { t: 'sit', seat: 5, name: 'B' });
  h.send(c, { t: 'sit', seat: 7, name: 'C' });
  const r = h.send(a, { t: 'config', size: 4, draftMinutes: 3 });
  assert.equal(errCode(r), 'bad_request');
  assert.equal(r.changed, false);
  assert.equal(r.error.msg, '要改为 4 人，请先让 5、7 号位离座');
  assert.equal(h.view(a).size, 8);
  assert.equal(h.view(a).draftMinutes, 10); // the valid half was not applied either
  // 6 is blocked by seat 7 only
  const r6 = h.send(a, { t: 'config', size: 6 });
  assert.equal(errCode(r6), 'bad_request');
  assert.equal(r6.error.msg, '要改为 6 人，请先让 7 号位离座');
  // exactly fitting is fine: seat 7 occupied, size 7
  assert.equal(errCode(h.send(a, { t: 'config', size: 7 })), null);
  // once the high seats are vacated the shrink goes through
  h.send(c, { t: 'leave' });
  h.send(a, { t: 'kick', seat: 5 });
  assert.equal(errCode(h.send(a, { t: 'config', size: 4 })), null);
  assert.equal(h.view(b).size, 4);
  assert.equal(h.view(b).seats.length, 4);
  // the host sitting in a high seat blocks the shrink too
  h.send(a, { t: 'sit', seat: 4, name: 'A' });
  assert.equal(errCode(h.send(a, { t: 'config', size: 3 })), 'bad_request');
  assert.equal(h.view(a).hostSeat, 4);
  assert.equal(h.view(a).size, 4);
});

test('config size: host only, lobby only; survives again and reset', () => {
  const h = new Harness();
  const p = h.seatAll(4);
  const outsider = h.connect();
  assert.equal(errCode(h.send(p[1], { t: 'config', size: 6 })), 'not_host');
  assert.equal(errCode(h.send(outsider, { t: 'config', size: 6 })), 'not_host');
  h.send(p[0], { t: 'start' });
  assert.equal(errCode(h.send(p[0], { t: 'config', size: 6 })), 'wrong_phase'); // identity
  assert.equal(errCode(h.send(p[1], { t: 'config', size: 6 })), 'wrong_phase'); // phase before host
  h.submitRoles(p, SMALL_LAYOUTS[4]);
  assert.equal(errCode(h.send(p[0], { t: 'config', size: 6 })), 'wrong_phase'); // draft
  p.forEach((c, i) => {
    h.send(c, { t: 'candidates', list: slugs(i + 1) });
    h.send(c, { t: 'lock', main: slugs(i + 1)[0], backup: slugs(i + 1)[1] });
  });
  assert.equal(errCode(h.send(p[0], { t: 'config', size: 6 })), 'wrong_phase'); // play
  h.send(p[0], { t: 'end' });
  assert.equal(errCode(h.send(p[0], { t: 'config', size: 6 })), 'wrong_phase'); // ended
  h.send(p[0], { t: 'again' });
  assert.equal(h.view(p[2]).phase, 'identity');
  assert.equal(h.view(p[2]).size, 4);
  assert.equal(h.view(p[2]).seats.length, 4);
  h.send(p[0], { t: 'reset' });
  assert.equal(h.view(p[2]).phase, 'lobby');
  assert.equal(h.view(p[2]).size, 4);
  assert.equal(h.view(p[2]).seats.length, 4);
  // back in the lobby the host may grow the table again
  assert.equal(errCode(h.send(p[0], { t: 'config', size: 8 })), null);
  assert.equal(h.view(p[2]).seats.length, 8);
});

// ---------------------------------------------------------------- seats

test('seats beyond size: sit and kick are bad_request; a full table is room_full', () => {
  const h = new Harness();
  const p = h.seatAll(4);
  const fifth = h.connect();
  assert.equal(errCode(h.send(fifth, { t: 'sit', seat: 5, name: 'x' })), 'bad_request');
  assert.equal(errCode(h.send(fifth, { t: 'sit', seat: 8, name: 'x' })), 'bad_request');
  assert.equal(errCode(h.send(fifth, { t: 'sit', seat: 2, name: 'x' })), 'room_full');
  assert.equal(errCode(h.send(p[1], { t: 'sit', seat: 5, name: 'P2' })), 'bad_request');
  assert.equal(errCode(h.send(p[0], { t: 'kick', seat: 5 })), 'bad_request');
  assert.equal(errCode(h.send(p[0], { t: 'kick', seat: 4 })), null);
  assert.equal(errCode(h.send(fifth, { t: 'sit', seat: 4, name: 'x' })), null);
  assert.equal(h.view(fifth).you.seat, 4);
  // still full once the game runs
  const sixth = h.connect();
  h.send(p[0], { t: 'start' });
  assert.equal(h.state.phase, 'identity');
  assert.equal(errCode(h.send(sixth, { t: 'sit', seat: 1, name: 'y' })), 'room_full');
});

test('start needs exactly `size` seated', () => {
  const h = new Harness();
  const a = h.connect();
  const b = h.connect();
  const c = h.connect();
  h.send(a, { t: 'sit', seat: 1, name: 'A' });
  h.send(a, { t: 'config', size: 3 });
  h.send(b, { t: 'sit', seat: 2, name: 'B' });
  const r = h.send(a, { t: 'start' });
  assert.equal(errCode(r), 'bad_request');
  assert.equal(r.error.msg, '需要 3 人就座才能开始');
  h.send(c, { t: 'sit', seat: 3, name: 'C' });
  assert.equal(errCode(h.send(a, { t: 'start' })), null);
  assert.equal(h.state.phase, 'identity');
  assert.deepEqual(h.view(c).progress, { identity: 0, locked: 0 });
  // at 8 the message is word for word what it was before
  const h8 = new Harness();
  const x = h8.connect();
  h8.send(x, { t: 'sit', seat: 1, name: 'X' });
  assert.equal(h8.send(x, { t: 'start' }).error.msg, '需要 8 人就座才能开始');
});

// ---------------------------------------------------------------- verdict

test('size 8 keeps both checks: invalid, split, pass', () => {
  const h = new Harness();
  const p = h.seatAll(8);
  h.send(p[0], { t: 'start' });
  h.submitRoles(p, INVALID_LAYOUT);
  assert.equal(h.state.lastVerdict, 'invalid');
  h.submitRoles(p, SPLIT_LAYOUT);
  assert.equal(h.state.lastVerdict, 'split');
  assert.equal(h.state.phase, 'identity');
  h.submitRoles(p, PASS_LAYOUT);
  assert.equal(h.state.lastVerdict, 'pass');
  assert.equal(h.state.round, 3);
});

test('sizes 2..7: whatever is submitted passes, on the last identity, never invalid or split', () => {
  const odd = (n) => [
    SMALL_LAYOUTS[n],
    Array(n).fill('zhu'),
    Array(n).fill('fan'),
    Array(n).fill('nei'),
    // the first n seats of the size-8 "split" and "invalid" layouts
    SPLIT_LAYOUT.slice(0, n),
    INVALID_LAYOUT.slice(0, n),
  ];
  for (let n = 2; n <= 7; n += 1) {
    for (const layout of odd(n)) {
      const h = new Harness();
      const p = h.seatAll(n);
      h.send(p[0], { t: 'start' });
      for (let i = 0; i < n - 1; i += 1) {
        h.send(p[i], { t: 'identity', role: layout[i] });
        assert.equal(h.state.phase, 'identity');
        assert.equal(h.state.lastVerdict, null);
        assert.equal(h.view(p[n - 1]).progress.identity, i + 1);
      }
      assert.ok(p.every((c) => !c.inbox.some((m) => m.t === 'notice')));
      h.send(p[n - 1], { t: 'identity', role: layout[n - 1] });
      const label = `N=${n} ${layout.join(',')}`;
      assert.equal(h.state.phase, 'draft', label);
      assert.equal(h.state.round, 1, label);
      for (const c of p) {
        const notices = c.inbox.filter((m) => m.t === 'notice');
        assert.deepEqual(notices, [{ t: 'notice', kind: 'pass' }], label);
        assert.equal(h.view(c).lastVerdict, 'pass', label);
      }
    }
  }
});

test('on pass every submitted zhu becomes public: none, one or several', () => {
  const cases = [
    ['fan', 'fan'],
    ['zhong', 'nei', 'fan', 'fan', 'zhong'],
    ['zhu', 'zhong', 'nei', 'fan'],
    ['zhu', 'zhu', 'nei'],
    ['zhu', 'zhong', 'zhu', 'nei', 'fan', 'zhu'],
  ];
  for (const layout of cases) {
    const h = new Harness();
    const p = h.toDraft(layout);
    const outsider = h.connect();
    for (const [i, c] of [...p, outsider].entries()) {
      const v = h.view(c);
      assert.equal(v.seats.length, layout.length);
      v.seats.forEach((s, j) => {
        const want = layout[j] === 'zhu' || j === i ? layout[j] : null;
        assert.equal(s.role, want, `${layout.join(',')} viewer ${i + 1} seat ${j + 1}`);
      });
    }
  }
});

// ---------------------------------------------------------------- full games

for (const n of [2, 3, 4, 5, 6, 7]) {
  test(`full game at N = ${n}: pass -> lock -> deploy -> end -> again -> timeout -> reset`, () => {
    const h = new Harness();
    const layout = SMALL_LAYOUTS[n];
    const p = h.seatAll(n);
    const outsider = h.connect();
    assert.equal(errCode(h.send(outsider, { t: 'sit', seat: 1, name: 'late' })), 'room_full');
    assert.equal(h.view(p[0]).size, n);
    assert.equal(errCode(h.send(p[0], { t: 'start' })), null);
    assert.deepEqual(h.view(p[n - 1]).progress, { identity: 0, locked: 0 });

    h.submitRoles(p, layout);
    for (const c of [...p, outsider]) assert.equal(lastOf(c, 'notice').kind, 'pass');
    assert.equal(h.state.phase, 'draft');
    assert.equal(h.state.round, 1);
    for (const [i, c] of p.entries()) {
      const v = h.view(c);
      assert.equal(v.size, n);
      assert.equal(v.seats.length, n);
      assert.equal(v.progress.identity, n);
      assert.equal(v.you.role, layout[i]);
      assert.equal(v.deadline, h.now + 10 * 60 * 1000);
    }

    p.forEach((c, i) => {
      assert.equal(h.state.phase, 'draft');
      h.send(c, { t: 'candidates', list: slugs(i + 1) });
      assert.equal(errCode(h.send(c, { t: 'lock', main: slugs(i + 1)[0], backup: slugs(i + 1)[1] })), null);
    });
    assert.equal(h.state.phase, 'play');
    assert.equal(h.view(p[0]).progress.locked, n);
    assert.ok(p.every((c) => !c.inbox.some((m) => m.t === 'notice' && m.kind === 'timeout')));

    const last = n - 1;
    assert.equal(h.view(p[0]).seats[last].backup, null);
    assert.equal(errCode(h.send(p[last], { t: 'deploy' })), null);
    const v0 = h.view(p[0]);
    assert.equal(v0.seats[last].backup, slugs(n)[1]);
    v0.seats.forEach((s, j) => assert.equal(s.main, slugs(j + 1)[0]));

    // voice line from the last seat carries its seat number
    const said = reduce(h.state, p[last].token, { t: 'say', general: slugs(n)[0], skill: 's', text: 't' }, h.ctx());
    assert.equal(said.events[0].msg.seat, n);

    assert.equal(errCode(h.send(p[0], { t: 'end' })), null);
    for (const c of [...p, outsider]) {
      h.view(c).seats.forEach((s, j) => {
        assert.equal(s.role, layout[j]);
        assert.equal(s.backup, slugs(j + 1)[1]);
      });
    }

    // again: same seats, same size; this time nobody locks and the timer ends the draft
    assert.equal(errCode(h.send(p[0], { t: 'again' })), null);
    assert.equal(h.state.phase, 'identity');
    assert.equal(h.view(p[last]).size, n);
    assert.equal(h.view(p[last]).you.seat, n);
    h.submitRoles(p, [...layout].reverse());
    assert.equal(h.state.phase, 'draft');
    assert.equal(h.state.round, 2);
    h.send(p[0], { t: 'candidates', list: slugs(1) });
    h.now = h.state.deadline;
    assert.equal(h.tick().changed, true);
    assert.equal(h.state.phase, 'play');
    for (const c of p) assert.equal(lastOf(c, 'notice').kind, 'timeout');
    assert.ok(slugs(1).includes(h.state.seats[0].main));
    assert.equal(h.state.seats[last].main, null);
    assert.equal(h.view(p[0]).progress.locked, n);

    assert.equal(errCode(h.send(p[0], { t: 'reset' })), null);
    const v = h.view(p[last]);
    assert.equal(v.phase, 'lobby');
    assert.equal(v.size, n);
    assert.deepEqual(v.seats.map((s) => s.name), Array.from({ length: n }, (_, i) => `P${i + 1}`));
  });
}

// ---------------------------------------------------------------- compatibility

test('rooms stored before `size` existed load as 8-seat rooms', () => {
  const h = new Harness();
  const p = h.toDraft();
  const legacy = structuredClone(h.state);
  delete legacy.size;
  const migrated = migrateRoom(legacy);
  assert.equal(migrated.size, 8);
  assert.deepEqual(migrated, h.state);
  assert.equal(migrateRoom(h.state), h.state); // current rooms come back untouched
  assert.equal(migrateRoom(null), null);

  // The machine itself also copes with an unmigrated object.
  const v = viewFor(legacy, p[1].token, { now: h.now, connected: new Set() });
  assert.equal(v.size, 8);
  assert.equal(v.seats.length, 8);
  assert.deepEqual(v, viewFor(h.state, p[1].token, { now: h.now, connected: new Set() }));
  const r = reduce(legacy, p[1].token, { t: 'candidates', list: ['a'] }, h.ctx());
  assert.equal(r.changed, true);
  assert.equal(r.state.size, 8);
  assert.deepEqual(r.state.seats[1].candidates, ['a']);
});

test('with size left at 8 every state message only gains `size`, `quota` and the death flags', () => {
  const h = new Harness();
  const p = h.toPlay();
  h.send(p[0], { t: 'end' });
  const types = new Set();
  for (const c of p) {
    for (const m of c.inbox) {
      types.add(m.t);
      if (m.t !== 'state') continue;
      const { size, ...rest } = m;
      assert.equal(size, 8);
      assert.deepEqual(Object.keys(rest), [
        't', 'code', 'phase', 'round', 'hostSeat', 'draftMinutes', 'deadline', 'now',
        'progress', 'lastVerdict', 'quota', 'you', 'seats',
      ]);
      assert.deepEqual(m.quota, { zhu: 2, fan: 2 });
      assert.equal(m.seats.length, 8);
      assert.deepEqual(Object.keys(m.seats[7]), [
        'seat', 'name', 'connected', 'role', 'main', 'backup', 'deployed', 'picked', 'mainDead', 'out',
      ]);
    }
  }
  assert.deepEqual([...types].sort(), ['notice', 'state', 'welcome']);
});
