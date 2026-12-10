// Pure room state machine. No Cloudflare APIs. Clock, RNG and token
// generation are injected through `ctx`:
//   ctx.now       epoch milliseconds
//   ctx.rng       () => float in [0, 1)
//   ctx.newToken  () => string            (only needed for `hello`)
//   ctx.minuteMs  length of one "draft minute" in ms (default 60000)
//
// reduce(state, token, msg, ctx) -> { state, events, changed, token }
//   events: [{ to: 'self' | 'all', msg }]   ('self' = the originating socket)
// tick(state, ctx) -> same shape, fires the draft deadline.
// viewFor(state, token, { now, connected }) -> the per-viewer `state` message.

import { ROLES, DEFAULT_SEATS, isRoomSize, judge, fillTimeout, freshQuota, quotaKey } from './rules.js';

export const IDLE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MINUTE_MS = 60 * 1000;
export const MAX_NAME = 12;
export const MAX_CANDIDATES = 5;
export const MAX_SLUG = 80;
export const MAX_TOKEN = 64;
const MAX_KNOWN_TOKENS = 64;

const MSG = {
  bad_request: '请求格式不正确',
  wrong_phase: '当前阶段不能进行此操作',
  not_host: '只有房主可以进行此操作',
  seat_taken: '该座位已被占用',
  not_seated: '请先入座',
  room_full: '房间已满',
  already_submitted: '本轮已提交身份，不能修改',
  locked: '选将已锁定，不能修改',
  invalid_pick: '登场与备用必须从自己的候选中选择，且不能相同',
  is_out: '你已出局',
  use_die: '8 人局换将有名额限制，请点「阵亡」来换上备用武将',
  no_death: '该座位没有可以撤销的阵亡',
};

export function createRoom(code, now) {
  return {
    code,
    phase: 'lobby',
    round: 0,
    hostToken: null,
    draftMinutes: 10,
    size: DEFAULT_SEATS,
    deadline: null,
    lastVerdict: null,
    quota: freshQuota(DEFAULT_SEATS),
    seats: Array.from({ length: DEFAULT_SEATS }, () => null),
    tokens: [],
    lastActivity: now,
  };
}

/**
 * Brings a stored room up to the current shape. Rooms saved before the table
 * size became configurable have no `size`: they are 8-seat rooms. Rooms saved
 * before deaths were tracked have no `quota` and their seats have no
 * `mainDead` / `out` / `revealed`: nobody has died, and a table of 8 has its
 * full quota (a backup deployed under the old rules is left as it is and does
 * not count against the quota). Returns the same object when nothing needs
 * changing.
 */
export function migrateRoom(room) {
  if (room === null || typeof room !== 'object') return room;
  const sizeOk = isRoomSize(room.size) && room.seats.length === room.size;
  const size = isRoomSize(room.size) ? room.size : DEFAULT_SEATS;
  const quotaOk = size === DEFAULT_SEATS ? validQuota(room.quota) : room.quota === null;
  const seatsOk = room.seats.every(
    (x) =>
      x === null ||
      (typeof x.mainDead === 'boolean' && typeof x.out === 'boolean' && typeof x.revealed === 'boolean'),
  );
  if (sizeOk && quotaOk && seatsOk) return room;
  const seats = Array.from({ length: size }, (_, i) => {
    const x = room.seats[i] ?? null;
    if (x === null) return null;
    return { ...x, mainDead: x.mainDead === true, out: x.out === true, revealed: x.revealed === true };
  });
  return { ...room, size, quota: quotaOk ? room.quota : freshQuota(size), seats };
}

function validQuota(q) {
  const ok = (v) => Number.isInteger(v) && v >= 0 && v <= 2;
  return q !== null && typeof q === 'object' && ok(q.zhu) && ok(q.fan);
}

function emptySeat(token, name) {
  return {
    token,
    name,
    role: null,
    candidates: [],
    main: null,
    backup: null,
    locked: false,
    deployed: false,
    mainDead: false,
    out: false,
    revealed: false,
  };
}

function clearGame(seat) {
  seat.role = null;
  seat.candidates = [];
  seat.main = null;
  seat.backup = null;
  seat.locked = false;
  seat.deployed = false;
  seat.mainDead = false;
  seat.out = false;
  seat.revealed = false;
}

const seatIndex = (state, token) =>
  token == null ? -1 : state.seats.findIndex((s) => s !== null && s.token === token);
const seatedCount = (state) => state.seats.filter((s) => s !== null).length;
const isSeatNumber = (state, v) => Number.isInteger(v) && v >= 1 && v <= state.size;

