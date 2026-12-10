// Deaths during play: `die {killer}` and the host's `revive {seat}`.
//
// The backup comes on by itself when the seat has an unused one and (at a
// table of 8) its team still has quota; otherwise the seat is out. The dead
// seat's role becomes public, and the killer's too when there is one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, PASS_LAYOUT, SMALL_LAYOUTS, slugs } from './helpers.js';
import { migrateRoom, viewFor, reduce } from '../src/machine.js';

const errCode = (r) => (r.error ? r.error.code : null);
const lastOf = (conn, t) => conn.inbox.filter((m) => m.t === t).at(-1);
// PASS_LAYOUT: seats 1 zhu, 2 fan, 3 zhong, 4 fan, 5 zhong, 6 nei, 7 zhong, 8 fan

test('die with a killer: backup comes on, both roles become public, everyone is told', () => {
  const h = new Harness();
  const p = h.toPlay();
  const watcher = h.connect();
  const r = h.send(p[2], { t: 'die', killer: 6 }); // seat 3 (zhong) killed by seat 6 (nei)
  assert.equal(errCode(r), null);
  for (const c of [...p, watcher]) {
    assert.deepEqual(lastOf(c, 'notice'), {
      t: 'notice',
      kind: 'death',
      seat: 3,
      killer: 6,
      out: false,
      deployed: true,
    });
    const v = h.view(c);
    assert.equal(v.seats[2].role, 'zhong');
    assert.equal(v.seats[5].role, 'nei');
    assert.equal(v.seats[2].mainDead, true);
    assert.equal(v.seats[2].deployed, true);
    assert.equal(v.seats[2].out, false);
    assert.equal(v.seats[2].main, slugs(3)[0]);
    assert.equal(v.seats[2].backup, slugs(3)[1]); // the backup is public now
    assert.equal(v.seats[5].mainDead, false);
    assert.equal(v.seats[5].backup, c === p[5] ? slugs(6)[1] : null); // the killer's backup stays secret
    // nobody else was revealed: seat 1 is the public zhu, the rest stay hidden
    v.seats.forEach((s, j) => {
      const own = c !== watcher && p.indexOf(c) === j;
      if (j !== 0 && j !== 2 && j !== 5 && !own) assert.equal(s.role, null, `seat ${j + 1}`);
    });
  }
  assert.deepEqual(h.state.quota, { zhu: 1, fan: 2 });
});

test('die without a killer reveals only the dead seat; naming yourself is the same', () => {
  for (const killer of [null, 4]) {
    const h = new Harness();
    const p = h.toPlay();
    assert.equal(errCode(h.send(p[3], { t: 'die', killer })), null); // seat 4 (fan)
    assert.equal(lastOf(p[0], 'notice').killer, null);
    assert.deepEqual(h.state.seats.map((x) => x.revealed), [false, false, false, true, false, false, false, false]);
    for (const c of p) {
      const v = h.view(c);
      assert.equal(v.seats[3].role, 'fan');
      v.seats.forEach((s, j) => {
        if (j !== 0 && j !== 3 && p.indexOf(c) !== j) assert.equal(s.role, null, `seat ${j + 1}`);
      });
      assert.equal(v.seats[3].mainDead, true);
      assert.equal(v.seats[3].backup, slugs(4)[1]);
    }
  }
});

test('quota at 8: each team brings on two backups, the third death of a team is out', () => {
  const h = new Harness();
  const p = h.toPlay();
  assert.deepEqual(h.state.quota, { zhu: 2, fan: 2 });
  assert.equal(errCode(h.send(p[1], { t: 'die', killer: null })), null);
  assert.equal(errCode(h.send(p[3], { t: 'die', killer: null })), null);
  assert.deepEqual(h.state.quota, { zhu: 2, fan: 0 });
  // third fan-side death: has an unused backup, but no quota -> out, backup stays secret
  assert.equal(errCode(h.send(p[5], { t: 'die', killer: null })), null);
  assert.deepEqual(lastOf(p[0], 'notice'), { t: 'notice', kind: 'death', seat: 6, killer: null, out: true, deployed: false });
  assert.equal(h.state.seats[5].out, true);
  assert.equal(h.state.seats[5].deployed, false);
  assert.equal(h.state.seats[5].mainDead, false);
  assert.equal(h.view(p[0]).seats[5].backup, null);
  assert.deepEqual(h.state.quota, { zhu: 2, fan: 0 });
  // the other team is not affected
  assert.equal(errCode(h.send(p[0], { t: 'die', killer: null })), null);
  assert.equal(h.state.seats[0].deployed, true);
  assert.deepEqual(h.state.quota, { zhu: 1, fan: 0 });
  // a second death of the same seat is the backup dying: out, no quota used
  assert.equal(errCode(h.send(p[0], { t: 'die', killer: null })), null);
  assert.equal(h.state.seats[0].out, true);
  assert.deepEqual(h.state.quota, { zhu: 1, fan: 0 });
});

