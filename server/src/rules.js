// Pure game rules. No Cloudflare APIs, no I/O, no clock.

export const ROLES = ['zhu', 'zhong', 'nei', 'fan'];
export const MIN_SEATS = 2;
export const MAX_SEATS = 8;
export const DEFAULT_SEATS = 8;
/** The only table size at which submitted identities are checked. */
export const CHECKED_SEATS = 8;

export const isRoomSize = (v) => Number.isInteger(v) && v >= MIN_SEATS && v <= MAX_SEATS;

const REQUIRED = { zhu: 1, zhong: 3, nei: 1, fan: 3 };

/** Team A = zhu + zhong, team B = nei + fan. */
export function teamOf(role) {
  if (role === 'zhu' || role === 'zhong') return 'A';
  if (role === 'nei' || role === 'fan') return 'B';
  return null;
}

/** True iff `roles` is exactly 8 valid roles: 1 zhu, 3 zhong, 1 nei, 3 fan. */
export function checkComposition(roles) {
  if (!Array.isArray(roles) || roles.length !== CHECKED_SEATS) return false;
  const count = { zhu: 0, zhong: 0, nei: 0, fan: 0 };
  for (const r of roles) {
    if (!Object.hasOwn(count, r)) return false;
    count[r] += 1;
  }
  return ROLES.every((r) => count[r] === REQUIRED[r]);
}

/**
 * Circular four-in-a-row check. `teams` is an array of 8 team labels in seat
 * order (seat 8 is adjacent to seat 1). True iff some 4 consecutive seats
 * all hold the same team.
 */
export function hasFourInRow(teams) {
  const n = teams.length;
  for (let start = 0; start < n; start += 1) {
    const t = teams[start];
    if (t == null) continue;
    let same = true;
    for (let k = 1; k < 4; k += 1) {
      if (teams[(start + k) % n] !== t) {
        same = false;
        break;
      }
    }
    if (same) return true;
  }
  return false;
}

/**
 * Verdict for the submitted roles in seat order: 'invalid' | 'split' | 'pass'.
 *
 * Only a table of exactly 8 is checked (composition, then four-in-a-row),
 * exactly as before the table size became configurable. A table of 2..7 is
 * never checked: whatever was submitted the verdict is 'pass', so 'invalid'
 * and 'split' cannot occur there.
 */
export function judge(roles) {
  if (roles.length !== CHECKED_SEATS) return 'pass';
  if (!checkComposition(roles)) return 'invalid';
  if (hasFourInRow(roles.map(teamOf))) return 'split';
  return 'pass';
}

/**
 * Timeout fill. Keeps whatever the player already chose; fills a missing
 * main and then a missing backup at random from the player's remaining
 * candidates; a slot stays null when no candidate is left for it.
 * `rng` returns a float in [0, 1).
 */
export function fillTimeout(pick, rng) {
  let main = pick.main ?? null;
  let backup = pick.backup ?? null;
  const pool = [...new Set(pick.candidates ?? [])].filter((c) => c !== main && c !== backup);
  const draw = () => {
    if (pool.length === 0) return null;
    const i = Math.min(pool.length - 1, Math.max(0, Math.floor(rng() * pool.length)));
    return pool.splice(i, 1)[0];
  };
  if (main === null) main = draw();
  if (backup === null) backup = draw();
  return { main, backup };
}

/** How many backup generals each team may bring on at a table of 8. */
export const QUOTA_PER_TEAM = 2;

/** Which quota a role draws on: 'zhu' (zhu + zhong) or 'fan' (nei + fan). */
export function quotaKey(role) {
  return teamOf(role) === 'A' ? 'zhu' : 'fan';
}

/**
 * The backup quota a game starts with. Only a table of 8 is limited; at 2..7
 * there is no quota at all (null).
 */
export function freshQuota(size) {
  return size === CHECKED_SEATS ? { zhu: QUOTA_PER_TEAM, fan: QUOTA_PER_TEAM } : null;
}