function fail(state, code, detail) {
  return {
    state,
    changed: false,
    token: null,
    events: [{ to: 'self', msg: { t: 'error', code, msg: detail ?? MSG[code] } }],
  };
}

function cleanName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return null;
  const len = [...name].length;
  if (len < 1 || len > MAX_NAME) return null;
  return name;
}

function validCandidates(list) {
  if (!Array.isArray(list) || list.length > MAX_CANDIDATES) return false;
  for (const c of list) {
    if (typeof c !== 'string' || c.length < 1 || c.length > MAX_SLUG) return false;
  }
  return new Set(list).size === list.length;
}

function rememberToken(s, token) {
  if (s.tokens.includes(token)) return;
  s.tokens.push(token);
  if (s.tokens.length > MAX_KNOWN_TOKENS) {
    // Forget the oldest tokens that hold no seat.
    const seated = new Set(s.seats.filter(Boolean).map((x) => x.token));
    let excess = s.tokens.length - MAX_KNOWN_TOKENS;
    s.tokens = s.tokens.filter((t) => {
      if (excess > 0 && !seated.has(t) && t !== token) {
        excess -= 1;
        return false;
      }
      return true;
    });
  }
}

function settleDraft(s, rng) {
  for (const seat of s.seats) {
    if (seat === null) continue;
    if (!seat.locked) {
      const filled = fillTimeout(seat, rng);
      seat.main = filled.main;
      seat.backup = filled.backup;
      seat.locked = true;
    }
  }
  s.phase = 'play';
  s.deadline = null;
}

