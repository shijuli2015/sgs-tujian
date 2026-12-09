import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROLES, checkComposition, hasFourInRow, judge, fillTimeout, teamOf } from '../src/rules.js';

// Deterministic RNG from a list of floats (cycles).
const seq = (...xs) => {
  let i = 0;
  return () => xs[i++ % xs.length];
};

test('teamOf maps roles to teams', () => {
  assert.equal(teamOf('zhu'), 'A');
  assert.equal(teamOf('zhong'), 'A');
  assert.equal(teamOf('nei'), 'B');
  assert.equal(teamOf('fan'), 'B');
  assert.equal(teamOf('x'), null);
});

test('all 70 team layouts: exactly 8 are four-in-a-row', () => {
  const layouts = [];
  for (let mask = 0; mask < 256; mask += 1) {
    const teams = Array.from({ length: 8 }, (_, i) => ((mask >> i) & 1 ? 'A' : 'B'));
    if (teams.filter((t) => t === 'A').length === 4) layouts.push(teams);
  }
  assert.equal(layouts.length, 70);

  // The 8 split layouts are exactly the rotations of AAAABBBB.
  const expectedSplit = new Set();
  for (let r = 0; r < 8; r += 1) {
    const teams = Array.from({ length: 8 }, (_, i) => ((i - r + 8) % 8 < 4 ? 'A' : 'B'));
    expectedSplit.add(teams.join(''));
  }
  assert.equal(expectedSplit.size, 8);

  let split = 0;
  for (const teams of layouts) {
    const got = hasFourInRow(teams);
    assert.equal(got, expectedSplit.has(teams.join('')), `layout ${teams.join('')}`);
    if (got) split += 1;
  }
  assert.equal(split, 8);
});

test('four-in-a-row wraps around seat 8 -> seat 1', () => {
  assert.equal(hasFourInRow(['A', 'A', 'B', 'B', 'B', 'B', 'A', 'A']), true);
  assert.equal(hasFourInRow(['A', 'B', 'B', 'B', 'B', 'A', 'A', 'A']), true);
  assert.equal(hasFourInRow(['A', 'A', 'A', 'B', 'A', 'B', 'B', 'B']), false);
  assert.equal(hasFourInRow(['A', 'B', 'A', 'B', 'A', 'B', 'A', 'B']), false);
});

test('composition check', () => {
  const good = ['zhu', 'zhong', 'zhong', 'zhong', 'nei', 'fan', 'fan', 'fan'];
  assert.equal(checkComposition(good), true);
  assert.equal(checkComposition([...good].reverse()), true);
  assert.equal(checkComposition(['zhu', 'zhu', 'zhong', 'zhong', 'nei', 'fan', 'fan', 'fan']), false);
  assert.equal(checkComposition(['zhu', 'zhong', 'zhong', 'zhong', 'fan', 'fan', 'fan', 'fan']), false);
  assert.equal(checkComposition(['zhu', 'zhong', 'zhong', 'nei', 'nei', 'fan', 'fan', 'fan']), false);
  assert.equal(checkComposition(good.slice(0, 7)), false);
  assert.equal(checkComposition([...good, 'fan']), false);
  assert.equal(checkComposition(['zhu', 'zhong', 'zhong', 'zhong', 'nei', 'fan', 'fan', null]), false);
  assert.equal(checkComposition(['zhu', 'zhong', 'zhong', 'zhong', 'nei', 'fan', 'fan', 'toString']), false);
  assert.equal(checkComposition(null), false);
});

test('judge: invalid before split, split, pass', () => {
  assert.equal(judge(['zhu', 'zhong', 'zhong', 'zhong', 'nei', 'fan', 'fan', 'fan']), 'split');
  assert.equal(judge(['fan', 'fan', 'zhu', 'zhong', 'zhong', 'zhong', 'nei', 'fan']), 'split');
  assert.equal(judge(['zhu', 'fan', 'zhong', 'fan', 'zhong', 'nei', 'zhong', 'fan']), 'pass');
  assert.equal(judge(['zhu', 'zhong', 'zhong', 'fan', 'zhong', 'nei', 'fan', 'fan']), 'pass');
  // Wrong counts in a layout that would also be four-in-a-row: reported as invalid.
  assert.equal(judge(['zhu', 'zhu', 'zhong', 'zhong', 'nei', 'fan', 'fan', 'fan']), 'invalid');
});

/** Every assignment of the 4 roles to n seats. */
function* allRoleLayouts(n) {
  const total = 4 ** n;
  for (let code = 0; code < total; code += 1) {
    const roles = [];
    let c = code;
    for (let i = 0; i < n; i += 1) {
      roles.push(ROLES[c & 3]);
      c >>= 2;
    }
    yield roles;
  }
}

