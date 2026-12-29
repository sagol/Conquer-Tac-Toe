import { DurableObject } from 'cloudflare:workers';
import { BOT_NAMES, type Move, type Opts, type Position, type Seat } from 'engine/game';
import { byId } from 'engine/games';
import { checkOpts, DAY, find, MAX_PLIES, RELAXED, replay } from 'engine/play';
import { parseRoom, type RoomIn, type RoomOut, type Status } from 'engine/protocol';
import { current, START, seasonOf } from 'engine/rating';
import { botTurn } from './bot.ts';
import * as db from './db.ts';
import { apply, created, type Deltas } from './finish.ts';
import { attempt, log, logged, refuse, within } from './http.ts';
import { settings } from './settings.ts';

// GameRoom (plan 4.1, 4.2; M6 design note), one per game and the only authority on its board, clocks and result. It
// keeps one record under one key, stored before anything it changes is sent, and writes its result to D1 (finish.ts)
// and its open request, join and end to the Hub until acknowledged.
export const KEEP = 31 * DAY; // the final record's lifetime after the result (P:142), and the Hub's lists' (4.3)
const FLOOR = 2_000; // an alarm run whose item threw or found its attempt in flight re-arms no earlier (section 4)
// A lease (design section 4): the next attempt of a pending result or Hub report, 2 s doubling to 10 minutes, no limit.
export const LONGEST = 600_000;
export const lease = ({ tries }: { tries: number }, now: number) => ({
  at: now + Math.min(FLOOR * 2 ** tries, LONGEST),
  tries: tries + 1,
});
const SOCKETS = 4; // per user and object (4.2 Sockets)
const VIEWERS = 500;
const VIEWER_REPORT = 5_000; // the Hub hears the viewer count and the move number at most this often (B-17)
export const FRESH = 5_000; // the oldest Worker checks an upgrade is accepted on (M7 5.2)
const REMATCH = 60_000; // the rematch window after a done game's application (P:142)
export const EXPIRED = 4001; // the session's `exp` passed: sign in again (4.2 Messages)
export const REVOKED = 4003; // revoke(uid): reconnect, and the Worker's session check decides (B-50)
const utf8 = new TextEncoder();

export type Att = { uid: number; exp: number; seen?: number }; // `seen`: the Hub's, set by a socket's hello
// The wire's result; winner null for a draw, abort or cancel; deltas once applied, per seat, null when unrated.
type Result = { winner: Seat | null; reason: string; deltas?: Deltas };
type Lease = { at: number; tries: number };
type Join = { uid: number; seats: [number, number] };
type Window = { until: number; offer: Seat | null };
// join(uid)'s answers (D:52-61); `refused` is the joiner's own `forbidden` from T8, not the creator row's.
export type Joined = 'forbidden' | 'active' | 'pending' | 'limit' | 'refused' | 'closed' | 'none';
// What a game's creator decides (4.2 Create); init() stores it, and a repeat must carry the same.
export interface Init {
  variant: string;
  opts: Opts;
  mode: 'pvp' | 'bot'; // also the rating pool
  level: 1 | 2 | 3 | 4 | 5 | null;
  clock: 'live' | 'relaxed';
  unrated: boolean; // the variant was hidden at creation (B-19)
  seats: [number | null, number | null]; // the bot's seat is null; an open request holds its creator in p1
  status: 'open' | 'active';
  createdAt: number;
}
export interface Rec extends Omit<Init, 'status'> {
  id: string;
  init: string; // the Init as given, for init()'s repeat check
  status: Status;
  activeAt: number | null; // starts the idle limit of an active game (B-5)
  moves: string[];
  left: [number, number]; // ms per seat when `since` started
  since: { seat: Seat; at: number } | null; // the running human clock; null when none runs (B-13)
  bot: { at: number | null; tries: number; reply: { seq: number; move: string; fallback: boolean } | null };
  fallback: boolean; // a step-5 reply was played: unrated (P:136)
  rating: number | null; // the level's display rating at creation: shown, rates the game, stored with it (B-36)
  end: {
    result: Result;
    endedBy: Seat | null; // the seat whose own abort or cancel ended the game
    endedAt: number;
    state: 'pending' | 'applied' | 'lost'; // lost: a player's row is missing after a restore (P:684)
    appliedAt: number | null; // the time of the last application, which the end report carries
    purgeAt: number | null; // set once, at the first application
  } | null;
  retry: Lease | null; // the pending join's or result's next attempt; the two never overlap (D:96)
  hub: (Lease & { due: 'open' | 'join' | 'end' | null }) | null; // the report still due; null until the first (B-16)
  join: Join | null; // the pending join write and its drawn seats (P:131)
  cancel: { by: 0 | null; at: number } | null; // a cancel stored while the join is pending, re-run by it (B-32)
  rematch: Window | null; // open 60 s after a done game's application, with the one pending offer (B-14)
}

const other = (s: Seat): Seat => (s === 0 ? 1 : 0);
const CANCELLED: Result = { winner: null, reason: 'Cancelled' }; // B-9
export const REFUSED = { limit: 'Too many games', forbidden: 'Not allowed' }; // the admission's codes (P:133)
const sideSeat = (side: string | null): Seat | null => (side === 'p1' ? 0 : side === 'p2' ? 1 : null); // a D1 side as a seat
// The level's display rating at creation (E-18): the record's and the create route's games row.
const levelRating = (i: Pick<Init, 'variant' | 'level'>) =>
  (i.level && byId.get(i.variant)?.levels[i.level - 1]?.rating) || null;
