// Secrecy test: the direct test of the design's anti-goals.
//
// Every message delivered to every connection during a full walk through the
// game is serialized and checked against an oracle written independently
// from viewFor(), straight from the visibility table in the design doc:
//   - a slug belonging to another seat may appear only if it is that seat's
//     main (play/ended) or that seat's backup (deployed, or ended);
//   - a role string may appear exactly as many times as the viewer is
//     entitled to (own role, public zhu after pass, a seat that died or
//     killed another seat during play, everything when ended); a table of 8
//     also carries the two quota keys "zhu" and "fan" once each;
//   - no other connection's token ever appears.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, PASS_LAYOUT, SPLIT_LAYOUT, INVALID_LAYOUT, slugs } from './helpers.js';
import { reduce } from '../src/machine.js';

const ROLE_STRINGS = ['zhu', 'zhong', 'nei', 'fan'];

const countOf = (haystack, needle) => haystack.split(needle).length - 1;

/** Throws if `msg`, as delivered to `viewerToken`, leaks anything. */
function assertNoLeak(state, viewerToken, msg, universe, label) {
  const json = JSON.stringify(msg);
  const phase = state.phase;
  const settled = phase === 'play' || phase === 'ended';
  const ended = phase === 'ended';
  const zhuPublic = state.lastVerdict === 'pass' && (phase === 'draft' || settled);
  const viewerSeat = state.seats.findIndex((s) => s !== null && s.token === viewerToken);

  // 1. tokens
  for (const s of state.seats) {
    if (s === null || s.token === viewerToken) continue;
    assert.equal(countOf(json, `"${s.token}"`), 0, `${label}: token of seat leaked`);
  }
  for (const t of state.tokens) {
    if (t !== viewerToken) assert.equal(countOf(json, `"${t}"`), 0, `${label}: token leaked`);
  }

  // 2. slugs: every slug any seat ever typed, checked one by one
  for (const [seatNo, set] of universe) {
    const idx = seatNo - 1;
    if (idx === viewerSeat) continue;
    const seat = state.seats[idx];
    for (const slug of set) {
      const n = countOf(json, `"${slug}"`);
      let allowed = 0;
      if (seat !== null && msg.t === 'state') {
        if (settled && seat.main === slug) allowed += 1;
        if ((ended || (settled && seat.deployed)) && seat.backup === slug) allowed += 1;
      }
      assert.equal(n, allowed, `${label}: slug ${slug} of seat ${seatNo} appears ${n}x, allowed ${allowed}`);
    }
  }

  // 3. roles: count every occurrence of each role string
  for (const role of ROLE_STRINGS) {
    let allowed = 0;
    if (msg.t === 'state') {
      state.seats.forEach((seat, idx) => {
        if (seat === null || seat.role !== role) return;
        if (idx === viewerSeat) allowed += 2; // you.role + own seat entry
        else if (ended) allowed += 1;
        else if (zhuPublic && role === 'zhu') allowed += 1;
        else if (settled && seat.revealed) allowed += 1;
      });
      // the keys of the public `quota: { zhu, fan }` at a table of 8
      if (state.quota !== null && (role === 'zhu' || role === 'fan')) allowed += 1;
    }
    const n = countOf(json, `"${role}"`);
    assert.equal(n, allowed, `${label}: role "${role}" appears ${n}x, allowed ${allowed} (phase ${phase})`);
  }

  // 4. structure: candidates only ever live in `you`; one entry per seat of the table
  if (msg.t === 'state') {
    assert.equal(msg.size, state.size, `${label}: size`);
    assert.equal(msg.seats.length, state.size, `${label}: seats length`);
    for (const s of msg.seats) {
      assert.equal('candidates' in s, false, `${label}: candidates inside seats`);
      assert.equal('token' in s, false, `${label}: token inside seats`);
      assert.equal('locked' in s, false, `${label}: per-seat locked flag`);
    }
    assert.equal(countOf(json, 'candidates'), 1, `${label}: candidates key count`);
    assert.deepEqual(msg.quota, state.quota, `${label}: quota`);
    assert.equal(countOf(json, '"revealed"'), 0, `${label}: internal flag`);
    assert.equal('hostToken' in msg, false);
    assert.equal('tokens' in msg, false);
  }
}

