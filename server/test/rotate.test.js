// `rotate {first}`: the host turns the table so that another seat becomes
// seat 1 (the "random first seat" house rule). Everything a seat holds moves
// with the player; neighbours and their clockwise order never change.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, PASS_LAYOUT, SPLIT_LAYOUT, SMALL_LAYOUTS, slugs } from './helpers.js';
import { judge } from '../src/rules.js';

const errCode = (r) => (r.error ? r.error.code : null);
const lastOf = (conn, t) => conn.inbox.filter((m) => m.t === t).at(-1);
/** New number of old seat `o` after old seat `from` became seat 1. */
const moved = (o, from, n) => ((o - from + n) % n) + 1;

/** What a view should look like after the turn, computed from the view before it. */
function turnView(v, from) {
  const n = v.seats.length;
  const seats = v.seats.map((_, i) => ({ ...v.seats[(i + from - 1) % n], seat: i + 1 }));
  return {
    ...v,
    hostSeat: v.hostSeat === null ? null : moved(v.hostSeat, from, n),
    you: { ...v.you, seat: v.you.seat === null ? null : moved(v.you.seat, from, n) },
    seats,
  };
}

test('rotate: seat k becomes 1, all per-seat data moves, neighbours are kept', () => {
  const h = new Harness();
  const p = h.toPlay();
  const watcher = h.connect();
  h.send(p[2], { t: 'die', killer: 6 }); // seat 3 dies by seat 6: both revealed, zhu quota 1
  h.send(p[7], { t: 'die', killer: null });
  h.send(p[7], { t: 'die', killer: null }); // seat 8 is out
  const beforeState = structuredClone(h.state);
  const before = [...p, watcher].map((c) => h.view(c));

  assert.equal(errCode(h.send(p[0], { t: 'rotate', first: 4 })), null);
  for (const c of [...p, watcher]) {
    assert.deepEqual(lastOf(c, 'notice'), { t: 'notice', kind: 'rotate', from: 4, random: false });
  }
  // the stored seats are the same objects' contents, turned by three
  for (let i = 0; i < 8; i += 1) assert.deepEqual(h.state.seats[i], beforeState.seats[(i + 3) % 8]);
  assert.equal(h.state.hostToken, beforeState.hostToken);
  assert.deepEqual(h.state.quota, beforeState.quota);
  assert.equal(h.state.phase, 'play');

  // every viewer's view is the old one with the seats turned and renumbered:
  // nothing more is visible than before, nothing less
  [...p, watcher].forEach((c, i) => assert.deepEqual(h.view(c), turnView(before[i], 4), `viewer ${i + 1}`));

  // spot checks in plain words
  const v = h.view(p[3]); // old seat 4 is seat 1 now
  assert.equal(v.you.seat, 1);
  assert.equal(v.you.role, PASS_LAYOUT[3]);
  assert.equal(v.you.main, slugs(4)[0]);
  assert.equal(v.hostSeat, 6); // old seat 1
  assert.equal(h.view(p[0]).you.isHost, true);
  assert.equal(v.seats[7].name, 'P3'); // old seat 3 sits at 8
  assert.equal(v.seats[7].mainDead, true);
  assert.equal(v.seats[7].role, 'zhong');
  assert.equal(v.seats[2].role, 'nei'); // the killer, old seat 6
  assert.equal(v.seats[4].out, true); // old seat 8
  assert.deepEqual(
    v.seats.map((s) => s.name),
    ['P4', 'P5', 'P6', 'P7', 'P8', 'P1', 'P2', 'P3'],
  );

  // the game goes on under the new numbers: a killer is named by the new number
  assert.equal(errCode(h.send(p[4], { t: 'die', killer: 6 })), null); // old seat 5 killed by old seat 1
  assert.deepEqual(lastOf(watcher, 'notice'), { t: 'notice', kind: 'death', seat: 2, killer: 6, out: false, deployed: true });
  assert.equal(h.state.seats[5].revealed, true);
  assert.equal(errCode(h.send(p[1], { t: 'die', killer: 5 })), 'bad_request'); // new seat 5 is the out one
  // host powers followed the host
  assert.equal(errCode(h.send(p[3], { t: 'revive', seat: 5 })), 'not_host');
  assert.equal(errCode(h.send(p[0], { t: 'revive', seat: 5 })), null);
  assert.equal(h.state.seats[4].out, false);
  // a voice line carries the new seat number
  const said = h.send(p[3], { t: 'say', general: slugs(4)[0], skill: 's', text: 't' });
  assert.equal(said.events[0].msg.seat, 1);
});