// The deployed rules still take a new game of this variant and options: not retired, options accepted (P:79, P:131).
const allowed = (g: Pick<Init, 'variant' | 'opts'>) => {
  const v = byId.get(g.variant);
  return !!v && v.status !== 'retired' && !!attempt(() => checkOpts(v, g.opts));
};
const preset = (g: Pick<Init, 'variant' | 'clock'>) =>
  g.clock === 'live' ? (byId.get(g.variant)?.clock ?? RELAXED) : RELAXED;
// A socket the same event already closed (an end, a revoke) gets nothing, nor does any socket a state that a purge
// during its read left undefined.
const send = (ws: WebSocket, msg?: RoomOut) => {
  if (msg && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
};
export const fault = (ws: WebSocket, error: 'illegal' | 'forbidden' | 'rate', message: string) =>
  send(ws, { t: 'error', error, message });

export class GameRoom extends DurableObject<Env> {
  rec?: Rec;
  pos!: Position; // an active game's position, replayed from its moves (P:204)
  private broken = false; // the wake check failed: the next event ends the game "Rules updated" (P:140)
  private viewerAt = Number.NEGATIVE_INFINITY;
  private viewerDue = false;
  private shown?: Promise<Map<number, db.SeatRow>>; // the seats' display, one shared read at a time (B-26)
  private shownDone = false;
  private applying = false; // one application at a time (B-21)
  private joining = false; // one join write at a time (B-21)
  private creating = false; // a rematch's checks and creation in flight (B-48)
  private unreadable = false; // load() could not read the record

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(() => this.load());
  }

  // The loaded record; every entry point checks that one exists first.
  private get r() {
    return this.rec as Rec;
  }

  // Storage only, and nothing escapes: a throw here would reset the object on every wake (B-33).
  private async load() {
    try {
      this.rec = await this.ctx.storage.get<Rec>('room');
      this.unreadable = false;
    } catch (err) {
      this.unreadable = true;
      return logged('room', 'unreadable')(err);
    }
    if (this.rec?.status === 'active') this.wake();
    // No record: sockets accepted before rooms had one (M5) survive a code update; nothing may use them.
    if (!this.rec) for (const ws of this.ctx.getWebSockets()) ws.close(1000, 'deleted');
  }

  // The wake check (P:140): the deployed rules must still accept the stored game, and the stored clock and bot must
  // belong to the seat the replay says is to move. Any throw counts as a failure.
  private wake() {
    const r = this.r;
    try {
      const v = byId.get(r.variant);
      if (!v || (r.mode === 'bot' && !r.level)) throw new RangeError('unknown variant or level');
      r.opts = checkOpts(v, r.opts); // defaults for options added since, so the replays below agree
      const { pos, stop } = replay(v, r.opts, r.moves, true);
      const t = pos.turn();
      const bot = t === this.botSeat();
      const turn = r.since
        ? !bot && r.since.seat === t && r.bot.at === null
        : r.bot.at !== null
          ? bot
          : !r.moves.length;
      if (stop !== undefined || typeof t === 'object' || !turn) throw new RangeError('replay');
      this.pos = pos;
    } catch {
      this.broken = true;
    }
  }

  // T1-T3: a room without a record takes one; a repeat with the same Init is a no-op, with another refused.
  async init(i: Init): Promise<boolean> {
    if (this.rec) return this.rec.init === JSON.stringify(i);
    const ms = preset(i).initialMs;
    const active = i.status === 'active';
    const empty = { since: null, bot: { at: null, tries: 0, reply: null }, fallback: false, end: null, retry: null };
    const activeAt = active ? i.createdAt : null;
    this.rec = {
      ...i,
      ...empty,
      id: this.ctx.id.toString(),
      init: JSON.stringify(i),
      rating: levelRating(i),
      activeAt,
      hub: null,
      join: null,
      cancel: null,
      rematch: null,
      moves: [],
      left: [ms, ms],
    };
    if (active) this.wake();
    await this.save();
    return true;
  }

  // T5: the create route's undo after an admission refusal, before any move or join; an empty room refuses it (T4).
  async drop(): Promise<boolean> {
    if (!this.rec || this.rec.moves.length || this.rec.end || this.rec.join) return false;
    await this.ctx.storage.deleteAll();
    this.rec = undefined;
    return true;
  }

  // T26: in every state, the empty one included.
  async revoke(uid: number): Promise<true> {
    for (const [ws, a] of this.sockets()) if (a.uid === uid) ws.close(REVOKED, 'revoked');
    return true;
  }

  // T24, the Hub's reconcile after a D1 restore (P:684): the finishing path again. True once the result is applied or
  // lost and the Hub has acknowledged its report, and for a room with no result; otherwise false, and the Hub calls
  // again: an attempt in flight or failed, a report still due, a record that cannot be read.
  async reapply(): Promise<boolean> {
    if (this.unreadable) await this.load();
    if (this.unreadable) return false;
    if (!this.rec?.end) return true;
    const done = await this.finish(Date.now());
    if (this.rec.hub?.due) await this.save(); // with its alarm, which sends the report, should the last one be gone
    return done && !this.rec.hub?.due;
  }

  // An upgrade the Worker forwarded after its checks, with the user and the session's expiry in headers (index.ts).
  async fetch(req: Request) {
    if (!this.rec) return refuse(404, 'not_found', 'No such game');
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 404 });
    const now = Date.now();
    await this.prelude(now);
    const viewer = this.seat(Number(req.headers.get('x-conquer-uid'))) === null;
    if (viewer && this.viewers(now) >= VIEWERS) return refuse(409, 'limit', 'Too many viewers');
    const res = accept(this.ctx, req);
    // After the end viewers only get the state (section 7).
    if (res.webSocket && viewer && !this.r.end) await this.viewersChanged(now);
    return res;
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const now = Date.now();
    const uid = gate(ws, data, now)?.uid;
    if (uid === undefined || !this.rec) return;
    await this.prelude(now);
    const msg = typeof data === 'string' ? parseRoom(data) : undefined;
    if (!msg) return fault(ws, 'illegal', 'Bad message');
    const r = this.r;
    const seat = this.seat(uid);
    const active = r.status === 'active';
    if (msg.t === 'hello') return this.hello(ws, seat, now);
    if (seat === null) return fault(ws, 'forbidden', 'Not a player');
    if (msg.t === 'move') {
      if (msg.seq < r.moves.length) return send(ws, this.moved(msg.seq)); // a resend (B-6)
      if (!active) return fault(ws, 'forbidden', 'The game is not in play');
      const m = this.pos.turn() === seat && msg.seq === r.moves.length ? find(this.pos, msg.move) : undefined;
      if (m === undefined) return fault(ws, 'illegal', 'Illegal move');
      return this.play(m, now);
    }
    if (msg.t === 'say') return this.say(uid, seat, msg.id);
    // The creator's abort cancels an open request; while a join is pending the sender gets `state`, and the outcome
    // follows as `ended` or `error forbidden` (B-32, D:363).
    if (msg.t === 'abort' && r.status === 'open' && seat === 0) {
      if ((await this.cancel(0, now)) === 'pending') send(ws, await this.state());
      return;
    }
    // Before the first move resign and abort are free (D-23, B-11).
    if ((msg.t === 'resign' || msg.t === 'abort') && active && !r.moves.length) return this.abort(seat, now);
    if (msg.t === 'resign' && active) return this.end('done', { winner: other(seat), reason: 'Resigned' }, null, now);
    if (msg.t === 'rematch') return this.rematch(ws, uid, seat, msg.op, now);
    return fault(ws, 'forbidden', 'Not now');
  }

  async webSocketClose(ws: WebSocket) {
    const { uid } = ws.deserializeAttachment() as Att;
    if (this.rec && !this.rec.end && this.seat(uid) === null) await this.viewersChanged(Date.now());
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }

  // One alarm for every due item (P:138, design section 4), in order: deadlines, the pending join, the bot, the result,
  // the viewer count, the Hub report and the deletion of the final record. Each item catches its own errors.
  async alarm() {
    const start = Date.now();
    if (this.unreadable) await this.load();
    // A record still unreadable keeps the alarm: the throw makes the platform retry it (B-33).
    if (this.unreadable) throw new Error('room record unreadable');
    if (!this.rec) return;
    let floor = 0;
    const run = async (item: () => unknown) => {
      try {
        await item();
      } catch (err) {
        floor = start + FLOOR;
        logged('room', 'alarm')(err);
      }
    };
    await run(() => this.prelude(start));
    await run(() => this.r.join && start >= (this.r.retry as Lease).at && this.joinWrite(start));
    await run(() => botTurn(this, start));
    await run(() => this.r.end?.state === 'pending' && start >= (this.r.retry as Lease).at && this.finish(start));
    await run(() => this.viewerDue && start >= this.viewerAt + VIEWER_REPORT && this.reportViewers(start));
    await run(() => this.report(start));
    await run(() => this.purge(start));
    if (this.applying || this.joining || this.creating) floor = start + FLOOR; // another event's attempt is in flight
    if (this.rec) await this.ctx.storage.setAlarm(Math.max(this.due(), floor));
  }

  // T25: 31 days after the result, every socket closes and the room forgets the game; deleteAll() drops the alarm. A
  // reconcile's application in flight finishes first (the floor re-arms).
  private async purge(now: number) {
    if (this.applying || !this.r.end?.purgeAt || now < this.r.end.purgeAt) return;
    for (const [ws] of this.sockets()) ws.close(1000, 'deleted');
    await this.ctx.storage.deleteAll();
    this.rec = undefined;
  }

  // Every event first applies the deadlines that passed by its start (P:138): the wake check, the clock flag, idle
  // (while a join is pending it only stores the cancel, B-32), and after the end the rematch window, which waits for a
  // creation in flight (D:190).
  private async prelude(now: number) {
    const r = this.r;
    if (r.end) {
      if (!r.rematch || now < r.rematch.until || this.creating) return;
      r.rematch = null;
      await this.save();
      return this.broadcast(await this.state());
    }
    if (r.status === 'active' && this.broken) {
      log('error', { source: 'room', kind: 'rules_updated', variant: r.variant });
      return this.abort(null, now, 'Rules updated');
    }
    const s = r.since;
    if (s && now >= s.at + r.left[s.seat])
      return this.end('done', { winner: other(s.seat), reason: 'Out of time' }, null, now);
    if (now >= this.idleAt()) await (r.status === 'open' ? this.cancel(null, now) : this.abort(null, now));
  }

  // Plays a legal move for the seat to move, a human's or the bot's reply (bot.ts): clocks (8.1), the move, then an
  // end or the next seat from turn(), so passes and extra moves need nothing special (P:128).
  async play(m: Move, t: number, fallback = false) {
    const r = this.r;
    const seat = this.pos.turn() as Seat;
    const name = this.pos.name(m);
    let next: ReturnType<Position['turn']>;
    try {
      this.pos.play(m); // the engine first: a throw here leaves the record as it was
      next = this.pos.turn();
    } catch (err) {
      this.wake(); // and the position, replayed from the record
      throw err;
    }
    r.bot = { at: null, tries: 0, reply: null }; // a bot reply is used up only once the engine took it
    r.fallback ||= fallback;
    const { incrementMs, capMs } = preset(r);
    r.left = this.clocks(t);
    r.left[seat] = Math.min(capMs, r.left[seat] + incrementMs);
    r.since = null;
    r.moves.push(name);
    if (typeof next === 'object') this.close('done', { winner: next.winner, reason: next.reason }, null, t);
    else if (r.moves.length >= MAX_PLIES)
      this.close('done', { winner: null, reason: 'Move limit' }, null, t); // B-31
    else if (next === this.botSeat()) this.schedule(t);
    else r.since = { seat: next, at: t };
    const soon = t < this.viewerAt + VIEWER_REPORT;
    this.viewerDue = soon && !r.end; // the count for the Hub goes with the alarm this save sets, or below
    await this.save();
    this.broadcast(this.moved(r.moves.length - 1)); // the ending move's `moved` before `ended` (B-12)
    if (r.end) await this.ended();
    else if (!soon) this.reportViewers(t);
  }

  // Ends the game (T13-T19): stored, then `ended` to every socket, then the result's application.
  async end(status: 'done' | 'aborted' | 'cancelled', result: Result, by: Seat | null, t: number) {
    this.close(status, result, by, t);
    await this.save();
    await this.ended();
  }

  // A free end of an active game before the first move (T13, T18, T19). `by` is the seat whose own command it was,
  // else null (B-10).
  abort(by: Seat | null, t: number, reason = 'Aborted') {
    return this.end('aborted', { winner: null, reason }, by, t);
  }

  // The cancel contract (B-32, D:168-177), every cancel of an open request: the creator's abort (by 0), idle and T6
  // (null). With no join pending it is T9; with one it stores the marker, which keeps its first `at`, and the
  // creator's `by` once given.
  async cancel(by: 0 | null, t: number): Promise<'cancelled' | 'not_open' | 'pending'> {
    const r = this.r;
    if (r.status !== 'open') return r.status === 'cancelled' ? 'cancelled' : 'not_open';
    if (!r.join) {
      await this.end('cancelled', CANCELLED, by, t);
      return 'cancelled';
    }
    r.cancel = { by: by ?? r.cancel?.by ?? null, at: r.cancel?.at ?? t };
    await this.save();
    return 'pending';
  }

  // Join (P:131, D:52-61): the outcome rows top to bottom, the creator's first (D:778), then T6: a retired variant or
  // rejected options cancel the request (T9, ended_by NULL); otherwise the drawn seats (D-23) and the lease are stored
  // before the admitting UPDATE.
  async join(uid: number): Promise<Joined> {
    if (!this.rec) return 'none'; // T4
    const now = Date.now();
    await this.prelude(now);
    const r = this.r;
    const i = JSON.parse(r.init) as Init;
    const seated = this.seat(uid) !== null;
    if ((i.status === 'open' && uid === i.seats[0]) || (r.mode === 'bot' && seated)) return 'forbidden';
    if (r.status === 'active' && seated) return 'active';
    if (r.join?.uid === uid) return 'pending';
    if (r.join || r.status !== 'open') return 'closed';
    if (!allowed(r)) {
      await this.cancel(null, now);
      return 'closed';
    }
    const creator = r.seats[0] as number;
    r.join = { uid, seats: Math.random() < 0.5 ? [creator, uid] : [uid, creator] };
    r.retry = lease({ tries: 0 }, now);
    await this.save();
    return this.joinWrite(now);
  }

  // The join item (D:145-149), from the RPC and the alarm: the admitting UPDATE under the lease, then, when it changed
  // no row or threw, the read decides (P:133). A row `open` re-runs a stored cancel (T9) after refusing the joiner
  // (T8) or nobody; a failed read, or nobody refused and no cancel, keeps the join for the alarm (T10).
  private async joinWrite(now: number): Promise<Joined> {
    if (this.joining) return 'pending'; // the alarm leaves `retry.at`, and the floor re-arms (D:440)
    this.joining = true;
    try {
      const r = this.r;
      const { uid, seats } = r.join as Join;
      const creator = r.seats[0] as number;
      await this.renew(now);
      const limit = (await settings(this.env.DB).catch(logged('room', 'join')))?.game_limit;
      if (limit === undefined) return await this.keep(); // T10, as for a failed read below
      const wrote = await db.joinGame(this.env.DB, r.id, seats, uid, limit, now).catch(logged('room', 'join'));
      if (wrote) return await this.joined(seats, now);
      const read = await db
        .admitted(this.env.DB, r.id, [uid], [uid, creator], limit, now)
        .catch(logged('room', 'join'));
      const row = read?.row;
      const code = read?.refused.get(uid);
      const ends = !!(read?.refused.has(creator) || r.cancel); // a refused creator (D:147) or a stored cancel (B-32)
      if (!read || (row?.status === 'open' && !code && !ends)) return await this.keep();
      if (row?.status === 'active') return await this.joined([row.p1, row.p2] as [number, number], now); // lost ack
      Object.assign(r, { join: null, retry: null }); // T8, T9 and T11 release the join
      if (!row) return await this.settle(uid, 'cancelled', CANCELLED, r.cancel?.by ?? null, r.cancel?.at ?? now, now);
      if (row.status !== 'open') {
        const result = { winner: sideSeat(row.result), reason: row.reason ?? 'Cancelled' };
        return await this.settle(uid, row.status as Status, result, sideSeat(row.ended_by), row.ended_at ?? now, now);
      }
      // T9, ended with a stored marker's by and at (JC-10), or T8: the request stays open. The joiner is told once the
      // release is stored, and before T9's application closes its viewer socket.
      const m = r.cancel;
      if (ends) this.close('cancelled', CANCELLED, m?.by ?? null, m?.at ?? now);
      r.cancel = null;
      await this.save();
      this.tell(uid, code ?? 'forbidden');
      if (ends) await this.ended();
      return code === 'limit' ? 'limit' : code ? 'refused' : 'closed';
    } finally {
      this.joining = false;
    }
  }

  // T10: the join and its lease stay stored, and the alarm retries.
  private async keep(): Promise<Joined> {
    await this.save();
    return 'pending';
  }

  // T7 (D:145): the join committed. A row with other seats than the pending ones is followed, with an error event
  // (S-5). The wake replays the new game before the put; a creator's stored abort is answered `error forbidden`.
  private async joined(seats: [number, number], now: number): Promise<Joined> {
    const r = this.r;
    const { uid, seats: drawn } = r.join as Join;
    const creator = r.seats[0];
    const by = r.cancel?.by;
    if (String(seats) !== String(drawn)) log('error', { source: 'room', kind: 'join_seats', game: r.id });
    Object.assign(r, { seats, status: 'active', activeAt: now, join: null, retry: null, cancel: null });
    r.hub = { due: 'join', at: now, tries: 0 }; // a new slot object: it supersedes the open report (B-16)
    this.wake();
    this.shown = undefined; // the old seats' display (B-26)
    await this.save();
    this.broadcast(await this.state());
    if (by === 0) this.tell(creator as number, 'forbidden');
    if (!r.end) await this.viewersChanged(now); // the joiner's viewer socket is now a seat; none after an end (E-5)
    if (seats.includes(uid)) return 'active';
    this.tell(uid, 'forbidden');
    return 'closed';
  }

  // T11 (D:149): the row ended outside the room, or is missing; the room ends locally with no D1 write and keeps the
  // Hub end report and the purge due. No rematch window. The joiner hears first, then everyone gets `ended`.
  private async settle(uid: number, status: Status, result: Result, by: Seat | null, at: number, now: number) {
    const r = this.r;
    r.cancel = null;
    this.close(status, result, by, at);
    Object.assign(r.end as NonNullable<Rec['end']>, { state: 'applied', appliedAt: now, purgeAt: now + KEEP });
    r.retry = null;
    r.hub = { due: 'end', at: now, tries: 0 };
    await this.save();
    this.tell(uid, 'forbidden');
    this.broadcast({ t: 'ended', result });
    this.closeViewers();
    return 'closed' as const;
  }

  // Rematch (T23; D:396-404, B-14): one offer at a time while the window is open, which only a done game's first
  // application opens (finish); in a bot game the bot accepts at once, and an offer meeting the other seat's counts
  // as its accept. Every op waits for a creation in flight.
  private async rematch(ws: WebSocket, uid: number, seat: Seat, op: (RoomIn & { t: 'rematch' })['op'], now: number) {
    const r = this.r;
    const w = r.rematch;
    if (!w || r.end?.state !== 'applied' || this.creating) return fault(ws, 'forbidden', 'Not now');
    const o = w.offer;
    const bot = this.botSeat();
    this.creating = true;
    try {
      if (op === 'offer' && o === null && bot !== null) return await this.recreate(ws, uid, seat, bot, now);
      if ((op === 'offer' || op === 'accept') && o === other(seat))
        return await this.recreate(ws, uid, seat, seat, now);
      // A PvP offer stands once the refusal checks pass; a refused one falls through to `forbidden`.
      if (op === 'offer' && o === null && (await this.rematchable(w, uid, seat))) w.offer = seat;
      else if ((op === 'decline' && o === other(seat)) || (op === 'cancel' && o === seat)) w.offer = null;
      else return fault(ws, 'forbidden', 'Not now');
      await this.save();
      this.broadcast({ t: 'rematch', op, by: seat });
    } catch (err) {
      // A failed read or call: as an unknown creation (S-14), the offer cleared, the window open, both seats told.
      logged('room', 'rematch')(err);
      w.offer = null;
      await this.save();
      this.broadcast(await this.state());
    } finally {
      this.creating = false;
    }
  }

  // The rematch's refusal checks (B-38, S-3): the rules, creation on and no maintenance, and in PvP no block either
  // way; then the window, its offer and the sender's seat must be as they were before the reads (D:403).
  private async rematchable(w: Window, uid: number, seat: Seat) {
    const r = this.r;
    const offer = w.offer;
    if (!allowed(r)) return false;
    const { creation, maintenance } = await settings(this.env.DB);
    const block = r.mode === 'pvp' && (await db.blocked(this.env.DB, r.seats[0] as number, r.seats[1] as number));
    return creation && !maintenance && !block && r.rematch === w && w.offer === offer && this.seat(uid) === seat;
  }

  // The rematch's creation (B-48): PvP seats swapped, a bot game's human placed by the parity count (B-15), the same
  // settings with `unrated` from the variant's status now (D:402). A refusal or an unknown outcome clears the offer
  // and leaves the window open, each refused user told its own code (S-14); the new room ends on its idle alarm.
  private async recreate(ws: WebSocket, uid: number, seat: Seat, by: Seat, now: number) {
    const r = this.r;
    const w = r.rematch as Window;
    const human = r.seats.find((u) => u !== null) as number;
    const seats: Init['seats'] =
      r.mode === 'bot' ? await db.botSeats(this.env.DB, human, r.variant) : [r.seats[1], r.seats[0]];
    const ok = await this.rematchable(w, uid, seat);
    const { variant, opts, mode, level, clock } = r;
    const made = ok
      ? await newGame(this.env, { variant, opts, mode, level, clock, seats, status: 'active', createdAt: now })
      : undefined;
    if (made && !made.refused && !made.unknown) {
      r.rematch = null;
      await this.save();
      return this.broadcast({ t: 'rematch', op: 'accept', by, game: made.id.toString() });
    }
    w.offer = null;
    await this.save();
    if (!ok) fault(ws, 'forbidden', 'Not now');
    for (const [u, code] of made?.refused ?? []) this.tell(u, code);
    this.broadcast(await this.state());
  }

  // The bot's turn 400 to 900 ms ahead, charged to its clock except before the first move, so it never flags (P:139).
  private schedule(t: number) {
    const d = Math.round(400 + Math.random() * 500);
    if (this.r.moves.length) this.r.left[this.botSeat() as Seat] -= d;
    this.r.bot.at = t + d;
  }

  // The final record, pending until finish() applies it (design section 3, "Final"): clocks and bot stopped, the first
  // attempt's lease, and a due open report dropped, since the end report replaces it.
  private close(status: Status, result: Result, endedBy: Seat | null, t: number) {
    const r = this.r;
    r.left = this.clocks(t);
    r.since = null;
    r.bot.at = null;
    r.status = status;
    this.viewerDue = false; // viewers leave at the end
    r.end = { result, endedBy, endedAt: t, state: 'pending', appliedAt: null, purgeAt: null };
    r.retry = lease({ tries: 0 }, t);
    if (r.hub?.due === 'open') r.hub = { ...r.hub, due: null }; // a new slot, so an open report in flight clears nothing
  }

  private async ended() {
    this.broadcast({ t: 'ended', result: this.r.end?.result as Result });
    await this.finish(Date.now());
  }

  // Applies the result (T20-T22, T24): one attempt at a time, under a lease stored before the D1 await unless the
  // stored one is still ahead. A result D1 already held, unchanged, keeps everything and sends nothing (T24); otherwise
  // the room stores it, sends `ended` with the deltas, closes the viewer sockets the first time and marks the end report
  // due. A failure leaves the result pending until its lease. True when the attempt completed.
  private async finish(now: number) {
    const r = this.r;
    const end = r.end as NonNullable<Rec['end']>;
    if (this.applying) return false;
    this.applying = true;
    try {
      await this.renew(now);
      const out = await apply(this.env.DB, r, Date.now);
      const same = JSON.stringify(out.deltas) === JSON.stringify(end.result.deltas);
      if (!out.written && out.state === end.state && same) return true;
      const first = end.state === 'pending';
      const t = Date.now();
      const { winner, reason } = end.result; // a lost result keeps no deltas, so a second reconcile finds it unchanged
      Object.assign(end, { state: out.state, appliedAt: t, purgeAt: end.purgeAt ?? t + KEEP });
      end.result = { winner, reason, ...(out.deltas && { deltas: out.deltas }) };
      r.retry = null;
      r.hub = { due: 'end', at: now, tries: 0 }; // due at this event's time, so an alarm run sends it at once
      const opens = first && out.state === 'applied' && r.status === 'done'; // not lost (T21) nor a rewrite (T24)
      if (opens) r.rematch = { until: t + REMATCH, offer: null };
      await this.save();
      if (out.deltas) this.broadcast({ t: 'ended', result: end.result }); // a zero-move or lost end has none to add
      if (first) this.closeViewers();
      if (opens) this.broadcast(await this.state(), (a) => this.seat(a.uid) !== null); // the seats learn `until` (S-13)
      return true;
    } catch (err) {
      logged('room', 'result', { tries: r.retry?.tries })(err);
      return false;
    } finally {
      this.applying = false;
    }
  }

  // A due attempt of the pending join or result takes its next lease, stored before the D1 await (section 4). `retry`
  // is null in every other state (Rec.retry).
  private async renew(now: number) {
    if (!this.r.retry || this.r.retry.at > now) return;
    this.r.retry = lease(this.r.retry, now);
    await this.save();
  }

  // The Hub item (B-16): the due report, under its lease; only the alarm sends it, so the lease is its guard. It waits
  // for the answer less than the shortest lease, so a Hub that hangs delays a bot's move once. The acknowledgement
  // clears the slot only if it still holds the report sent: a newer one replaces the slot object.
  private async report(now: number) {
    const r = this.r;
    const h = r.hub;
    if (!h?.due || now < h.at) return;
    Object.assign(h, lease(h, now));
    await this.save();
    const { id: game, variant, seats, mode, level, rating, opts } = r;
    const counts = { move: r.moves.length, viewers: this.viewers(), lost: r.end?.state === 'lost' };
    const at = r.end?.appliedAt ?? r.createdAt;
    const sent = { game, kind: h.due, variant, seats, at, mode, level, rating, opts, ...counts };
    if ((await within(1_000, this.env.HUB.getByName('hub').report(sent))) === true && r.hub === h) {
      h.due = null;
      await this.save();
    }
  }

  // After the end viewers leave (section 7): their sockets close with 1000.
  private closeViewers() {
    for (const [ws, a] of this.sockets()) if (this.seat(a.uid) === null) ws.close(1000, 'game over');
  }

  private async hello(ws: WebSocket, seat: Seat | null, now: number) {
    const r = this.r;
    // A seat's first hello puts the open request, or the game created active, on the lobby, retried until acknowledged
    // (P:120); init() would report a game the admission then refuses. A bot that opens starts now (B-24).
    if (seat !== null && !r.end && !r.hub) {
      r.hub = { due: r.status === 'open' ? 'open' : 'join', at: now, tries: 0 };
      if (r.status === 'active' && !r.moves.length && this.pos.turn() === this.botSeat()) this.schedule(now);
      await this.save();
    }
    const state = await this.state(seat !== null); // a seat's hello re-reads its message setting (D-31)
    if (!state) return;
    send(ws, state);
    send(ws, { t: 'viewers', n: this.viewers() });
    if (seat === null && this.rec?.end) ws.close(1000, 'game over');
  }

  // A preset message (D-31): from a seat to the seats, never to viewers, between users whose messages are on.
  private async say(uid: number, seat: Seat, id: (RoomOut & { t: 'said' })['id']) {
    const shown = await this.display().catch(() => new Map<number, db.SeatRow>()); // unknown settings send nothing
    const on = (u: number) => shown.get(u)?.messages === 1; // the map holds the seats only
    if (on(uid)) this.broadcast({ t: 'said', seat, id }, (a) => on(a.uid));
  }

  // The state, with the seats' names and ratings; a failed read shows no names and starting ratings (B-7).
  private async state(fresh = false): Promise<RoomOut | undefined> {
    const shown = (await this.display(fresh).catch(logged('room', 'display'))) ?? new Map<number, db.SeatRow>();
    const r = this.rec;
    if (!r) return;
    const season = seasonOf(Date.now());
    const name = (uid: number | null) => {
      if (uid !== null) return player(uid, shown.get(uid), season);
      if (r.mode !== 'bot' || !r.level) return null; // an open request's empty seat
      return { name: BOT_NAMES[r.level - 1], rating: r.rating ?? 0, level: r.level };
    };
    const { variant, opts, moves, status } = r;
    const seats = [name(r.seats[0]), name(r.seats[1])] as const;
    const result = r.end && { result: r.end.result };
    const w = r.rematch;
    const rematch = w && { rematch: { until: w.until, ...(w.offer !== null && { by: w.offer }) } }; // D:399
    const clocks = this.clocks();
    return { t: 'state', variant, opts, moves, seats, clocks, status, seq: moves.length, ...result, ...rematch };
  }

  // One read at a time, shared by concurrent callers; `fresh` starts a new one unless one is in flight. A read the
  // join replaced (T7) no longer touches the cache when it settles (S-6).
  private display(fresh = false) {
    const r = this.r;
    if (fresh && this.shownDone) this.shown = undefined;
    if (this.shown) return this.shown;
    this.shownDone = false;
    const read = db.shown(this.env.DB, r.seats, r.mode, r.variant, seasonOf(Date.now()));
    const shown: Promise<Map<number, db.SeatRow>> = read.then(
      (rows): Map<number, db.SeatRow> | Promise<Map<number, db.SeatRow>> => {
        if (this.shown !== shown) return this.display(); // its waiters get the new seats (S-6)
        this.shownDone = true;
        return new Map(rows.map((row) => [row.id, row]));
      },
      (err) => {
        if (this.shown === shown) this.shown = undefined;
        throw err;
      },
    );
    this.shown = shown;
    return shown;
  }

  private moved(seq: number): RoomOut {
    const r = this.r;
    const last = seq === r.moves.length - 1 && r.end;
    return { t: 'moved', seq, move: r.moves[seq], clocks: this.clocks(), ...(last && { result: last.result }) };
  }

  // The ms left per seat at `now`, the running seat's counted down from `since` (protocol.ts, 8.1).
  private clocks(now = Date.now()): [number, number] {
    const { left, since } = this.r;
    const at = (i: Seat) => (i === since?.seat ? Math.max(0, left[i] - (now - since.at)) : left[i]);
    return [at(0), at(1)];
  }

  private botSeat(): Seat | null {
    return this.r.mode === 'bot' ? this.seat(null) : null;
  }

  private seat(uid: number | null): Seat | null {
    const i = this.r.seats.indexOf(uid);
    return i < 0 ? null : (i as Seat);
  }

  // Idle (P:135, B-5): an open request lives 24 hours; an active game without a move ends when the first mover's
  // initial time has passed, unless the bot's first move is already scheduled (B-24). A stored cancel is the idle
  // end's own marker, so it is not due again (D:186).
  private idleAt() {
    const r = this.r;
    if (r.end || r.moves.length || r.bot.at !== null || r.cancel) return Number.POSITIVE_INFINITY;
    return r.status === 'open' ? r.createdAt + DAY : (r.activeAt as number) + preset(r).initialMs;
  }

  // The earliest due item (design section 4); every state has one.
  private due() {
    const r = this.r;
    const inf = Number.POSITIVE_INFINITY;
    const flag = r.since ? r.since.at + r.left[r.since.seat] : inf;
    const bot = r.status === 'active' ? (r.bot.at ?? inf) : inf;
    const viewers = this.viewerDue ? this.viewerAt + VIEWER_REPORT : inf;
    const retry = r.retry?.at ?? inf; // the pending join's or result's attempt; the two never overlap (D:96)
    const rematch = r.rematch?.until ?? inf;
    const hub = r.hub?.due ? r.hub.at : inf;
    return Math.min(this.idleAt(), flag, bot, viewers, retry, rematch, hub, r.end?.purgeAt ?? inf);
  }

  // The record and the alarm for its earliest due item, issued in one step, so a reset leaves both or neither;
  // `sync` waits until the write is durable (P:133).
  async save(sync = false) {
    await Promise.all([this.ctx.storage.put('room', this.rec), this.ctx.storage.setAlarm(this.due())]);
    if (sync) await this.ctx.storage.sync();
  }

  private sockets(now?: number) {
    return open(this.ctx, now);
  }

  // Only to this room's own sockets (S-10).
  private broadcast(msg: RoomOut | undefined, to = (_: Att) => true) {
    if (!msg) return; // a room purged during the state's read
    const text = JSON.stringify(msg);
    for (const [ws, a] of this.sockets(Date.now())) if (to(a)) ws.send(text);
  }

  // A refusal to one user's sockets (T7-T11, rematch; S-8).
  private tell(uid: number, error: db.Refusal) {
    this.broadcast({ t: 'error', error, message: REFUSED[error] }, (a) => a.uid === uid);
  }

  private viewers(now?: number) {
    return this.sockets(now).filter(([, a]) => this.seat(a.uid) === null).length;
  }

  // The viewer count (B-17): to every socket at once, to the Hub with the move number (play()) at most every 5 s, the
  // last change sent from the alarm.
  private async viewersChanged(now: number) {
    this.broadcast({ t: 'viewers', n: this.viewers(now) }); // expired sockets closed before the count
    if (now >= this.viewerAt + VIEWER_REPORT) return this.reportViewers(now);
    if (this.viewerDue) return;
    this.viewerDue = true;
    await this.ctx.storage.setAlarm(this.due());
  }

  private reportViewers(now: number) {
    this.viewerAt = now;
    this.viewerDue = false;
    const counts = { game: this.r.id, viewers: this.viewers(), move: this.r.moves.length };
    this.ctx.waitUntil(this.env.HUB.getByName('hub').report(counts).catch(logged('room', 'viewers')));
  }
}