test('judge: tables of 2..7 are never checked - every one of the 4^N assignments passes', () => {
  for (let n = 2; n <= 7; n += 1) {
    let seen = 0;
    for (const roles of allRoleLayouts(n)) {
      assert.equal(judge(roles), 'pass', roles.join(','));
      seen += 1;
    }
    assert.equal(seen, 4 ** n);
  }
  assert.equal(judge(['fan', 'fan']), 'pass');
  assert.equal(judge(['zhu', 'zhu', 'zhu']), 'pass');
  assert.equal(judge(['zhu', 'zhong', 'zhong', 'zhong', 'nei', 'fan', 'fan']), 'pass');
});

test('judge at 8 is the original rule on all 4^8 assignments', () => {
  // Independent restatement of the fixed-8 rules.
  const reference = (roles) => {
    const n = (r) => roles.filter((x) => x === r).length;
    if (n('zhu') !== 1 || n('zhong') !== 3 || n('nei') !== 1 || n('fan') !== 3) return 'invalid';
    const team = roles.map((r) => (r === 'zhu' || r === 'zhong' ? 'A' : 'B')).join('');
    const ring = team + team.slice(0, 3);
    return ring.includes('AAAA') || ring.includes('BBBB') ? 'split' : 'pass';
  };
  const tally = { invalid: 0, split: 0, pass: 0 };
  for (const roles of allRoleLayouts(8)) {
    const got = judge(roles);
    assert.equal(got, reference(roles), roles.join(','));
    tally[got] += 1;
  }
  // 8 seats for zhu x 7 for nei x C(6,3) = 20 ways to place the zhong = 1120
  // valid; 8 split team layouts x 4 zhu seats x 4 nei seats = 128 are split.
  assert.deepEqual(tally, { invalid: 4 ** 8 - 1120, split: 128, pass: 992 });
});

test('fillTimeout: nothing chosen, enough candidates', () => {
  const r = fillTimeout({ candidates: ['a', 'b', 'c'], main: null, backup: null }, seq(0, 0));
  assert.deepEqual(r, { main: 'a', backup: 'b' });
  const r2 = fillTimeout({ candidates: ['a', 'b', 'c'], main: null, backup: null }, seq(0.99, 0.99));
  assert.deepEqual(r2, { main: 'c', backup: 'b' });
});

test('fillTimeout: keeps an existing choice and fills the other from the rest', () => {
  const r = fillTimeout({ candidates: ['a', 'b', 'c'], main: 'b', backup: null }, seq(0));
  assert.deepEqual(r, { main: 'b', backup: 'a' });
  const r2 = fillTimeout({ candidates: ['a', 'b', 'c'], main: null, backup: 'a' }, seq(0));
  assert.deepEqual(r2, { main: 'b', backup: 'a' });
  const r3 = fillTimeout({ candidates: ['a', 'b', 'c'], main: 'c', backup: 'a' }, seq(0));
  assert.deepEqual(r3, { main: 'c', backup: 'a' });
});

test('fillTimeout: not enough candidates leaves null', () => {
  assert.deepEqual(fillTimeout({ candidates: [], main: null, backup: null }, seq(0.5)), {
    main: null,
    backup: null,
  });
  assert.deepEqual(fillTimeout({ candidates: ['a'], main: null, backup: null }, seq(0.5)), {
    main: 'a',
    backup: null,
  });
  assert.deepEqual(fillTimeout({ candidates: ['a'], main: 'a', backup: null }, seq(0.5)), {
    main: 'a',
    backup: null,
  });
  assert.deepEqual(fillTimeout({ candidates: ['a'], main: null, backup: 'a' }, seq(0.5)), {
    main: null,
    backup: 'a',
  });
});

test('fillTimeout: never duplicates and always draws from the candidates', () => {
  const cands = ['a', 'b', 'c', 'd', 'e'];
  for (let i = 0; i < 500; i += 1) {
    const r = fillTimeout({ candidates: cands, main: null, backup: null }, Math.random);
    assert.ok(cands.includes(r.main));
    assert.ok(cands.includes(r.backup));
    assert.notEqual(r.main, r.backup);
  }
  // A misbehaving RNG that returns 1 must not index out of range.
  const r = fillTimeout({ candidates: ['a', 'b'], main: null, backup: null }, () => 1);
  assert.deepEqual(r, { main: 'b', backup: 'a' });
});

test('fillTimeout does not mutate its input', () => {
  const pick = { candidates: ['a', 'b', 'c'], main: null, backup: null };
  fillTimeout(pick, seq(0));
  assert.deepEqual(pick, { candidates: ['a', 'b', 'c'], main: null, backup: null });
});