test('rotate: first 1 is a silent no-op; bad shapes, non-host and ended are refused', () => {
  const h = new Harness();
  const p = h.toPlay();
  const watcher = h.connect();
  const before = h.state;
  const noop = h.send(p[0], { t: 'rotate', first: 1 });
  assert.equal(errCode(noop), null);
  assert.equal(noop.changed, false);
  assert.deepEqual(noop.events, []);
  for (const bad of [0, 9, 2.5, '3', undefined, true]) {
    assert.equal(errCode(h.send(p[0], { t: 'rotate', first: bad })), 'bad_request', String(bad));
  }
  assert.equal(errCode(h.send(p[1], { t: 'rotate', first: 3 })), 'not_host');
  assert.equal(errCode(h.send(p[1], { t: 'rotate', first: null })), 'not_host');
  assert.equal(errCode(h.send(watcher, { t: 'rotate', first: 3 })), 'not_host');
  assert.equal(h.state, before);
  h.send(p[0], { t: 'end' });
  assert.equal(errCode(h.send(p[0], { t: 'rotate', first: 3 })), 'wrong_phase');
  assert.equal(errCode(h.send(p[0], { t: 'rotate', first: null })), 'wrong_phase');
});

test('rotate works in lobby, identity, draft and play, and the game carries on', () => {
  const stages = {
    lobby: (h) => h.seatEight(),
    identity: (h) => {
      const p = h.seatEight();
      h.send(p[0], { t: 'start' });
      for (let i = 0; i < 5; i += 1) h.send(p[i], { t: 'identity', role: PASS_LAYOUT[i] });
      return p;
    },
    draft: (h) => {
      const p = h.toDraft();
      for (let i = 0; i < 6; i += 1) h.send(p[i], { t: 'candidates', list: slugs(i + 1) });
      for (let i = 0; i < 3; i += 1) h.send(p[i], { t: 'lock', main: slugs(i + 1)[0], backup: slugs(i + 1)[1] });
      return p;
    },
    play: (h) => h.toPlay(),
  };
  for (const [phase, stage] of Object.entries(stages)) {
    const h = new Harness();
    const p = stage(h);
    assert.equal(h.state.phase, phase);
    const before = p.map((c) => h.view(c));
    const deadline = h.state.deadline;
    assert.equal(errCode(h.send(p[0], { t: 'rotate', first: 6 })), null, phase);
    p.forEach((c, i) => assert.deepEqual(h.view(c), turnView(before[i], 6), `${phase}, viewer ${i + 1}`));
    assert.equal(h.state.phase, phase);
    assert.equal(h.state.deadline, deadline);
    assert.deepEqual(h.view(p[5]).you.candidates, before[5].you.candidates);
    assert.equal(h.view(p[5]).you.seat, 1);
  }

  // identity: the remaining players submit after the turn and the verdict is what it would have been
  const h = new Harness();
  const p = stages.identity(h);
  h.send(p[0], { t: 'rotate', first: 3 });
  for (let i = 5; i < 8; i += 1) assert.equal(errCode(h.send(p[i], { t: 'identity', role: PASS_LAYOUT[i] })), null);
  assert.equal(h.state.lastVerdict, 'pass');
  assert.equal(h.state.phase, 'draft');
  assert.equal(h.view(p[1]).seats[6].role, 'zhu'); // old seat 1 is seat 7 now, public as the zhu

  // draft: the deadline fill and locking still work for the moved seats
  const h2 = new Harness();
  const p2 = stages.draft(h2);
  h2.send(p2[0], { t: 'rotate', first: 8 });
  assert.equal(errCode(h2.send(p2[3], { t: 'lock', main: slugs(4)[0], backup: slugs(4)[1] })), null);
  h2.now = h2.state.deadline;
  h2.tick();
  assert.equal(h2.state.phase, 'play');
  assert.equal(h2.view(p2[0]).seats[1].main, slugs(1)[0]); // old seat 1 at seat 2
  assert.equal(h2.view(p2[0]).seats[4].main, slugs(4)[0]); // old seat 4 at seat 5
});

test('rotate in the lobby: empty seats turn too, and an empty seat may be named', () => {
  const h = new Harness();
  const a = h.connect();
  const b = h.connect();
  const c = h.connect();
  h.send(a, { t: 'sit', seat: 2, name: 'A' });
  h.send(b, { t: 'sit', seat: 3, name: 'B' });
  h.send(c, { t: 'sit', seat: 7, name: 'C' });
  assert.equal(errCode(h.send(a, { t: 'rotate', first: 3 })), null);
  assert.deepEqual(h.view(c).seats.map((s) => s.name), ['B', null, null, null, 'C', null, null, 'A']);
  assert.equal(h.view(a).hostSeat, 8);
  assert.equal(h.view(a).you.seat, 8);
  assert.equal(errCode(h.send(a, { t: 'rotate', first: 2 })), null); // an empty seat
  assert.deepEqual(h.view(c).seats.map((s) => s.name), [null, null, null, 'C', null, null, 'A', 'B']);
  // sitting and leaving still work on the new numbers
  assert.equal(errCode(h.send(b, { t: 'sit', seat: 1, name: 'B' })), null);
  assert.equal(errCode(h.send(c, { t: 'sit', seat: 7, name: 'C' })), 'seat_taken');
});