// A new game, for create and rematch (P:129, P:133): the room first, then the admitting insert of its row. A row with
// the same seats found after a failed insert is a lost acknowledgement (D:312). `refused` names each refused user;
// `unknown` means the row may exist, and the room's idle end updates it (D:314). It lives here, not in games.ts, so
// room.ts and games.ts import no values from each other.
type Made = { id: DurableObjectId; refused?: Map<number, db.Refusal>; unknown?: true };
export async function newGame(env: Env, g: Omit<Init, 'unrated'>): Promise<Made> {
  const limit = (await settings(env.DB)).game_limit;
  const now = Date.now();
  const i: Init = { ...g, unrated: byId.get(g.variant)?.status === 'hidden' }; // B-19, D:402
  const id = env.ROOMS.newUniqueId();
  if (!(await env.ROOMS.get(id).init(i))) return { id, unknown: true }; // a fresh id holds no other record
  const humans = i.seats.filter((u) => u !== null);
  const row = { id: id.toString(), ...created(i, levelRating(i)) };
  const wrote = await db.createGame(env.DB, row, humans, limit, now).catch(logged('games', 'insert', { game: row.id }));
  if (wrote) return { id };
  const read = await db
    .admitted(env.DB, row.id, humans, humans, limit, now)
    .catch(logged('games', 'read', { game: row.id }));
  if (!read) return { id, unknown: true };
  return read.row?.p1 === row.p1 && read.row?.p2 === row.p2 ? { id } : { id, refused: read.refused };
}