export function reduce(state, token, msg, ctx) {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.t !== 'string') {
    return fail(state, 'bad_request');
  }
  const now = ctx.now;
  state = migrateRoom(state);
  const s = structuredClone(state);
  const events = [];
  let outToken = null;
  const ok = () => {
    s.lastActivity = now;
    return { state: s, changed: true, token: outToken, events };
  };

  if (msg.t === 'hello') {
    if (msg.token !== undefined && msg.token !== null && typeof msg.token !== 'string') {
      return fail(state, 'bad_request');
    }
    const offered = typeof msg.token === 'string' && msg.token.length <= MAX_TOKEN ? msg.token : null;
    if (offered !== null && (s.tokens.includes(offered) || seatIndex(s, offered) >= 0)) {
      outToken = offered;
    } else {
      outToken = ctx.newToken();
    }
    rememberToken(s, outToken);
    events.push({ to: 'self', msg: { t: 'welcome', token: outToken } });
    return ok();
  }

  if (typeof token !== 'string') return fail(state, 'bad_request', '请先发送 hello');

  const me = seatIndex(s, token);
  const isHost = me >= 0 && s.hostToken === token;

  switch (msg.t) {
    case 'sit': {
      const name = cleanName(msg.name);
      if (!isSeatNumber(s, msg.seat) || name === null) return fail(state, 'bad_request');
      // Seats never change outside the lobby, so an unseated person facing a
      // table whose seats are all occupied is told the room is full whatever
      // the phase.
      if (me < 0 && seatedCount(s) >= s.size) return fail(state, 'room_full');
      if (s.phase !== 'lobby') return fail(state, 'wrong_phase');
      const target = msg.seat - 1;
      const occupant = s.seats[target];
      if (occupant !== null && occupant.token !== token) return fail(state, 'seat_taken');
      if (me >= 0 && me !== target) {
        s.seats[target] = s.seats[me];
        s.seats[me] = null;
      } else if (me < 0) {
        s.seats[target] = emptySeat(token, name);
      }
      s.seats[target].name = name;
      if (s.hostToken === null) s.hostToken = token;
      return ok();
    }

    case 'leave': {
      if (s.phase !== 'lobby') return fail(state, 'wrong_phase');
      if (me < 0) return fail(state, 'not_seated');
      vacate(s, me);
      return ok();
    }

    case 'config': {
      // Either or both of `draftMinutes` and `size`; every field that is
      // present must be valid, and nothing is applied unless all of it can be.
      const hasMinutes = msg.draftMinutes !== undefined;
      const hasSize = msg.size !== undefined;
      if (!hasMinutes && !hasSize) return fail(state, 'bad_request');
      if (
        hasMinutes &&
        (!Number.isInteger(msg.draftMinutes) || msg.draftMinutes < 1 || msg.draftMinutes > 30)
      ) {
        return fail(state, 'bad_request');
      }
      if (hasSize && !isRoomSize(msg.size)) return fail(state, 'bad_request');
      if (s.phase !== 'lobby') return fail(state, 'wrong_phase');
      if (!isHost) return fail(state, 'not_host');
      if (hasSize && msg.size !== s.size) {
        const blocking = [];
        for (let i = msg.size; i < s.seats.length; i += 1) {
          if (s.seats[i] !== null) blocking.push(i + 1);
        }
        if (blocking.length > 0) {
          return fail(
            state,
            'bad_request',
            `要改为 ${msg.size} 人，请先让 ${blocking.join('、')} 号位离座`,
          );
        }
        s.seats = Array.from({ length: msg.size }, (_, i) => s.seats[i] ?? null);
        s.size = msg.size;
        s.quota = freshQuota(s.size);
      }
      if (hasMinutes) s.draftMinutes = msg.draftMinutes;
      return ok();
    }

    case 'kick': {
      if (!isSeatNumber(s, msg.seat)) return fail(state, 'bad_request');
      if (s.phase !== 'lobby') return fail(state, 'wrong_phase');
      if (!isHost) return fail(state, 'not_host');
      if (s.seats[msg.seat - 1] !== null) vacate(s, msg.seat - 1);
      return ok();
    }

    case 'start': {
      if (s.phase !== 'lobby') return fail(state, 'wrong_phase');
      if (!isHost) return fail(state, 'not_host');
      if (seatedCount(s) !== s.size) return fail(state, 'bad_request', `需要 ${s.size} 人就座才能开始`);
      enterIdentity(s);
      s.lastVerdict = null;
      return ok();
    }

    case 'identity': {
      if (!ROLES.includes(msg.role)) return fail(state, 'bad_request');
      if (s.phase !== 'identity') return fail(state, 'wrong_phase');
      if (me < 0) return fail(state, 'not_seated');
      if (s.seats[me].role !== null) return fail(state, 'already_submitted');
      s.seats[me].role = msg.role;
      if (s.seats.every((x) => x !== null && x.role !== null)) {
        const verdict = judge(s.seats.map((x) => x.role));
        s.lastVerdict = verdict;
        if (verdict === 'pass') {
          s.phase = 'draft';
          s.deadline = now + s.draftMinutes * (ctx.minuteMs ?? DEFAULT_MINUTE_MS);
        } else {
          enterIdentity(s); // clears every role, round + 1
        }
        events.push({ to: 'all', msg: { t: 'notice', kind: verdict } });
      }
      return ok();
    }

    case 'candidates': {
      if (!validCandidates(msg.list)) return fail(state, 'bad_request');
      if (s.phase !== 'draft') return fail(state, 'wrong_phase');
      if (me < 0) return fail(state, 'not_seated');
      if (s.seats[me].locked) return fail(state, 'locked');
      s.seats[me].candidates = [...msg.list];
      return ok();
    }

    case 'lock': {
      if (typeof msg.main !== 'string' || typeof msg.backup !== 'string') {
        return fail(state, 'bad_request');
      }
      if (s.phase !== 'draft') return fail(state, 'wrong_phase');
      if (me < 0) return fail(state, 'not_seated');
      const seat = s.seats[me];
      if (seat.locked) return fail(state, 'locked');
      if (
        msg.main === msg.backup ||
        !seat.candidates.includes(msg.main) ||
        !seat.candidates.includes(msg.backup)
      ) {
        return fail(state, 'invalid_pick');
      }
      seat.main = msg.main;
      seat.backup = msg.backup;
      seat.locked = true;
      if (s.seats.every((x) => x !== null && x.locked)) settleDraft(s, ctx.rng);
      return ok();
    }

    case 'deploy': {
      if (s.phase !== 'play') return fail(state, 'wrong_phase');
      if (me < 0) return fail(state, 'not_seated');
      // A table of 8 has a quota of backups per team, which only `die` keeps.
      if (s.quota !== null) return fail(state, 'use_die');
      const seat = s.seats[me];
      if (seat.out) return fail(state, 'is_out');
      if (seat.backup === null) return fail(state, 'invalid_pick', '没有备用武将可以上场');
      if (seat.deployed) return { state, changed: false, token: null, events: [] };
      seat.deployed = true;
      return ok();
    }

    case 'die': {
      // The sender's current general died. The backup comes on by itself when
      // there is one that has not been used and (at a table of 8) the team
      // still has quota; otherwise the seat is out. The dead seat's role
      // becomes public, and so does the killer's when another seat did it.
      if (msg.killer !== null && !isSeatNumber(s, msg.killer)) return fail(state, 'bad_request');
      if (s.phase !== 'play') return fail(state, 'wrong_phase');
      if (me < 0) return fail(state, 'not_seated');
      const seat = s.seats[me];
      if (seat.out) return fail(state, 'is_out');
      // Naming yourself means nobody killed you.
      const killerIdx = msg.killer === null || msg.killer - 1 === me ? -1 : msg.killer - 1;
      const killer = killerIdx >= 0 ? s.seats[killerIdx] : null;
      if (killerIdx >= 0 && (killer === null || killer.out)) {
        return fail(state, 'bad_request', '击杀者必须是还没出局的座位');
      }
      const team = quotaKey(seat.role);
      const comesOn = seat.backup !== null && !seat.deployed && (s.quota === null || s.quota[team] > 0);
      if (comesOn) {
        seat.deployed = true;
        seat.mainDead = true;
        if (s.quota !== null) s.quota[team] -= 1;
      } else {
        seat.out = true;
      }
      seat.revealed = true;
      if (killer !== null) killer.revealed = true;
      events.push({
        to: 'all',
        msg: {
          t: 'notice',
          kind: 'death',
          seat: me + 1,
          killer: killerIdx >= 0 ? killerIdx + 1 : null,
          out: seat.out,
          deployed: comesOn,
        },
      });
      return ok();
    }

    case 'revive': {
      // Host only: undo a seat's latest death. What was revealed stays revealed.
      if (!isSeatNumber(s, msg.seat)) return fail(state, 'bad_request');
      if (s.phase !== 'play') return fail(state, 'wrong_phase');
      if (!isHost) return fail(state, 'not_host');
      const seat = s.seats[msg.seat - 1];
      if (seat === null) return fail(state, 'no_death');
      if (seat.out) {
        seat.out = false;
      } else if (seat.mainDead) {
        seat.mainDead = false;
        seat.deployed = false;
        if (s.quota !== null) {
          const team = quotaKey(seat.role);
          s.quota[team] = Math.min(2, s.quota[team] + 1);
        }
      } else {
        return fail(state, 'no_death');
      }
      return ok();
    }

    case 'say': {
      // Voice line: relayed to everyone, never stored, never changes state.
      const clean = (v, max) => {
        if (typeof v !== 'string') return null;
        const t = v.replace(/[\u0000-\u001f\u007f]/g, '').trim();
        const n = [...t].length;
        return n >= 1 && n <= max ? t : null;
      };
      const general = clean(msg.general, 80);
      const skill = clean(msg.skill, 20);
      const text = clean(msg.text, 120);
      if (general === null || skill === null || text === null) return fail(state, 'bad_request');
      if (s.phase !== 'play') return fail(state, 'wrong_phase');
      if (me < 0) return fail(state, 'not_seated');
      const seat = s.seats[me];
      // Only a general that is already public for this seat may speak, so a
      // hidden backup can never be revealed through this message.
      const mine = general === seat.main || (seat.deployed && general === seat.backup);
      if (!mine) return fail(state, 'invalid_pick', '只能播放自己在场武将的台词');
      return {
        state,
        changed: false,
        token: null,
        events: [{ to: 'all', msg: { t: 'said', seat: me + 1, general, skill, text } }],
      };
    }

    case 'rotate': {
      // Host only: turn the whole table so that seat `first` becomes seat 1
      // (first + 1 becomes 2, and so on round the circle; empty seats turn
      // too, so everybody keeps the same neighbours). `first: null` lets the
      // server draw one of the occupied seats. Everything a seat holds moves
      // with it; the host and every connection are tied to a token, not to a
      // seat number, so nothing else needs renumbering.
      if (msg.first !== null && !isSeatNumber(s, msg.first)) return fail(state, 'bad_request');
      if (s.phase === 'ended') return fail(state, 'wrong_phase');
      if (!isHost) return fail(state, 'not_host');
      const random = msg.first === null;
      let first = msg.first;
      if (random) {
        const occupied = [];
        s.seats.forEach((x, i) => {
          if (x !== null) occupied.push(i + 1);
        });
        const pick = Math.min(occupied.length - 1, Math.max(0, Math.floor(ctx.rng() * occupied.length)));
        first = occupied[pick];
      }
      // Asking for seat 1 changes nothing and tells nobody; a draw that lands
      // on seat 1 is still announced.
      if (first === 1 && !random) return { state, changed: false, token: null, events: [] };
      const old = s.seats;
      s.seats = old.map((_, i) => old[(i + first - 1) % old.length]);
      events.push({ to: 'all', msg: { t: 'notice', kind: 'rotate', from: first, random } });
      return ok();
    }

    case 'end': {
      if (s.phase !== 'play') return fail(state, 'wrong_phase');
      if (!isHost) return fail(state, 'not_host');
      s.phase = 'ended';
      return ok();
    }

    case 'again': {
      if (s.phase !== 'ended') return fail(state, 'wrong_phase');
      if (!isHost) return fail(state, 'not_host');
      enterIdentity(s);
      s.lastVerdict = null;
      return ok();
    }

    case 'reset': {
      if (!isHost) return fail(state, 'not_host');
      for (const seat of s.seats) if (seat !== null) clearGame(seat);
      s.quota = freshQuota(s.size);
      s.phase = 'lobby';
      s.deadline = null;
      s.lastVerdict = null;
      return ok();
    }

    default:
      return fail(state, 'bad_request');
  }
}