test('quota is public: everyone, seated or not, sees both teams\' counts', () => {
  const h = new Harness();
  const p = h.toPlay();
  const watcher = h.connect();
  h.send(p[1], { t: 'die', killer: null }); // fan side: 1 left
  for (const c of [...p, watcher]) {
    assert.deepEqual(h.view(c).quota, { zhu: 2, fan: 1 });
    assert.equal(JSON.stringify(c.inbox).includes('"revealed"'), false);
  }
  h.send(p[0], { t: 'die', killer: 2 });
  for (const c of [...p, watcher]) assert.deepEqual(h.view(c).quota, { zhu: 1, fan: 1 });
});

test('small tables have no quota: everybody with a backup brings it on', () => {
  for (const n of [2, 3, 7]) {
    const h = new Harness();
    const p = h.toPlay(SMALL_LAYOUTS[n]);
    assert.equal(h.state.quota, null);
    for (const c of p) {
      assert.equal(errCode(h.send(c, { t: 'die', killer: null })), null);
      assert.equal(lastOf(c, 'notice').deployed, true);
    }
    assert.ok(h.state.seats.every((x) => x.deployed && x.mainDead && !x.out));
    assert.equal(h.state.quota, null);
    for (const c of p) assert.equal(h.view(c).quota, null);
    // the old `deploy` still works below 8, and a later death is then out
    const h2 = new Harness();
    const p2 = h2.toPlay(SMALL_LAYOUTS[n]);
    assert.equal(errCode(h2.send(p2[0], { t: 'deploy' })), null);
    assert.equal(h2.state.seats[0].mainDead, false);
    assert.equal(errCode(h2.send(p2[0], { t: 'die', killer: 2 })), null);
    assert.equal(h2.state.seats[0].out, true);
    assert.equal(errCode(h2.send(p2[0], { t: 'deploy' })), 'is_out');
  }
});

test('the old `deploy` is refused at a table of 8', () => {
  const h = new Harness();
  const p = h.toPlay();
  const before = h.state;
  const r = h.send(p[5], { t: 'deploy' });
  assert.equal(errCode(r), 'use_die');
  assert.match(r.error.msg, /阵亡/);
  assert.equal(h.state, before);
});

test('a seat without a backup is out at once', () => {
  const h = new Harness();
  const p = h.toDraft();
  h.now = h.state.deadline;
  h.tick(); // nobody typed anything: no main, no backup
  assert.equal(errCode(h.send(p[3], { t: 'die', killer: 1 })), null);
  assert.equal(h.state.seats[3].out, true);
  assert.equal(h.state.seats[3].deployed, false);
  assert.deepEqual(h.state.quota, { zhu: 2, fan: 2 });
  assert.equal(h.view(p[6]).seats[3].role, 'fan'); // killed by seat 1: revealed
  assert.equal(h.view(p[6]).seats[3].out, true);
});

test('die: refused requests change nothing and reveal nothing', () => {
  const h = new Harness();
  const p = h.toPlay();
  const watcher = h.connect();
  h.send(p[7], { t: 'die', killer: null });
  h.send(p[7], { t: 'die', killer: null }); // seat 8 is out now
  const before = h.state;
  const snapshot = JSON.stringify(before);
  assert.equal(errCode(h.send(p[7], { t: 'die', killer: null })), 'is_out'); // cannot die again
  assert.equal(errCode(h.send(p[7], { t: 'die', killer: 3 })), 'is_out');
  assert.equal(errCode(h.send(p[2], { t: 'die', killer: 8 })), 'bad_request'); // killer is out
  assert.equal(errCode(h.send(p[2], { t: 'die', killer: 9 })), 'bad_request');
  assert.equal(errCode(h.send(p[2], { t: 'die', killer: 0 })), 'bad_request');
  assert.equal(errCode(h.send(p[2], { t: 'die', killer: '4' })), 'bad_request');
  assert.equal(errCode(h.send(p[2], { t: 'die', killer: 1.5 })), 'bad_request');
  assert.equal(errCode(h.send(p[2], { t: 'die' })), 'bad_request'); // killer must be given, null or a seat
  assert.equal(errCode(h.send(watcher, { t: 'die', killer: null })), 'not_seated');
  assert.equal(h.state, before);
  assert.equal(JSON.stringify(h.state), snapshot);
  assert.deepEqual(h.state.seats.map((x) => x.revealed), [false, false, false, false, false, false, false, true]);
});