// What the Hub shares with the room, from here on (4.2 Sockets, Messages).
// Open sockets, all or one user's, with their attachments; with `now`, a socket whose session expired is closed and
// left out (B-18).
export function open(ctx: DurableObjectState, now?: number, uid?: number) {
  const out: [WebSocket, Att][] = [];
  for (const ws of ctx.getWebSockets(uid?.toString())) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    const a = ws.deserializeAttachment() as Att;
    if (now !== undefined && a.exp <= now) ws.close(EXPIRED, 'expired');
    else out.push([ws, a]);
  }
  return out;
}

// A message's checks: the socket is still open, since one closed here goes on delivering until its client answers the
// close, which a revoked one need not do; its size, the socket's token bucket (P:152: a burst of 10, 5 a second; ten
// drops in a row close with 1008) and the session's expiry. The attachment, or undefined for a message that goes no
// further.
const buckets = new WeakMap<WebSocket, { n: number; at: number; drops: number }>(); // a wake makes new socket objects
export function gate(ws: WebSocket, data: string | ArrayBuffer, now: number): Att | undefined {
  if (ws.readyState !== WebSocket.OPEN) return;
  const size = typeof data === 'string' ? utf8.encode(data).length : data.byteLength;
  if (size > 1024) return void ws.close(1009, 'too big');
  const b = buckets.get(ws) ?? { n: 10, at: now, drops: 0 };
  buckets.set(ws, b);
  b.n = Math.min(10, b.n + ((now - b.at) * 5) / 1000);
  b.at = now;
  if (b.n < 1) return void (++b.drops < 10 ? fault(ws, 'rate', 'Too many messages') : ws.close(1008, 'rate'));
  b.n -= 1;
  b.drops = 0;
  const a = ws.deserializeAttachment() as Att;
  return a.exp > now ? a : void ws.close(EXPIRED, 'expired');
}

