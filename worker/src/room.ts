import { DurableObject } from 'cloudflare:workers';
import { BOT_NAMES, type Move, type Opts, type Position, type Seat } from 'engine/game';
import { byId } from 'engine/games';
import { checkOpts, find, MAX_PLIES, RELAXED, replay } from 'engine/play';
import { parseRoom, type RoomOut } from 'engine/protocol';
import { START, seasonOf, seed } from 'engine/rating';
import { botTurn } from './bot.ts';
import * as db from './db.ts';
import { errorFields, log } from './http.ts';

// GameRoom (plan 4.1, 4.2; M6 design note), one per game and the only authority on its board, clocks and result. It
// keeps one record under one key, stored before anything it changes is sent. M6a is the room core; the result's D1
// application and the Hub's acknowledged reports come with M6b, create, join and rematch with M6c (plan, M6 parts).
const DAY = 86_400_000;
const KEEP = 31 * DAY; // the final record's lifetime after the result (P:142)
const FLOOR = 2_000; // an alarm run whose item threw re-arms no earlier than this (design section 4)
const SOCKETS = 4; // per user and room (4.2 Sockets)
const VIEWERS = 500;
const VIEWER_REPORT = 5_000; // the Hub hears the viewer count at most this often (B-17)
export const EXPIRED = 4001; // the session's `exp` passed: sign in again (4.2 Messages)
export const REVOKED = 4003; // revoke(uid): reconnect, and the Worker's session check decides (B-50)

type Level = 1 | 2 | 3 | 4 | 5;
type Result = 'p1' | 'p2' | 'draw' | null; // games.result; null for aborted and cancelled games (B-9)
type Att = { uid: number; exp: number };
// What a game's creator decides (4.2 Create); init() stores it, and a repeat must carry the same.
export interface Init {
  variant: string;
  opts: Opts;
  mode: 'pvp' | 'bot'; // also the rating pool
  level: Level | null;
  clock: 'live' | 'relaxed';
  unrated: boolean; // the variant was hidden at creation (B-19)
  seats: [number | null, number | null]; // the bot's seat is null; an open request holds its creator in p1
  status: 'open' | 'active';
  createdAt: number;
}
export interface Rec extends Omit<Init, 'status'> {
  id: string;
  init: string; // the Init as given, for init()'s repeat check
  status: 'open' | 'active' | 'done' | 'aborted' | 'cancelled';
  activeAt: number | null; // starts the idle limit of an active game (B-5)
  moves: string[];
  left: [number, number]; // ms per seat at `since`
  since: number | null; // when the running human clock started; null when none runs (B-13)
  bot: { at: number | null; tries: number; reply: { seq: number; move: string; fallback: boolean } | null };
  fallback: boolean; // a step-5 reply was played: unrated (P:136)
  end: {
    result: Result;
    reason: string;
    endedBy: Seat | null; // the seat whose own abort or cancel ended the game
    endedAt: number;
    state: 'applied';
    appliedAt: number;
    purgeAt: number;
  } | null;
}

const other = (s: Seat): Seat => (s === 0 ? 1 : 0);
const won = (s: Seat | null): Result => (s === null ? 'draw' : s === 0 ? 'p1' : 'p2');
const refuse = (status: number, error: string, message: string) => Response.json({ error, message }, { status });
const fault = (ws: WebSocket, error: 'illegal' | 'forbidden' | 'rate', message: string) =>
  ws.send(JSON.stringify({ t: 'error', error, message }));