test('die and revive only during play', () => {
  const stages = {
    lobby: (h) => h.seatEight(),
    identity: (h) => {
      const p = h.seatEight();
      h.send(p[0], { t: 'start' });
      return p;
    },
    draft: (h) => h.toDraft(),
    ended: (h) => {
      const p = h.toPlay();
      h.send(p[1], { t: 'die', killer: 3 });
      h.send(p[0], { t: 'end' });
      return p;
    },
  };
  for (const [phase, stage] of Object.entries(stages)) {
    const h = new Harness();
    const p = stage(h);
    assert.equal(h.state.phase, phase);
    assert.equal(errCode(h.send(p[1], { t: 'die', killer: null })), 'wrong_phase', phase);
    assert.equal(errCode(h.send(p[0], { t: 'revive', seat: 2 })), 'wrong_phase', phase);
  }
});

test('an out seat still watches, and its public general may still speak', () => {
  const h = new Harness();
  const p = h.toPlay();
  h.send(p[4], { t: 'die', killer: null });
  h.send(p[4], { t: 'die', killer: null });
  assert.equal(h.state.seats[4].out, true);
  const v = h.view(p[4]);
  assert.equal(v.you.seat, 5);
  assert.equal(v.you.role, 'zhong');
  assert.equal(v.seats[4].out, true);
  h.send(p[0], { t: 'die', killer: 2 });
  assert.equal(p[4].inbox.at(-1).kind, 'death'); // still receives what happens
  assert.equal(h.view(p[4]).seats[1].role, 'fan');
  // the death line is sent as `say` just before `die`; a late one is not refused either
  const said = reduce(h.state, p[4].token, { t: 'say', general: slugs(5)[1], skill: '阵亡', text: '…' }, h.ctx());
  assert.equal(said.events[0].msg.t, 'said');
});

test('revive: host undoes the latest death, quota comes back, revealed stays', () => {
  const h = new Harness();
  const p = h.toPlay();
  h.send(p[1], { t: 'die', killer: 3 }); // seat 2 (fan) by seat 3: backup on, fan 1
  h.send(p[1], { t: 'die', killer: null }); // seat 2 again: out
  assert.deepEqual(h.state.quota, { zhu: 2, fan: 1 });

  assert.equal(errCode(h.send(p[1], { t: 'revive', seat: 2 })), 'not_host');
  assert.equal(errCode(h.send(p[0], { t: 'revive', seat: 9 })), 'bad_request');
  assert.equal(errCode(h.send(p[0], { t: 'revive' })), 'bad_request');
  assert.equal(errCode(h.send(p[0], { t: 'revive', seat: 5 })), 'no_death');

  // first undo: no longer out, the backup is still on
  assert.equal(errCode(h.send(p[0], { t: 'revive', seat: 2 })), null);
  let v = h.view(p[6]);
  assert.equal(v.seats[1].out, false);
  assert.equal(v.seats[1].mainDead, true);
  assert.equal(v.seats[1].deployed, true);
  assert.deepEqual(h.state.quota, { zhu: 2, fan: 1 });

  // second undo: the main general is back, the backup is hidden again, quota + 1
  assert.equal(errCode(h.send(p[0], { t: 'revive', seat: 2 })), null);
  v = h.view(p[6]);
  assert.equal(v.seats[1].mainDead, false);
  assert.equal(v.seats[1].deployed, false);
  assert.equal(v.seats[1].backup, null);
  assert.deepEqual(h.state.quota, { zhu: 2, fan: 2 });
  assert.equal(v.seats[1].role, 'fan'); // what was seen stays seen
  assert.equal(v.seats[2].role, 'zhong');

  // nothing left to undo
  assert.equal(errCode(h.send(p[0], { t: 'revive', seat: 2 })), 'no_death');
  // and the seat can die again
  assert.equal(errCode(h.send(p[1], { t: 'die', killer: null })), null);
  assert.equal(h.state.seats[1].deployed, true);

  // below 8 there is no quota to give back
  const h3 = new Harness();
  const p3 = h3.toPlay(SMALL_LAYOUTS[3]);
  h3.send(p3[2], { t: 'die', killer: 1 });
  assert.equal(errCode(h3.send(p3[0], { t: 'revive', seat: 3 })), null);
  assert.equal(h3.state.quota, null);
  assert.equal(h3.state.seats[2].deployed, false);
  assert.equal(h3.view(p3[1]).seats[2].role, SMALL_LAYOUTS[3][2]);
});