function instrument(h) {
  const universe = new Map(); // seat number -> Set of slugs ever typed by that seat
  const stats = { checked: 0, byPhase: {} };
  h.onDeliver = (conn, msg) => {
    if (conn.token === null) return;
    stats.checked += 1;
    stats.byPhase[h.state.phase] = (stats.byPhase[h.state.phase] ?? 0) + 1;
    assertNoLeak(h.state, conn.token, msg, universe, `to ${conn.token} (${msg.t})`);
  };
  const typed = (seatNo, list) => {
    if (!universe.has(seatNo)) universe.set(seatNo, new Set());
    for (const s of list) universe.get(seatNo).add(s);
  };
  return { universe, stats, typed };
}

test('the oracle itself catches leaks', () => {
  const h = new Harness();
  const p = h.toDraft();
  const universe = new Map([[2, new Set(slugs(2))]]);
  h.send(p[1], { t: 'candidates', list: slugs(2) });
  const honest = h.view(p[0]);
  assertNoLeak(h.state, p[0].token, honest, universe, 'honest');

  const leakRole = structuredClone(honest);
  leakRole.seats[1].role = PASS_LAYOUT[1];
  assert.throws(() => assertNoLeak(h.state, p[0].token, leakRole, universe, 'role'));

  const leakCand = structuredClone(honest);
  leakCand.debug = slugs(2)[4];
  assert.throws(() => assertNoLeak(h.state, p[0].token, leakCand, universe, 'cand'));

  const leakToken = structuredClone(honest);
  leakToken.seats[1].name = p[1].token;
  assert.throws(() => assertNoLeak(h.state, p[0].token, leakToken, universe, 'token'));

  // broadcasting the raw state would be caught too
  assert.throws(() => assertNoLeak(h.state, p[0].token, { t: 'state', ...h.state }, universe, 'raw'));

  // a notice must carry nothing
  assert.throws(() =>
    assertNoLeak(h.state, p[0].token, { t: 'notice', kind: 'pass', zhu: 'zhu' }, universe, 'notice'),
  );
});

