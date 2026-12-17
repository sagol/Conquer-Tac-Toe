// The result protocol (plan section 8, D-24; M6 design section 6): the room's one way to write its finished game to
// D1. A game without a move updates its row if it has one and never inserts it (B-20); a game with moves is written by
// one read, one computation and one batch, guard rows first, at most five times in one call.
import type { Seat } from 'engine/game';
import { DAY } from 'engine/play';
import { BOT_RD, current, idle, rate, seasonOf } from 'engine/rating';
import * as db from './db.ts';
import { log } from './http.ts';
import type { Init, Rec } from './room.ts';

export type Deltas = [number | null, number | null];
type End = NonNullable<Rec['end']>;
// `written`: this call's write committed; otherwise D1 already held the result (a retry or a reconcile, T24).
type Applied = { state: 'applied' | 'lost'; deltas?: Deltas; written: boolean };

const side = (s: Seat | null) => (s === null ? null : s === 0 ? 'p1' : 'p2');

// The games row's columns fixed at creation: the admitting insert (room.ts newGame) and the result write the same, so
// the result never rewrites a created row with other values (M6c spec 2.2 item 2).
export const created = (g: Omit<Init, 'status' | 'unrated'> & { status: string }, rating: number | null) => ({
  variant: g.variant,
  options: JSON.stringify(g.opts),
  mode: g.mode,
  bot_level: g.level,
  bot_rating: rating,
  p1: g.seats[0],
  p2: g.seats[1],
  status: g.status,
  clock: g.clock,
  created_at: g.createdAt,
});

export async function apply(d1: D1Database, r: Rec, now: () => number): Promise<Applied> {
  const end = r.end as End;
  if (!r.moves.length) {
    const row = { status: r.status, reason: end.result.reason, ended_by: side(end.endedBy), ended_at: end.endedAt };
    const { changed, status } = await db.zeroEnd(d1, row, r.id, r.status === 'cancelled' ? 'open' : 'active');
    if (!changed && status !== null && status !== r.status) log('error', { source: 'room', kind: 'zero_end', status });
    // An open row under an active room's end: a D1 restore undid the join (E-44). The room's end closes it, seats too.
    const reopened = !changed && status === 'open' && r.status !== 'cancelled';
    const seats = { p1: r.seats[0], p2: r.seats[1] };
    const again = reopened && (await db.zeroEnd(d1, { ...row, ...seats }, r.id, 'open')).changed;
    return { state: 'applied', written: changed || again }; // unchanged: no row (never inserted) or the room's own end
  }
  let seen = '';
  let error: unknown;
  for (let i = 0; i < 5; i++) {
    const t = now();
    const { game, seats } = await db.resultRead(d1, r.id, r.seats, r.mode, r.variant, end.endedAt);
    if (game.ended) return { state: 'applied', deltas: [game.p1_delta, game.p2_delta], written: false };
    if (seats.length < r.seats.filter((u) => u !== null).length) return { state: 'lost', written: false }; // P:684
    // After a failed batch, an unchanged read means the error was no conflict (B-29): the result stays pending.
    const key = JSON.stringify([game.pair, seats.map((s) => s.seq)]);
    if (key === seen) throw error;
    seen = key;
    // The read's time decides the season (P:686), or a seat's newer row: a new season already seeded by another
    // game takes this result too, so nothing counts in a closed season.
    const season = Math.max(seasonOf(t), ...seats.map((s) => s.season ?? Number.NEGATIVE_INFINITY));
    const { deltas, writes } = compute(d1, r, end, game, seats, season, t);
    try {
      await d1.batch(writes);
      return { state: 'applied', deltas, written: true };
    } catch (err) {
      error = err;
    }
  }
  throw error; // the fifth conflict: pending, retried from the alarm (P:682)
}

// Section 8, steps 2 and 3, from one read.
function compute(d1: D1Database, r: Rec, end: End, game: db.Game, seats: db.SeatRow[], season: number, t: number) {
  const { winner, reason } = end.result;
  const at = end.endedAt; // account age, the pair window and RD growth are measured to the end (B-28)
  const done = r.status === 'done';
  const seat = (i: Seat) => seats.find((s) => s.id === r.seats[i]);
  const young = (s?: db.SeatRow) => !!s && at - s.created_at < DAY;
  const pvp = r.mode === 'pvp';
  const anyYoung = pvp && young(seat(0)) !== young(seat(1));
  const rated = done && !r.unrated && !r.fallback && (!pvp || game.pair < 5);
  // A seat's values before the game: its season's rating with RD grown to the end; a new or seeded row starts its
  // counters at zero and is inserted.
  const before = (s: db.SeatRow) => {
    const fresh = s.r === null || s.season < season;
    const zero = { games: 0, wins: 0, losses: 0, draws: 0, streak: 0, best_streak: 0 };
    const p = { ...s, ...(fresh && zero), ...current(s, season) };
    return { ...p, rd: s.r === null ? p.rd : idle(p, (at - s.last_at) / DAY).rd, insert: fresh };
  };
  const bot = r.rating;
  const deltas: Deltas = [null, null];
  const writes = [db.insert(d1, 'game_ends', { game_id: r.id })];
  const rows: D1PreparedStatement[] = [];
  for (const i of [0, 1] as const) {
    const s = seat(i);
    if (!s || !rated || (anyYoung && !young(s))) continue; // the older account under the young-account rule
    const p = before(s);
    const o = seat(i === 0 ? 1 : 0);
    const opp = o ? before(o) : { r: bot as number, rd: BOT_RD };
    const score = winner === i ? 1 : winner === null ? 0.5 : 0;
    const n = rate(p, [{ r: opp.r, rd: opp.rd, score }]);
    deltas[i] = n.r - p.r;
    const key = { user_id: s.id, pool: r.mode, variant: r.variant, season };
    const seq = s.seq + 1;
    const streak = score === 1 ? p.streak + 1 : 0;
    const values = {
      ...n,
      seq,
      last_at: Math.max(at, s.last_at ?? at), // a result applied late never moves the last game back
      games: p.games + 1,
      wins: p.wins + +(score === 1),
      losses: p.losses + +(score === 0),
      draws: p.draws + +(score === 0.5),
      streak,
      best_streak: Math.max(p.best_streak, streak),
    };
    writes.push(db.insert(d1, 'rating_log', { ...key, seq, game_id: r.id, r: n.r, rd: n.rd, delta: deltas[i], at }));
    rows.push(p.insert ? db.insert(d1, 'ratings', { ...key, ...values }) : db.update(d1, 'ratings', values, key));
  }
  const result = done ? (winner === null ? 'draw' : side(winner)) : null;
  const columns = {
    ...created(r, bot),
    result,
    reason,
    ended_by: side(end.endedBy),
    rated: +rated,
    season,
    moves: r.moves.join(' '),
    p1_delta: deltas[0],
    p2_delta: deltas[1],
    ended_at: at,
  };
  const id = { id: r.id };
  writes.push(
    game.status === null ? db.insert(d1, 'games', { ...id, ...columns }) : db.update(d1, 'games', columns, id),
  );
  // One notification per human seat of a finished game, none for an account deleted by the batch's commit (B-25).
  const data = JSON.stringify({ game: r.id, result, reason });
  for (const s of seats) if (done) rows.push(db.notify(d1, s.id, 'ended', data, t));
  return { deltas, writes: [...writes, ...rows] };
}