test('rotate with first null: the server draws, only among occupied seats', () => {
  const h = new Harness();
  const a = h.connect();
  const b = h.connect();
  const c = h.connect();
  h.send(a, { t: 'sit', seat: 2, name: 'A' });
  h.send(b, { t: 'sit', seat: 5, name: 'B' });
  h.send(c, { t: 'sit', seat: 8, name: 'C' });
  // rng value -> which of the occupied seats [2, 5, 8] is drawn
  for (const [value, name] of [[0, 'A'], [0.3333, 'A'], [0.34, 'B'], [0.66, 'B'], [0.67, 'C'], [0.999999, 'C']]) {
    const hh = new Harness();
    hh.state = structuredClone(h.state);
    hh.conns = h.conns.map((x) => ({ ...x, inbox: [] }));
    hh.rng = () => value;
    const r = hh.send(hh.conns[0], { t: 'rotate', first: null });
    assert.equal(errCode(r), null);
    assert.equal(hh.state.seats[0].name, name, `rng ${value}`);
    const note = lastOf(hh.conns[1], 'notice');
    assert.equal(note.kind, 'rotate');
    assert.equal(note.random, true);
    assert.equal(note.from, { A: 2, B: 5, C: 8 }[name]);
  }
  // over many draws every occupied seat comes up and an empty one never does
  const seen = new Set();
  let state = h.state;
  for (let i = 0; i < 200; i += 1) {
    const hh = new Harness();
    hh.state = state;
    hh.conns = h.conns.map((x) => ({ ...x, inbox: [] }));
    let seed = i * 7919 + 1;
    hh.rng = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x80000000;
    };
    hh.send(hh.conns[0], { t: 'rotate', first: null });
    assert.notEqual(hh.state.seats[0], null);
    seen.add(hh.state.seats[0].name);
    state = hh.state;
  }
  assert.deepEqual([...seen].sort(), ['A', 'B', 'C']);

  // a draw that lands on seat 1 changes no seat but is still announced
  const h1 = new Harness();
  const p = h1.toPlay(SMALL_LAYOUTS[3]);
  h1.rng = () => 0;
  const seats = JSON.stringify(h1.state.seats);
  assert.equal(errCode(h1.send(p[0], { t: 'rotate', first: null })), null);
  assert.equal(JSON.stringify(h1.state.seats), seats);
  assert.deepEqual(lastOf(p[2], 'notice'), { t: 'notice', kind: 'rotate', from: 1, random: true });
});

test('rotate at small tables wraps at the table size', () => {
  for (const n of [2, 3, 5, 7]) {
    const h = new Harness();
    const p = h.toPlay(SMALL_LAYOUTS[n]);
    assert.equal(errCode(h.send(p[0], { t: 'rotate', first: n + 1 })), 'bad_request');
    assert.equal(errCode(h.send(p[0], { t: 'rotate', first: n })), null);
    const names = h.view(p[0]).seats.map((s) => s.name);
    assert.deepEqual(names, [`P${n}`, ...Array.from({ length: n - 1 }, (_, i) => `P${i + 1}`)]);
    assert.equal(h.view(p[0]).seats.length, n);
    assert.equal(h.view(p[0]).hostSeat, 2);
  }
});

test('the verdict at 8 does not depend on which seat is numbered 1', () => {
  const ROLES = ['zhu', 'zhong', 'nei', 'fan'];
  const counts = { invalid: 0, split: 0, pass: 0 };
  const layout = new Array(8);
  for (let code = 0; code < 4 ** 8; code += 1) {
    let c = code;
    for (let i = 0; i < 8; i += 1) {
      layout[i] = ROLES[c & 3];
      c >>= 2;
    }
    const verdict = judge(layout);
    counts[verdict] += 1;
    if (verdict === 'invalid') continue; // the head count ignores order altogether
    for (let k = 1; k < 8; k += 1) {
      const turned = layout.map((_, i) => layout[(i + k) % 8]);
      assert.equal(judge(turned), verdict, `${layout.join(',')} turned by ${k}`);
    }
  }
  assert.deepEqual(counts, { invalid: 65536 - 1120, split: 128, pass: 992 });
  for (let k = 0; k < 8; k += 1) {
    assert.equal(judge(SPLIT_LAYOUT.map((_, i) => SPLIT_LAYOUT[(i + k) % 8])), 'split');
    assert.equal(judge(PASS_LAYOUT.map((_, i) => PASS_LAYOUT[(i + k) % 8])), 'pass');
  }
});
