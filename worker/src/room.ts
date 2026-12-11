import { DurableObject } from 'cloudflare:workers';
import { BOT_NAMES, type Move, type Opts, type Position, type Seat } from 'engine/game';
import { byId } from 'engine/games';
import { checkOpts, DAY, find, MAX_PLIES, RELAXED, replay } from 'engine/play';
import { parseRoom, type RoomOut, type Status } from 'engine/protocol';
import { type Rating, START, seasonOf, seed } from 'engine/rating';
import { botTurn } from './bot.ts';
import * as db from './db.ts';
import { errorFields, log } from './http.ts';

// GameRoom (plan 4.1, 4.2; M6 design note), one per game and the only authority on its board, clocks and result. It
// keeps one record under one key, stored before anything it changes is sent. M6a is the room core; the result's D1
// application and the Hub's acknowledged reports come with M6b, create, join and rematch with M6c (plan, M6 parts).
const KEEP = 31 * DAY; // the final record's lifetime after the result (P:142)
const FLOOR = 2_000; // an alarm run whose item threw re-arms no earlier than this (design section 4)
const SOCKETS = 4; // per user and room (4.2 Sockets)
const VIEWERS = 500;
const VIEWER_REPORT = 5_000; // the Hub hears the viewer count at most this often (B-17)
export const EXPIRED = 4001; // the session's `exp` passed: sign in again (4.2 Messages)
export const REVOKED = 4003; // revoke(uid): reconnect, and the Worker's session check decides (B-50)
const utf8 = new TextEncoder();

type Att = { uid: number; exp: number };
type Result = { winner: Seat | null; reason: string }; // the wire's result; winner null for a draw, abort or cancel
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
  end: {
    result: Result;
    endedBy: Seat | null; // the seat whose own abort or cancel ended the game
    endedAt: number;
    state: 'applied';
    appliedAt: number;
    purgeAt: number;
  } | null;
}

const other = (s: Seat): Seat => (s === 0 ? 1 : 0);
const preset = (g: Pick<Init, 'variant' | 'clock'>) =>
  g.clock === 'live' ? (byId.get(g.variant)?.clock ?? RELAXED) : RELAXED;
// A socket the same event already closed (an end, a revoke) gets nothing.
const send = (ws: WebSocket, msg: RoomOut) => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
};
const fault = (ws: WebSocket, error: 'illegal' | 'forbidden' | 'rate', message: string) =>
  send(ws, { t: 'error', error, message });

