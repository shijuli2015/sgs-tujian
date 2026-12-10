import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoom, reduce } from '../src/machine.js';

// Builds a room in the play phase by driving the real reducer.
function playRoom() {
  let n = 0;
  const ctx = () => ({ now: 1_765_300_000_000, rng: () => 0.5, newToken: () => `tok-${(n += 1)}`, minuteMs: 60000 });
  let state = createRoom('TEST', ctx().now);
  const tokens = [];
  const step = (token, msg) => {
    const r = reduce(state, token, msg, ctx());
    if (r.changed) state = r.state;
    return r;
  };
  for (let i = 0; i < 8; i += 1) {
    tokens.push(step(null, { t: 'hello' }).token);
    step(tokens[i], { t: 'sit', seat: i + 1, name: `p${i + 1}` });
  }
  step(tokens[0], { t: 'start' });
  const roles = ['zhu', 'fan', 'zhong', 'fan', 'zhong', 'nei', 'zhong', 'fan'];
  roles.forEach((role, i) => step(tokens[i], { t: 'identity', role }));
  for (let i = 0; i < 8; i += 1) {
    step(tokens[i], { t: 'candidates', list: [`m${i}`, `b${i}`, `x${i}`] });
    step(tokens[i], { t: 'lock', main: `m${i}`, backup: `b${i}` });
  }
  assert.equal(state.phase, 'play');
  return { step, tokens, get state() { return state; } };
}

test('say: own main general is relayed to all and changes nothing', () => {
  const room = playRoom();
  const before = JSON.stringify(room.state);
  const r = room.step(room.tokens[2], { t: 'say', general: 'm2', skill: '突袭', text: '没想到吧？' });
  assert.equal(r.changed, false);
  assert.deepEqual(r.events, [
    { to: 'all', msg: { t: 'said', seat: 3, general: 'm2', skill: '突袭', text: '没想到吧？' } },
  ]);
  assert.equal(JSON.stringify(room.state), before);
});

test('say: hidden backup is refused until deployed, then allowed', () => {
  const room = playRoom();
  let r = room.step(room.tokens[2], { t: 'say', general: 'b2', skill: 's', text: 't' });
  assert.equal(r.events[0].msg.code, 'invalid_pick');
  assert.equal(r.events[0].to, 'self');
  room.step(room.tokens[2], { t: 'die', killer: null });
  r = room.step(room.tokens[2], { t: 'say', general: 'b2', skill: 's', text: 't' });
  assert.equal(r.events[0].msg.t, 'said');
});

test('say: another seat\'s general, an unpicked candidate and bad shapes are refused', () => {
  const room = playRoom();
  const code = (msg, tok = room.tokens[2]) => room.step(tok, msg).events[0].msg.code;
  assert.equal(code({ t: 'say', general: 'm3', skill: 's', text: 't' }), 'invalid_pick');
  assert.equal(code({ t: 'say', general: 'x2', skill: 's', text: 't' }), 'invalid_pick');
  assert.equal(code({ t: 'say', general: 'm2', skill: '', text: 't' }), 'bad_request');
  assert.equal(code({ t: 'say', general: 'm2', skill: 's', text: 'x'.repeat(121) }), 'bad_request');
  assert.equal(code({ t: 'say', general: 'm2', skill: 's' }), 'bad_request');
  assert.equal(code({ t: 'say', general: 'm2', skill: 's', text: '\u0001\u0002' }), 'bad_request');
});

test('say: only in play, only when seated; control characters are stripped', () => {
  const room = playRoom();
  const obs = room.step(null, { t: 'hello' }).token;
  assert.equal(room.step(obs, { t: 'say', general: 'm2', skill: 's', text: 't' }).events[0].msg.code, 'not_seated');
  const r = room.step(room.tokens[0], { t: 'say', general: 'm0', skill: 's', text: 'a\u0007b' });
  assert.equal(r.events[0].msg.text, 'ab');
  room.step(room.tokens[0], { t: 'end' });
  assert.equal(room.step(room.tokens[0], { t: 'say', general: 'm0', skill: 's', text: 't' }).events[0].msg.code, 'wrong_phase');
});