test('again and reset clear deaths, reveals and the quota', () => {
  for (const how of ['again', 'reset']) {
    const h = new Harness();
    const p = h.toPlay();
    h.send(p[1], { t: 'die', killer: 3 });
    h.send(p[3], { t: 'die', killer: 5 });
    h.send(p[5], { t: 'die', killer: 7 });
    assert.deepEqual(h.state.quota, { zhu: 2, fan: 0 });
    if (how === 'again') {
      h.send(p[0], { t: 'end' });
      assert.equal(errCode(h.send(p[0], { t: 'again' })), null);
    } else {
      assert.equal(errCode(h.send(p[0], { t: 'reset' })), null);
      assert.equal(errCode(h.send(p[0], { t: 'start' })), null);
    }
    assert.equal(h.state.phase, 'identity');
    assert.deepEqual(h.state.quota, { zhu: 2, fan: 2 });
    for (const x of h.state.seats) {
      assert.equal(x.mainDead, false);
      assert.equal(x.out, false);
      assert.equal(x.revealed, false);
      assert.equal(x.deployed, false);
    }
    // a new game: last game's reveals do not carry over
    h.submitRoles(p, PASS_LAYOUT);
    p.forEach((c, i) => {
      h.send(c, { t: 'candidates', list: slugs(i + 1) });
      h.send(c, { t: 'lock', main: slugs(i + 1)[0], backup: slugs(i + 1)[1] });
    });
    assert.equal(h.state.phase, 'play');
    const v = h.view(p[0]);
    assert.deepEqual(v.quota, { zhu: 2, fan: 2 });
    v.seats.forEach((s, j) => {
      assert.equal(s.role, j === 0 ? 'zhu' : null);
      assert.equal(s.mainDead, false);
      assert.equal(s.out, false);
    });
  }
});

test('a changed table size gets the matching quota', () => {
  const h = new Harness();
  const a = h.connect();
  h.send(a, { t: 'sit', seat: 1, name: 'A' });
  assert.deepEqual(h.state.quota, { zhu: 2, fan: 2 });
  h.send(a, { t: 'config', size: 5 });
  assert.equal(h.state.quota, null);
  h.send(a, { t: 'config', size: 8 });
  assert.deepEqual(h.state.quota, { zhu: 2, fan: 2 });
});

test('rooms stored before deaths were tracked get defaults', () => {
  const h = new Harness();
  const p = h.toPlay();
  const legacy = structuredClone(h.state);
  delete legacy.quota;
  for (const x of legacy.seats) {
    delete x.mainDead;
    delete x.out;
    delete x.revealed;
  }
  legacy.seats[2].deployed = true; // a backup brought on under the old rules
  const migrated = migrateRoom(legacy);
  assert.deepEqual(migrated.quota, { zhu: 2, fan: 2 });
  for (const x of migrated.seats) {
    assert.equal(x.mainDead, false);
    assert.equal(x.out, false);
    assert.equal(x.revealed, false);
  }
  assert.equal(migrated.seats[2].deployed, true);
  assert.equal(migrateRoom(migrated), migrated);
  assert.equal(migrateRoom(h.state), h.state);

  // the machine copes with the unmigrated object as well
  const v = viewFor(legacy, p[1].token, { now: h.now, connected: new Set() });
  assert.deepEqual(v.quota, { zhu: 2, fan: 2 });
  assert.equal(v.seats[2].mainDead, false);
  assert.equal(v.seats[2].out, false);
  const r = reduce(legacy, p[2].token, { t: 'die', killer: 1 }, h.ctx());
  assert.equal(r.changed, true);
  assert.equal(r.state.seats[2].out, true); // its backup was already on
  assert.deepEqual(r.state.quota, { zhu: 2, fan: 2 });

  // an old small room
  const hs = new Harness();
  hs.toPlay(SMALL_LAYOUTS[4]);
  const small = structuredClone(hs.state);
  delete small.quota;
  assert.equal(migrateRoom(small).quota, null);
});