export class GameRoom extends DurableObject<Env> {
  rec?: Rec;
  pos!: Position; // an active game's position, replayed from its moves (P:204)
  private broken = false; // the wake check failed: the next event ends the game "Rules updated" (P:140)
  private buckets = new WeakMap<WebSocket, { n: number; at: number; drops: number }>(); // reset on wake (P:152)
  private viewerAt = Number.NEGATIVE_INFINITY;
  private viewerDue = false;
  private shown?: Promise<Map<number, db.Shown>>; // the seats' display, one shared read at a time (B-26)
  private shownDone = false;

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
    } catch (err) {
      return log('error', { source: 'room', kind: 'unreadable', ...errorFields(err) });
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
    const empty = { since: null, bot: { at: null, tries: 0, reply: null }, fallback: false, end: null };
    const activeAt = active ? i.createdAt : null;
    this.rec = {
      ...i,
      ...empty,
      id: this.ctx.id.toString(),
      init: JSON.stringify(i),
      activeAt,
      moves: [],
      left: [ms, ms],
    };
    if (active) this.wake();
    await this.save();
    return true;
  }

  // T5: the create route's undo after an admission refusal, before any move; an empty room refuses it (T4).
  async drop(): Promise<boolean> {
    if (!this.rec || this.rec.moves.length || this.rec.end) return false;
    await this.ctx.storage.deleteAll();
    this.rec = undefined;
    return true;
  }

  // T26: in every state, the empty one included.
  async revoke(uid: number): Promise<true> {
    for (const [ws, a] of this.sockets()) if (a.uid === uid) ws.close(REVOKED, 'revoked');
    return true;
  }

  // An upgrade the Worker forwarded after its checks, with the user and the session's expiry in headers (index.ts).
  async fetch(req: Request) {
    if (!this.rec) return Response.json({ error: 'not_found', message: 'No such game' }, { status: 404 });
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 404 });
    const now = Date.now();
    await this.prelude(now);
    const uid = Number(req.headers.get('x-conquer-uid'));
    const limit = (message: string) => Response.json({ error: 'limit', message }, { status: 409 });
    if (this.sockets(now).filter(([, a]) => a.uid === uid).length >= SOCKETS) return limit('Too many connections');
    const viewer = this.seat(uid) === null;
    if (viewer && this.viewers() >= VIEWERS) return limit('Too many viewers');
    const res = accept(this.ctx, req);
    if (viewer && !this.r.end) await this.viewersChanged(now); // after the end viewers only get the state (section 7)
    return res;
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const size = typeof data === 'string' ? utf8.encode(data).length : data.byteLength;
    if (size > 1024) return ws.close(1009, 'too big');
    if (!this.take(ws)) return;
    const { uid, exp } = ws.deserializeAttachment() as Att;
    const now = Date.now();
    if (exp <= now) return ws.close(EXPIRED, 'expired');
    if (!this.rec) return;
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
    // Before the first move resign and abort are free (D-23, B-11), and the creator's abort cancels an open request.
    const free = !r.moves.length && (active || (msg.t === 'abort' && r.status === 'open' && seat === 0));
    if ((msg.t === 'resign' || msg.t === 'abort') && free) return this.abort(seat, now);
    if (msg.t === 'resign' && active) return this.end('done', { winner: other(seat), reason: 'Resigned' }, null, now);
    return fault(ws, 'forbidden', 'Not now'); // rematch arrives with M6c
  }

  async webSocketClose(ws: WebSocket) {
    const { uid } = ws.deserializeAttachment() as Att;
    if (this.rec && !this.rec.end && this.seat(uid) === null) await this.viewersChanged(Date.now());
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }

  // One alarm for every due item (P:138, design section 4), in order: deadlines, the bot, the viewer count and the
  // deletion of the final record. Each item catches its own errors.
  async alarm() {
    const start = Date.now();
    if (!this.rec) return;
    let floor = 0;
    const run = async (item: () => unknown) => {
      try {
        await item();
      } catch (err) {
        floor = start + FLOOR;
        log('error', { source: 'room', kind: 'alarm', ...errorFields(err) });
      }
    };
    await run(() => this.prelude(start));
    await run(() => botTurn(this, start));
    await run(() => this.viewerDue && start >= this.viewerAt + VIEWER_REPORT && this.reportViewers(start));
    await run(() => this.purge(start));
    if (this.rec) await this.ctx.storage.setAlarm(Math.max(this.due(), floor));
  }

  // T25: 31 days after the result, every socket closes and the room forgets the game; deleteAll() drops the alarm.
  private async purge(now: number) {
    if (!this.r.end || now < this.r.end.purgeAt) return;
    for (const [ws] of this.sockets()) ws.close(1000, 'deleted');
    await this.ctx.storage.deleteAll();
    this.rec = undefined;
  }

  // Every event first applies the deadlines that passed by its start (P:138): the wake check, the clock flag, idle.
  private async prelude(now: number) {
    const r = this.r;
    if (r.end) return;
    if (r.status === 'active' && this.broken) {
      log('error', { source: 'room', kind: 'rules_updated', variant: r.variant });
      return this.abort(null, now, 'Rules updated');
    }
    const s = r.since;
    if (s && now >= s.at + r.left[s.seat])
      return this.end('done', { winner: other(s.seat), reason: 'Out of time' }, null, now);
    if (now >= this.idleAt()) return this.abort(null, now);
  }

  // Plays a legal move for the seat to move, a human's or the bot's reply (bot.ts): clocks (8.1), the move, then an
  // end or the next seat from turn(), so passes and extra moves need nothing special (P:128).
  async play(m: Move, t: number, fallback = false) {
    const r = this.r;
    const seat = this.pos.turn() as Seat;
    const name = this.pos.name(m);
    this.pos.play(m); // the engine first: a throw here leaves the record as it was
    const next = this.pos.turn();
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
    await this.save();
    this.broadcast(this.moved(r.moves.length - 1)); // the ending move's `moved` before `ended` (B-12)
    if (r.end) this.ended();
  }

  // Ends the game (T13-T19): stored, then `ended` to every socket.
  async end(status: 'done' | 'aborted' | 'cancelled', result: Result, by: Seat | null, t: number) {
    this.close(status, result, by, t);
    await this.save();
    this.ended();
  }

  // A free end before the first move: an open request is cancelled (T9; M6c adds the pending join's marker, B-32),
  // an active game aborted (T13, T18, T19). `by` is the seat whose own command it was, else null (B-10).
  abort(by: Seat | null, t: number, reason?: string) {
    const open = this.r.status === 'open';
    const result = { winner: null, reason: reason ?? (open ? 'Cancelled' : 'Aborted') };
    return this.end(open ? 'cancelled' : 'aborted', result, by, t);
  }

  // The bot's turn 400 to 900 ms ahead, charged to its clock except before the first move, so it never flags (P:139).
  private schedule(t: number) {
    const d = Math.round(400 + Math.random() * 500);
    if (this.r.moves.length) this.r.left[this.botSeat() as Seat] -= d;
    this.r.bot.at = t + d;
  }

  // The final record: clocks stopped, the bot stopped. M6b applies the result to D1 between the end and `applied`
  // (plan section 8); before M6c no games row exists, so M6a applies the end at once.
  private close(status: Status, result: Result, endedBy: Seat | null, t: number) {
    const r = this.r;
    r.left = this.clocks(t);
    r.since = null;
    r.bot.at = null;
    r.status = status;
    this.viewerDue = false; // viewers leave at the end
    r.end = { result, endedBy, endedAt: t, state: 'applied', appliedAt: t, purgeAt: t + KEEP };
  }

  // `ended` to every socket, then the viewers leave (section 7); seat sockets are left to the client.
  private ended() {
    this.broadcast({ t: 'ended', result: this.r.end?.result as Result });
    for (const [ws, a] of this.sockets()) if (this.seat(a.uid) === null) ws.close(1000, 'game over');
  }

  private async hello(ws: WebSocket, seat: Seat | null, now: number) {
    const r = this.r;
    // The bot's first move waits for the human's hello; bot.at records that it happened (B-24).
    const first = r.status === 'active' && !r.moves.length && r.bot.at === null && !r.bot.tries;
    if (seat !== null && first && this.pos.turn() === this.botSeat()) {
      this.schedule(now);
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
    const shown = await this.display().catch(() => new Map<number, db.Shown>()); // unknown settings send nothing
    const on = (u: number) => shown.get(u)?.messages === 1; // the map holds the seats only
    if (on(uid)) this.broadcast({ t: 'said', seat, id }, (a) => on(a.uid));
  }

  // The state, with the seats' names and ratings; a failed read shows no names and starting ratings (B-7).
  private async state(fresh = false): Promise<RoomOut | undefined> {
    const shown = await this.display(fresh).catch((err) => {
      log('error', { source: 'room', kind: 'display', ...errorFields(err) });
      return new Map<number, db.Shown>();
    });
    const r = this.rec;
    if (!r) return;
    const season = seasonOf(Date.now());
    const player = (uid: number | null) => {
      if (uid === null) {
        if (r.mode !== 'bot' || !r.level) return null; // an open request's empty seat
        const rating = byId.get(r.variant)?.levels[r.level - 1].rating ?? 0;
        return { name: BOT_NAMES[r.level - 1], rating, level: r.level };
      }
      const row = shown.get(uid);
      const p: Rating = row?.r == null ? START : row.season < season ? seed(row as Rating) : (row as Rating);
      return { name: row?.handle ?? '', rating: Math.round(p.r), ...(p.rd > 110 && { provisional: true }), uid };
    };
    const { variant, opts, moves, status } = r;
    const seats = [player(r.seats[0]), player(r.seats[1])] as const;
    const result = r.end && { result: r.end.result };
    return { t: 'state', variant, opts, moves, seats, clocks: this.clocks(), status, seq: moves.length, ...result };
  }

  // One read at a time, shared by concurrent callers; `fresh` starts a new one unless one is in flight.
  private display(fresh = false) {
    const r = this.r;
    if (fresh && this.shownDone) this.shown = undefined;
    if (this.shown) return this.shown;
    const ids = r.seats.filter((uid) => uid !== null);
    this.shownDone = false;
    this.shown = db.shown(this.env.DB, ids, r.mode, r.variant, seasonOf(Date.now())).then(
      (rows) => {
        this.shownDone = true;
        return new Map(rows.map((row) => [row.id, row]));
      },
      (err) => {
        this.shown = undefined;
        throw err;
      },
    );
    return this.shown;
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
  // initial time has passed, unless the bot's first move is already scheduled (B-24).
  private idleAt() {
    const r = this.r;
    if (r.end || r.moves.length || r.bot.at !== null) return Number.POSITIVE_INFINITY;
    return r.status === 'open' ? r.createdAt + DAY : (r.activeAt as number) + preset(r).initialMs;
  }

  // The earliest due item (design section 4); every state has one.
  private due() {
    const r = this.r;
    const inf = Number.POSITIVE_INFINITY;
    const flag = r.since ? r.since.at + r.left[r.since.seat] : inf;
    const bot = r.status === 'active' ? (r.bot.at ?? inf) : inf;
    const viewers = this.viewerDue ? this.viewerAt + VIEWER_REPORT : inf;
    return Math.min(this.idleAt(), flag, bot, viewers, r.end?.purgeAt ?? inf);
  }

  // The record, then the alarm for its earliest due item; `sync` waits until the write is durable (P:133).
  async save(sync = false) {
    await this.ctx.storage.put('room', this.rec);
    await this.ctx.storage.setAlarm(this.due());
    if (sync) await this.ctx.storage.sync();
  }

  // Open sockets with their attachments; with `now`, a socket whose session expired is closed and left out (B-18).
  private sockets(now?: number): [WebSocket, Att][] {
    const out: [WebSocket, Att][] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const a = ws.deserializeAttachment() as Att;
      if (now !== undefined && a.exp <= now) ws.close(EXPIRED, 'expired');
      else out.push([ws, a]);
    }
    return out;
  }

  // Only to this room's own sockets (S-10).
  private broadcast(msg: RoomOut, to = (_: Att) => true) {
    const text = JSON.stringify(msg);
    for (const [ws, a] of this.sockets(Date.now())) if (to(a)) ws.send(text);
  }

  private viewers(now?: number) {
    return this.sockets(now).filter(([, a]) => this.seat(a.uid) === null).length;
  }

  // Viewer counts (B-17): to every socket at once, to the Hub at most every 5 s, the last change sent from the alarm.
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
    const sent = this.env.HUB.getByName('hub').report({ game: this.r.id, viewers: this.viewers() });
    this.ctx.waitUntil(
      sent.catch((err: unknown) => log('error', { source: 'room', kind: 'viewers', ...errorFields(err) })),
    );
  }

  // The per-socket token bucket (P:152): a burst of 10, 5 a second; ten drops in a row close with 1008.
  private take(ws: WebSocket) {
    const now = Date.now();
    const b = this.buckets.get(ws) ?? { n: 10, at: now, drops: 0 };
    this.buckets.set(ws, b);
    b.n = Math.min(10, b.n + ((now - b.at) * 5) / 1000);
    b.at = now;
    if (b.n >= 1) {
      b.n -= 1;
      b.drops = 0;
      return true;
    }
    if (++b.drops >= 10) ws.close(1008, 'rate');
    else fault(ws, 'rate', 'Too many messages');
    return false;
  }
}

// A socket's attachment is {uid, exp} (4.2 Sockets); anything but an upgrade is unknown here. The Hub uses it too.
export function accept(ctx: DurableObjectState, req: Request) {
  if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 404 });
  const [client, server] = Object.values(new WebSocketPair());
  ctx.acceptWebSocket(server);
  const header = (name: string) => Number(req.headers.get(`x-conquer-${name}`));
  server.serializeAttachment({ uid: header('uid'), exp: header('exp') });
  return new Response(null, { status: 101, webSocket: client });
}