// An upgrade the Worker forwarded: 404 for anything else, 503 when the Worker's checks are too old, since a revoke for
// a session deleted meanwhile may have come and gone (M7 5.2), and 409 for a user's fifth socket here. The attachment
// is {uid, exp}, the tag the uid.
export function accept(ctx: DurableObjectState, req: Request) {
  if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 404 });
  const header = (name: string) => Number(req.headers.get(`x-conquer-${name}`));
  const [now, uid] = [Date.now(), header('uid')];
  if (now - header('at') > FRESH) return refuse(503, 'unavailable', 'Try again');
  if (open(ctx, now, uid).length >= SOCKETS) return refuse(409, 'limit', 'Too many connections');
  const [client, server] = Object.values(new WebSocketPair());
  ctx.acceptWebSocket(server, [String(uid)]);
  server.serializeAttachment({ uid, exp: header('exp') });
  return new Response(null, { status: 101, webSocket: client });
}

// A user as the wire shows them: the current rating, rounded; without a row no name and the starting rating.
type Rated = Parameters<typeof current>[0] & { handle: string };
export const player = (uid: number, row: Rated | undefined, season: number) => {
  const p = row ? current(row, season) : START;
  return { name: row?.handle ?? '', rating: Math.round(p.r), ...(p.rd > 110 && { provisional: true }), uid };
};