function vacate(s, index) {
  const leaving = s.seats[index].token;
  s.seats[index] = null;
  if (s.hostToken === leaving) {
    const next = s.seats.find((x) => x !== null);
    s.hostToken = next ? next.token : null;
  }
}

function enterIdentity(s) {
  for (const seat of s.seats) if (seat !== null) clearGame(seat);
  s.quota = freshQuota(s.size);
  s.phase = 'identity';
  s.round += 1;
  s.deadline = null;
}

/** Fires the draft deadline if it has passed. Called from the alarm. */
export function tick(state, ctx) {
  state = migrateRoom(state);
  if (state.phase !== 'draft' || state.deadline === null || ctx.now < state.deadline) {
    return { state, changed: false, token: null, events: [] };
  }
  const s = structuredClone(state);
  settleDraft(s, ctx.rng);
  s.lastActivity = ctx.now;
  return {
    state: s,
    changed: true,
    token: null,
    events: [{ to: 'all', msg: { t: 'notice', kind: 'timeout' } }],
  };
}

/** When the shell should next wake up: draft deadline, else idle expiry. */
export function nextAlarmAt(state) {
  if (state.phase === 'draft' && state.deadline !== null) return state.deadline;
  return state.lastActivity + IDLE_MS;
}

export function isExpired(state, now) {
  return now >= state.lastActivity + IDLE_MS;
}