export class GameRoom extends DurableObject<Env> {
  rec?: Rec;
  pos!: Position; // an active game's position, replayed from its moves (P:204)
  private broken = false; // the wake check failed: the next event ends the game "Rules updated" (P:140)
  private buckets = new WeakMap<WebSocket, { n: number; at: number; drops: number }>(); // reset on wake (P:152)
  private viewerAt = Number.NEGATIVE_INFINITY;
  private viewerDue = false;
  private shown?: Promise<Map<number, db.Shown>>; // the seats' display, one shared read per instance (B-26)

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(() => this.load());
  }

  // Storage only, and nothing escapes: a throw here would reset the object on every wake (B-33).
  private async load() {
    try {
      this.rec = await this.ctx.storage.get<Rec>('room');
    } catch (err) {
      return log('error', { source: 'room', kind: 'unreadable', ...errorFields(err) });
    }
    if (this.rec?.status === 'active') this.wake();
  }

  // The wake check (P:140): the deployed rules must still accept the stored game. Any throw counts as a failure.
  private wake() {
    const r = this.rec as Rec;
    try {
      const v = byId.get(r.variant);
      if (!v) throw new RangeError('unknown variant');
      checkOpts(v, r.opts);
      const { pos, stop } = replay(v, r.opts, r.moves, true);
      if (stop !== undefined || typeof pos.turn() === 'object') throw new RangeError('replay');
      this.pos = pos;
    } catch {
      this.broken = true;
    }
  }

  // T1-T3: a room without a record takes one; a repeat with the same Init is a no-op, with another refused.
  async init(i: Init): Promise<boolean> {
    if (this.rec) return this.rec.init === JSON.stringify(i);
    const { initialMs } = i.clock === 'live' ? (byId.get(i.variant)?.clock ?? RELAXED) : RELAXED;
    const active = i.status === 'active';
    this.rec = {
      ...i,
      id: this.ctx.id.toString(),
      init: JSON.stringify(i),
      activeAt: active ? i.createdAt : null,
      moves: [],
      left: [initialMs, initialMs],
      since: null,
      bot: { at: null, tries: 0, reply: null },
      fallback: false,
      end: null,
    };
    if (active) this.wake();
    await this.save();
    return true;
  }

  // T5: the create route's undo after an admission refusal, before any move; an empty room refuses it (T4).
  async drop(): Promise<boolean> {
    const r = this.rec;
    if (!r || r.moves.length || r.end) return false;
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
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 404 });
    if (!this.rec) return refuse(404, 'not_found', 'No such game');
    const now = Date.now();
    await this.prelude(now);
    const uid = Number(req.headers.get('x-conquer-uid'));
    const mine = this.sockets(now).filter(([, a]) => a.uid === uid);
    if (mine.length >= SOCKETS) return refuse(409, 'limit', 'Too many connections');
    const viewer = this.seat(uid) === null;
    if (viewer && this.viewers() >= VIEWERS) return refuse(409, 'limit', 'Too many viewers');
    const res = accept(this.ctx, req);
    if (viewer) await this.viewersChanged(now);
    return res;
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const size = typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength;
    if (size > 1024) return ws.close(1009, 'too big');
    if (!this.take(ws)) return;
    const { uid, exp } = ws.deserializeAttachment() as Att;
    const now = Date.now();
    if (exp <= now) return ws.close(EXPIRED, 'expired');
    if (!this.rec) return;
    await this.prelude(now);
    const msg = typeof data === 'string' ? parseRoom(data) : undefined;
    if (!msg) return fault(ws, 'illegal', 'Bad message');
    const r = this.rec;
    const seat = this.seat(uid);
    const active = r.status === 'active';
    if (msg.t === 'hello') return this.hello(ws, seat, now);
    if (seat === null) return fault(ws, 'forbidden', 'Not a player');
    if (msg.t === 'move') {
      if (msg.seq < r.moves.length) return ws.send(JSON.stringify(this.moved(msg.seq))); // a resend (B-6)
      if (!active) return fault(ws, 'forbidden', 'The game is not in play');
      const m = this.pos.turn() === seat && msg.seq === r.moves.length ? find(this.pos, msg.move) : undefined;
      if (m === undefined) return fault(ws, 'illegal', 'Illegal move');
      return this.play(seat, m, msg.move, now);
    }
    if (msg.t === 'say') return this.say(seat, msg.id);
    // Resign before the first move aborts (B-11); abort is free only then (D-23), or the creator's cancel while open.
    if (msg.t === 'resign' && active)
      return r.moves.length
        ? this.end('done', won(other(seat)), 'Resigned', null, now)
        : this.end('aborted', null, 'Aborted', seat, now);
    if (msg.t === 'abort' && active && !r.moves.length) return this.end('aborted', null, 'Aborted', seat, now);
    if (msg.t === 'abort' && r.status === 'open' && seat === 0) return this.end('cancelled', null, 'Cancelled', 0, now);
    return fault(ws, 'forbidden', 'Not now'); // rematch arrives with M6c
  }

  async webSocketClose(ws: WebSocket) {
    const { uid } = ws.deserializeAttachment() as Att;
    if (this.rec && this.seat(uid) === null) await this.viewersChanged(Date.now());
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }

  // One alarm for every due item (P:138, design section 4): deadlines first, then the bot, the viewer count and the
  // deletion of the final record. Each item catches its own errors.
  async alarm() {
    const start = Date.now();
    if (!this.rec) return;
    let floor = 0;
    const run = async (item: () => Promise<unknown>) => {
      try {
        await item();
      } catch (err) {
        floor = start + FLOOR;
        log('error', { source: 'room', kind: 'alarm', ...errorFields(err) });
      }
    };
    await run(() => this.prelude(start));
    await run(() => botTurn(this, start));
    if (this.viewerDue && start >= this.viewerAt + VIEWER_REPORT) this.report(start);
    const end = this.rec?.end;
    if (end && start >= end.purgeAt) {
      for (const [ws] of this.sockets()) ws.close(1000, 'deleted');
      await run(async () => {
        await this.ctx.storage.deleteAll(); // which also removes the alarm (T25)
        this.rec = undefined;
      });
    }
    if (this.rec) await this.ctx.storage.setAlarm(Math.max(this.due(), floor));
  }

  // Every event first applies the deadlines that passed by its start (P:138): the wake check, the clock flag, idle.
  private async prelude(now: number) {
    const r = this.rec;
    if (!r || r.end) return;
    if (r.status === 'active' && this.broken) {
      log('error', { source: 'room', kind: 'rules_updated', variant: r.variant });
      return this.end('aborted', null, 'Rules updated', null, now);
    }
    const s = this.running();
    if (s !== null && now >= (r.since as number) + r.left[s])
      return this.end('done', won(other(s)), 'Out of time', null, now);
    if (now >= this.idleAt())
      return r.status === 'open'
        ? this.end('cancelled', null, 'Cancelled', null, now)
        : this.end('aborted', null, 'Aborted', null, now);
  }

  // Plays a legal move for a seat (a human's, or the bot's reply from bot.ts): clocks (8.1), the move, then an end
  // or the next seat from turn(), so passes and extra moves need nothing special (P:128).
  async play(seat: Seat, m: Move, name: string, t: number) {
    const r = this.rec as Rec;
    const { incrementMs, capMs } = this.clock();
    if (r.since !== null) r.left[seat] -= t - r.since;
    r.left[seat] = Math.min(capMs, r.left[seat] + incrementMs);
    r.since = null;
    this.pos.play(m);
    r.moves.push(name);
    const next = this.pos.turn();
    if (typeof next === 'object') this.close('done', won(next.winner), next.reason, null, t);
    else if (r.moves.length >= MAX_PLIES)
      this.close('done', 'draw', 'Move limit', null, t); // names, not passes (B-31)
    else if (next === this.botSeat()) this.schedule(t);
    else r.since = t;
    await this.save();
    this.broadcast(this.moved(r.moves.length - 1)); // the ending move's `moved` before `ended` (B-12)
    if (r.end) this.ended();
  }

  // Ends the game (T9, T13-T19): stored, then `ended` to every socket.
  async end(status: 'done' | 'aborted' | 'cancelled', result: Result, reason: string, by: Seat | null, t: number) {
    this.close(status, result, reason, by, t);
    await this.save();
    this.ended();
  }

  // The bot's turn 400 to 900 ms ahead, charged to its clock except before the first move, so it never flags (P:139).
  private schedule(t: number) {
    const r = this.rec as Rec;
    const d = Math.round(400 + Math.random() * 500);
    if (r.moves.length) r.left[this.botSeat() as Seat] -= d;
    r.bot.at = t + d;
  }

  // The final record: clocks stopped, the bot stopped. M6b applies the result to D1 between the end and `applied`
  // (plan section 8); before M6c no games row exists, so M6a applies the end at once.
  private close(status: Rec['status'], result: Result, reason: string, endedBy: Seat | null, t: number) {
    const r = this.rec as Rec;
    const s = this.running();
    if (s !== null) r.left[s] = Math.max(0, r.left[s] - (t - (r.since as number)));
    r.since = null;
    r.bot.at = null;
    r.status = status;
    r.end = { result, reason, endedBy, endedAt: t, state: 'applied', appliedAt: t, purgeAt: t + KEEP };
  }

  // `ended` to every socket, then the viewers leave (section 7); seat sockets are left to the client.
  private ended() {
    const result = this.result();
    if (result) this.broadcast({ t: 'ended', result });
    for (const [ws, a] of this.sockets()) if (this.seat(a.uid) === null) ws.close(1000, 'game over');
  }

  private async hello(ws: WebSocket, seat: Seat | null, now: number) {
    const r = this.rec as Rec;
    // The bot's first move waits for the human's hello; bot.at records that it happened (B-24).
    const bot = this.botSeat();
    const first = r.status === 'active' && !r.moves.length && r.bot.at === null && !r.bot.tries;
    if (seat !== null && bot !== null && first && this.pos.turn() === bot) {
      this.schedule(now);
      await this.save();
    }
    const state = await this.state();
    if (!state) return;
    ws.send(JSON.stringify(state));
    ws.send(JSON.stringify({ t: 'viewers', n: this.viewers() }));
    if (seat === null && this.rec?.end) ws.close(1000, 'game over');
  }

  // A preset message (D-31): from a seat to the seats, never to viewers, and only between users whose messages are on.
  private async say(seat: Seat, id: string) {
    const shown = await this.display();
    const r = this.rec as Rec;
    const on = (uid: number | null) => uid !== null && shown.get(uid)?.messages === 1;
    if (!on(r.seats[seat])) return;
    const msg = JSON.stringify({ t: 'said', seat, id });
    for (const [ws, a] of this.sockets(Date.now())) if (r.seats.includes(a.uid) && on(a.uid)) ws.send(msg);
  }

  private async state(): Promise<RoomOut | undefined> {
    const shown = await this.display();
    const r = this.rec;
    if (!r) return;
    const season = seasonOf(Date.now());
    const player = (uid: number | null) => {
      if (uid === null) {
        if (r.mode !== 'bot' || !r.level) return null; // an open request's empty seat
        return {
          name: BOT_NAMES[r.level - 1],
          rating: byId.get(r.variant)?.levels[r.level - 1].rating ?? 0,
          level: r.level,
        };
      }
      const row = shown.get(uid);
      const p = row?.r == null ? START : row.season < season ? seed(row as typeof START) : (row as typeof START);
      return { name: row?.handle ?? '', rating: Math.round(p.r), ...(p.rd > 110 && { provisional: true }), uid };
    };
    return {
      t: 'state',
      variant: r.variant,
      opts: r.opts,
      moves: r.moves,
      seats: [player(r.seats[0]), player(r.seats[1])],
      clocks: this.clocks(),
      status: r.status,
      seq: r.moves.length,
      ...(r.end && { result: this.result() }),
    };
  }

  private display() {
    const r = this.rec as Rec;
    const ids = r.seats.filter((uid) => uid !== null);
    this.shown ??= db.shown(this.env.DB, ids, r.mode, r.variant, seasonOf(Date.now())).then(
      (rows) => new Map(rows.map((row) => [row.id, row])),
      (err) => {
        this.shown = undefined;
        throw err;
      },
    );
    return this.shown;
  }

  private moved(seq: number): RoomOut {
    const r = this.rec as Rec;
    const last = seq === r.moves.length - 1 && r.end;
    return { t: 'moved', seq, move: r.moves[seq], clocks: this.clocks(), ...(last && { result: this.result() }) };
  }

  private result() {
    const e = this.rec?.end;
    if (!e) return undefined;
    return { winner: e.result === 'p1' ? (0 as const) : e.result === 'p2' ? (1 as const) : null, reason: e.reason };
  }

  // The ms left per seat as the message leaves (protocol.ts), the running seat's counted down from `since`.
  private clocks(now = Date.now()): [number, number] {
    const r = this.rec as Rec;
    const s = this.running();
    const left = (i: Seat) => (i === s ? Math.max(0, r.left[i] - (now - (r.since as number))) : r.left[i]);
    return [left(0), left(1)];
  }

  private clock() {
    const r = this.rec as Rec;
    return r.clock === 'live' ? (byId.get(r.variant)?.clock ?? RELAXED) : RELAXED;
  }

  // The seat whose clock runs: only a human seat to move, and only once a move was played (8.1). A game that failed
  // the wake check has no position; its clocks stop where they stood when it ends "Rules updated" (T18).
  private running(): Seat | null {
    return (this.rec as Rec).since === null || this.broken ? null : (this.pos.turn() as Seat);
  }

  botSeat(): Seat | null {
    const r = this.rec as Rec;
    return r.mode !== 'bot' ? null : r.seats[0] === null ? 0 : 1;
  }

  private seat(uid: number): Seat | null {
    const i = (this.rec as Rec).seats.indexOf(uid);
    return i < 0 ? null : (i as Seat);
  }

  // Idle (P:135, B-5): an open request lives 24 hours; an active game without a move ends when the first mover's
  // initial time has passed, unless the bot's first move is already scheduled (B-24).
  private idleAt() {
    const r = this.rec as Rec;
    if (r.end || r.moves.length) return Number.POSITIVE_INFINITY;
    if (r.status === 'open') return r.createdAt + DAY;
    return r.bot.at === null ? (r.activeAt as number) + this.clock().initialMs : Number.POSITIVE_INFINITY;
  }

  // The earliest due item (design section 4); every state has one.
  private due() {
    const r = this.rec as Rec;
    const s = this.running();
    const times = [this.idleAt()];
    if (s !== null) times.push((r.since as number) + r.left[s]);
    if (r.bot.at !== null) times.push(r.bot.at);
    if (this.viewerDue) times.push(this.viewerAt + VIEWER_REPORT);
    if (r.end) times.push(r.end.purgeAt);
    return Math.min(...times);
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
  private broadcast(msg: RoomOut) {
    const text = JSON.stringify(msg);
    for (const [ws] of this.sockets(Date.now())) ws.send(text);
  }

  private viewers() {
    return this.sockets().filter(([, a]) => this.seat(a.uid) === null).length;
  }

  // Viewer counts (B-17): to every socket at once, to the Hub at most every 5 s, the last change sent from the alarm.
  private async viewersChanged(now: number) {
    this.broadcast({ t: 'viewers', n: this.viewers() });
    if (now >= this.viewerAt + VIEWER_REPORT) return this.report(now);
    this.viewerDue = true;
    await this.ctx.storage.setAlarm(this.due());
  }

  private report(now: number) {
    this.viewerAt = now;
    this.viewerDue = false;
    const sent = this.env.HUB.getByName('hub').report({ game: (this.rec as Rec).id, viewers: this.viewers() });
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