test('full game walk: no message to any connection leaks unrevealed data', () => {
  const h = new Harness();
  const { universe, stats, typed } = instrument(h);

  // --- lobby: 8 players, one observer who can never sit
  const p = h.seatEight();
  const ninth = h.connect();
  assert.equal(h.send(ninth, { t: 'sit', seat: 2, name: 'late' }).error.code, 'room_full');
  h.send(p[0], { t: 'config', draftMinutes: 3 });
  h.send(p[0], { t: 'start' });

  // --- identity, round 1: wrong counts -> invalid
  h.submitRoles(p, INVALID_LAYOUT);
  assert.equal(h.state.lastVerdict, 'invalid');
  assert.equal(h.state.phase, 'identity');

  // --- round 2: four in a row -> split; a rejected resubmission on the way
  h.send(p[0], { t: 'identity', role: SPLIT_LAYOUT[0] });
  assert.equal(h.send(p[0], { t: 'identity', role: 'fan' }).error.code, 'already_submitted');
  for (let i = 1; i < 8; i += 1) h.send(p[i], { t: 'identity', role: SPLIT_LAYOUT[i] });
  assert.equal(h.state.lastVerdict, 'split');
  assert.equal(h.state.phase, 'identity');

  // --- round 3: pass. A player drops and comes back in the middle.
  for (let i = 0; i < 4; i += 1) h.send(p[i], { t: 'identity', role: PASS_LAYOUT[i] });
  p[2].closed = true;
  h.send(p[4], { t: 'identity', role: PASS_LAYOUT[4] });
  p[2] = h.connect(p[2].token);
  for (let i = 5; i < 8; i += 1) h.send(p[i], { t: 'identity', role: PASS_LAYOUT[i] });
  assert.equal(h.state.phase, 'draft');

  // --- draft: candidates typed one at a time, edited, some locks, some errors
  const typeCands = (i, list) => {
    typed(i + 1, list);
    for (let k = 1; k <= list.length; k += 1) h.send(p[i], { t: 'candidates', list: list.slice(0, k) });
  };
  for (let i = 0; i < 5; i += 1) typeCands(i, slugs(i + 1));
  // seat 2 swaps a candidate for a new one (the dropped slug stays in the universe)
  const swapped = [...slugs(2).slice(0, 4), 's2-replacement-x'];
  typed(2, swapped);
  h.send(p[1], { t: 'candidates', list: swapped });
  // seat 6 types one candidate only, seat 7 two, seat 8 none
  typeCands(5, slugs(6).slice(0, 1));
  typeCands(6, slugs(7).slice(0, 2));

  h.send(p[0], { t: 'lock', main: slugs(1)[0], backup: slugs(1)[1] });
  h.send(p[1], { t: 'lock', main: swapped[4], backup: swapped[0] });
  h.send(p[2], { t: 'lock', main: slugs(3)[2], backup: slugs(3)[4] });
  assert.equal(h.send(p[2], { t: 'candidates', list: [] }).error.code, 'locked');
  assert.equal(h.send(p[3], { t: 'lock', main: slugs(4)[0], backup: slugs(4)[0] }).error.code, 'invalid_pick');
  // somebody tries to lock another player's slug
  assert.equal(h.send(p[3], { t: 'lock', main: slugs(1)[0], backup: slugs(4)[0] }).error.code, 'invalid_pick');
  // reconnect of a locked player and a late observer during the draft
  p[1].closed = true;
  p[1] = h.connect(p[1].token);
  const tenth = h.connect();
  assert.equal(h.send(tenth, { t: 'sit', seat: 1, name: 'x' }).error.code, 'room_full');
  assert.equal(h.send(tenth, { t: 'candidates', list: ['a'] }).error.code, 'not_seated');

  // --- deadline: seats 4..8 are filled by the server
  h.now = h.state.deadline + 5;
  assert.equal(h.tick().changed, true);
  assert.equal(h.state.phase, 'play');
  assert.equal(h.state.seats[5].backup, null);
  assert.equal(h.state.seats[7].main, null);

  // --- play: at 8 the old `deploy` is refused; deaths bring backups on by
  // themselves or put the seat out, and reveal the dead seat plus its killer;
  // the host undoes two; reconnects on the way
  assert.equal(h.send(p[0], { t: 'deploy' }).error.code, 'use_die');
  assert.equal(h.send(p[0], { t: 'die', killer: 2 }).error, null); // backup on, seats 1 and 2 revealed
  assert.equal(h.send(p[3], { t: 'die', killer: null }).error, null); // backup on, seat 4 revealed
  assert.equal(h.state.seats[2].revealed, false);
  assert.equal(h.send(p[5], { t: 'die', killer: 7 }).error, null); // no backup: out, 6 and 7 revealed
  assert.equal(h.state.seats[5].out, true);
  p[6].closed = true;
  assert.equal(h.send(p[1], { t: 'die', killer: 2 }).error, null); // own seat = no killer; fan quota now 0
  p[6] = h.connect(p[6].token);
  assert.equal(h.send(p[7], { t: 'die', killer: 5 }).error, null); // out, 8 and 5 revealed
  assert.equal(h.send(p[4], { t: 'revive', seat: 8 }).error.code, 'not_host');
  assert.equal(h.send(p[0], { t: 'revive', seat: 8 }).error, null);
  assert.equal(h.send(p[0], { t: 'revive', seat: 4 }).error, null);
  assert.equal(h.send(p[0], { t: 'die', killer: null }).error, null); // backup already used: out
  assert.equal(h.state.seats[0].out, true);
  assert.deepEqual(h.state.quota, { zhu: 1, fan: 1 });
  assert.deepEqual(h.state.seats.map((x) => x.revealed), [true, true, false, true, true, true, true, true]);

  // --- the host turns the table (old seat 3 becomes seat 1) and later turns
  // it back: the oracle's record of who typed what turns with it, and
  // nothing new may show
  const turn = (from) => {
    const moved = new Map();
    for (const [seatNo, set] of universe) moved.set(((seatNo - from + 8) % 8) + 1, set);
    universe.clear();
    for (const [seatNo, set] of moved) universe.set(seatNo, set);
    assert.equal(h.send(p[0], { t: 'rotate', first: from }).error, null);
  };
  turn(3);
  assert.equal(h.view(p[2]).you.seat, 1);
  assert.equal(h.view(p[0]).you.seat, 7);
  assert.equal(h.send(p[2], { t: 'die', killer: 2 }).error, null); // old seat 3 by old seat 4
  p[4].closed = true;
  p[4] = h.connect(p[4].token);
  turn(7);
  assert.equal(h.view(p[0]).you.seat, 1);
  assert.equal(h.send(p[4], { t: 'end' }).error.code, 'not_host');

  // --- ended, then a second game where all 8 lock
  h.send(p[0], { t: 'end' });
  assert.equal(h.state.phase, 'ended');
  p[3].closed = true;
  p[3] = h.connect(p[3].token);
  p[5].closed = true;
  p[5] = h.connect(p[5].token);
  assert.equal(h.send(ninth, { t: 'sit', seat: 2, name: 'late' }).error.code, 'room_full');
  h.send(p[0], { t: 'again' });
  assert.equal(h.state.phase, 'identity');
  // different layout this time: zhu at seat 5
  const layout2 = ['fan', 'zhong', 'fan', 'zhong', 'zhu', 'fan', 'nei', 'zhong'];
  h.submitRoles(p, layout2);
  assert.equal(h.state.phase, 'draft');
  for (let i = 0; i < 8; i += 1) {
    const list = [1, 2, 3].map((k) => `g2-s${i + 1}-pick${k}-x`);
    typed(i + 1, list);
    h.send(p[i], { t: 'candidates', list });
    h.send(p[i], { t: 'lock', main: list[1], backup: list[2] });
  }
  assert.equal(h.state.phase, 'play');
  assert.equal(h.send(p[7], { t: 'die', killer: 3 }).error, null);

  // --- reset in the middle of play, back to the lobby, and start once more
  h.send(p[0], { t: 'reset' });
  assert.equal(h.state.phase, 'lobby');
  h.send(p[0], { t: 'start' });
  h.submitRoles(p, PASS_LAYOUT);
  typed(1, ['g3-s1-a-x', 'g3-s1-b-x']);
  h.send(p[0], { t: 'candidates', list: ['g3-s1-a-x', 'g3-s1-b-x'] });
  h.send(p[0], { t: 'reset' });

  // The walk must actually have exercised every phase.
  for (const phase of ['lobby', 'identity', 'draft', 'play', 'ended']) {
    assert.ok((stats.byPhase[phase] ?? 0) > 20, `too few messages checked in ${phase}`);
  }
  assert.ok(stats.checked > 800, `only ${stats.checked} messages checked`);
});