/**
 * The `state` message for one viewer. Contains only public information plus
 * the viewer's own. `connected` is a Set of tokens with a live socket.
 */
export function viewFor(state, token, { now, connected }) {
  state = migrateRoom(state);
  const me = seatIndex(state, token);
  const mine = me >= 0 ? state.seats[me] : null;
  const settled = state.phase === 'play' || state.phase === 'ended';
  const ended = state.phase === 'ended';
  const zhuPublic = state.lastVerdict === 'pass' && state.phase !== 'lobby' && state.phase !== 'identity';
  const hostIdx = seatIndex(state, state.hostToken);

  const seats = state.seats.map((seat, i) => {
    if (seat === null) {
      return {
        seat: i + 1,
        name: null,
        connected: false,
        role: null,
        main: null,
        backup: null,
        deployed: false,
        picked: false,
        mainDead: false,
        out: false,
      };
    }
    const own = i === me;
    // `revealed`: this seat died or killed another seat (only ever set during play).
    const showRole = own || ended || (zhuPublic && seat.role === 'zhu') || (settled && seat.revealed);
    const showMain = own || settled;
    const showBackup = own || ended || (settled && seat.deployed);
    return {
      seat: i + 1,
      name: seat.name,
      connected: connected ? connected.has(seat.token) : false,
      role: showRole ? seat.role : null,
      main: showMain ? seat.main : null,
      backup: showBackup ? seat.backup : null,
      deployed: seat.deployed,
      picked: settled,
      mainDead: seat.mainDead,
      out: seat.out,
    };
  });

  return {
    t: 'state',
    code: state.code,
    phase: state.phase,
    round: state.round,
    hostSeat: hostIdx >= 0 ? hostIdx + 1 : null,
    draftMinutes: state.draftMinutes,
    size: state.size,
    deadline: state.phase === 'draft' ? state.deadline : null,
    now,
    progress: {
      identity: state.seats.filter((x) => x !== null && x.role !== null).length,
      locked: state.seats.filter((x) => x !== null && x.locked).length,
    },
    lastVerdict: state.lastVerdict,
    // Backups each team may still bring on at a table of 8; null (no limit)
    // at 2..7. Public: every death reveals the dead seat's role anyway.
    quota: state.quota === null ? null : { zhu: state.quota.zhu, fan: state.quota.fan },
    you: {
      seat: me >= 0 ? me + 1 : null,
      isHost: me >= 0 && state.hostToken === token,
      role: mine ? mine.role : null,
      candidates: mine ? [...mine.candidates] : [],
      main: mine ? mine.main : null,
      backup: mine ? mine.backup : null,
      locked: mine ? mine.locked : false,
    },
    seats,
  };
}