// Tables below 8 are not checked, so a game can run with no zhu or several.
const NO_ZHU_5 = ['zhong', 'nei', 'fan', 'fan', 'zhong'];
const TWO_ZHU_6 = ['zhu', 'zhong', 'nei', 'zhu', 'fan', 'fan'];
const ONE_ZHU_3 = ['fan', 'nei', 'zhu'];
const ALL_ZHU_2 = ['zhu', 'zhu'];

for (const [name, layout, zhuSeats] of [
  ['size 5, nobody is zhu', NO_ZHU_5, []],
  ['size 6, two zhu', TWO_ZHU_6, [1, 4]],
  ['size 3, one zhu', ONE_ZHU_3, [3]],
  ['size 2, both zhu', ALL_ZHU_2, [1, 2]],
]) {
  test(`full game walk at ${name}: nothing unrevealed leaks`, () => {
    const n = layout.length;
    const h = new Harness();
    const { stats, typed } = instrument(h);

    // --- lobby: the room starts at 8 seats, the host shrinks it, then it fills up
    const p = [];
    for (let i = 1; i <= n; i += 1) {
      const c = h.connect();
      h.send(c, { t: 'sit', seat: i, name: `P${i}` });
      p.push(c);
      if (i === 1) {
        assert.equal(h.send(c, { t: 'config', size: 1 }).error.code, 'bad_request');
        assert.equal(h.send(c, { t: 'config', size: n, draftMinutes: 3 }).error, null);
      }
    }
    const extra = h.connect();
    assert.equal(h.send(extra, { t: 'sit', seat: 1, name: 'late' }).error.code, 'room_full');
    assert.equal(h.send(extra, { t: 'sit', seat: n + 1, name: 'late' }).error.code, 'bad_request');
    assert.equal(h.send(p[n - 1], { t: 'config', size: 8 }).error.code, 'not_host');
    h.send(p[0], { t: 'start' });

    // --- identity: no check below 8, the last submission passes; a reconnect on the way
    h.send(p[0], { t: 'identity', role: layout[0] });
    assert.equal(h.send(p[0], { t: 'identity', role: 'nei' }).error.code, 'already_submitted');
    p[0].closed = true;
    p[0] = h.connect(p[0].token);
    for (let i = 1; i < n; i += 1) h.send(p[i], { t: 'identity', role: layout[i] });
    assert.equal(h.state.lastVerdict, 'pass');
    assert.equal(h.state.phase, 'draft');
    assert.equal(h.state.round, 1);

    // exactly the submitted zhu seats are public, to players and to the outsider alike
    for (const [i, c] of [...p, extra].entries()) {
      const shown = h.view(c).seats.filter((s) => s.role !== null && s.seat !== i + 1).map((s) => s.seat);
      assert.deepEqual(shown, zhuSeats.filter((z) => z !== i + 1), `viewer ${i + 1}`);
    }

    // --- draft: candidates typed one at a time; seat 1 locks; the last seat types nothing
    for (let i = 0; i < n - 1; i += 1) {
      const list = slugs(i + 1).slice(0, i === 1 ? 1 : 5);
      typed(i + 1, list);
      for (let k = 1; k <= list.length; k += 1) h.send(p[i], { t: 'candidates', list: list.slice(0, k) });
    }
    h.send(p[0], { t: 'lock', main: slugs(1)[0], backup: slugs(1)[1] });
    assert.equal(h.send(p[0], { t: 'candidates', list: [] }).error.code, 'locked');
    assert.equal(h.send(p[1], { t: 'lock', main: slugs(1)[0], backup: slugs(2)[0] }).error.code, 'invalid_pick');
    p[1].closed = true;
    p[1] = h.connect(p[1].token);
    const late = h.connect();
    assert.equal(h.send(late, { t: 'candidates', list: ['a'] }).error.code, 'not_seated');
    assert.equal(h.send(p[0], { t: 'config', size: 8 }).error.code, 'wrong_phase');

    // --- deadline
    h.now = h.state.deadline + 5;
    assert.equal(h.tick().changed, true);
    assert.equal(h.state.phase, 'play');
    assert.equal(h.state.seats[n - 1].main, null);

    // --- play: deploy, a refused deploy, a death with a killer, a voice line, reconnect
    h.send(p[0], { t: 'deploy' });
    assert.equal(h.send(p[n - 1], { t: 'deploy' }).error.code, 'invalid_pick');
    assert.equal(h.send(p[n - 1], { t: 'die', killer: 1 }).error, null);
    assert.equal(h.state.quota, null);
    const hidden = reduce(h.state, p[1].token, { t: 'say', general: 'nope', skill: 's', text: 't' }, h.ctx());
    assert.equal(hidden.events[0].msg.code, 'invalid_pick');
    p[n - 1].closed = true;
    p[n - 1] = h.connect(p[n - 1].token);

    // --- ended, again (all lock this time), reset, and one more start
    h.send(p[0], { t: 'end' });
    assert.equal(h.state.phase, 'ended');
    p[1].closed = true;
    p[1] = h.connect(p[1].token);
    h.send(p[0], { t: 'again' });
    h.submitRoles(p, [...layout].reverse());
    assert.equal(h.state.phase, 'draft');
    for (let i = 0; i < n; i += 1) {
      const list = [1, 2, 3].map((k) => `g2-s${i + 1}-pick${k}-x`);
      typed(i + 1, list);
      h.send(p[i], { t: 'candidates', list });
      h.send(p[i], { t: 'lock', main: list[1], backup: list[2] });
    }
    assert.equal(h.state.phase, 'play');
    h.send(p[n - 1], { t: 'deploy' });
    assert.equal(h.send(p[0], { t: 'die', killer: n }).error, null);
    h.send(p[0], { t: 'reset' });
    assert.equal(h.state.phase, 'lobby');
    assert.equal(h.state.size, n);
    h.send(p[0], { t: 'start' });
    h.submitRoles(p, layout);
    h.send(p[0], { t: 'reset' });

    for (const phase of ['lobby', 'identity', 'draft', 'play', 'ended']) {
      assert.ok((stats.byPhase[phase] ?? 0) >= 2 * n, `too few messages checked in ${phase}`);
    }
    assert.ok(stats.checked > 40 * n, `only ${stats.checked} messages checked`);
  });
}

test('every single-action successor of every walk state is leak-free for every viewer', () => {
  // A second, broader pass: at many points of a game, try every action from
  // every seat (most are rejected) and check whatever comes back.
  const probes = [
    { t: 'hello' },
    { t: 'sit', seat: 1, name: 'Z' },
    { t: 'leave' },
    { t: 'config', draftMinutes: 2 },
    { t: 'config', size: 8 },
    { t: 'config', size: 2 },
    { t: 'kick', seat: 3 },
    { t: 'start' },
    { t: 'identity', role: 'nei' },
    { t: 'candidates', list: ['probe-a-x', 'probe-b-x'] },
    { t: 'lock', main: 'probe-a-x', backup: 'probe-b-x' },
    { t: 'deploy' },
    { t: 'die', killer: null },
    { t: 'die', killer: 2 },
    { t: 'die', killer: 1 },
    { t: 'revive', seat: 3 },
    { t: 'revive', seat: 1 },
    { t: 'rotate', first: 1 },
    { t: 'rotate', first: 9 },
    { t: 'end' },
    { t: 'again' },
    { t: 'reset' },
  ];
  // The same sweep at 8 (checked table), at 5 with no zhu at all, and at 6
  // with two zhu (tables below 8 are not checked, so both get through).
  const layouts = [PASS_LAYOUT, NO_ZHU_5, TWO_ZHU_6];
  const stagesFor = (layout) => {
    const n = layout.length;
    return [
      (h) => h.seatAll(n),
      (h) => {
        const p = h.seatAll(n);
        h.send(p[0], { t: 'start' });
        for (let i = 0; i < n - 1; i += 1) h.send(p[i], { t: 'identity', role: layout[i] });
        return p;
      },
      (h) => {
        const p = h.toDraft(layout);
        for (let i = 0; i < n - 2; i += 1) h.send(p[i], { t: 'candidates', list: slugs(i + 1) });
        for (let i = 0; i < 3; i += 1) h.send(p[i], { t: 'lock', main: slugs(i + 1)[0], backup: slugs(i + 1)[1] });
        return p;
      },
      (h) => {
        const p = h.toPlay(layout);
        // seat 3 dies by seat 4's hand and brings on the backup
        const r = h.send(p[2], { t: 'die', killer: 4 });
        if (r.error) throw new Error(`die failed: ${r.error.code}`);
        return p;
      },
      (h) => {
        const p = h.toPlay(layout);
        h.send(p[0], { t: 'end' });
        return p;
      },
    ];
  };
  for (const layout of layouts) {
    const n = layout.length;
    let total = 0;
    for (const stage of stagesFor(layout)) {
      for (let actor = 0; actor <= n; actor += 1) {
        for (const probe of probes) {
          const h = new Harness();
          const p = stage(h);
          const extra = h.connect();
          const { stats, typed } = instrument(h);
          for (let i = 1; i <= n; i += 1) typed(i, slugs(i));
          if (actor < n) typed(actor + 1, ['probe-a-x', 'probe-b-x']);
          const who = actor < n ? p[actor] : extra;
          h.send(who, probe);
          // also the deadline, where relevant
          if (h.state.phase === 'draft') {
            h.now = h.state.deadline;
            h.tick();
          }
          // and a final look from everybody
          for (const c of [...p, extra]) {
            assertNoLeak(h.state, c.token, h.view(c), instrumentUniverse(n, actor), 'final view');
          }
          total += stats.checked;
        }
      }
    }
    assert.ok(total > 600, `size ${n}: only ${total} messages checked`);
  }
});

// Rebuilds the slug universe used in the broad pass for the final-view check.
function instrumentUniverse(n, actor) {
  const u = new Map();
  for (let i = 1; i <= n; i += 1) u.set(i, new Set(slugs(i)));
  if (actor < n) {
    u.get(actor + 1).add('probe-a-x');
    u.get(actor + 1).add('probe-b-x');
  }
  return u;
}
