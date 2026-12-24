import { DurableObject } from 'cloudflare:workers';
import { DAY } from 'engine/play';
import { type HubOut, parseHub } from 'engine/protocol';
import { seasonOf } from 'engine/rating';
import * as db from './db.ts';
import { logged, within } from './http.ts';
import { type Att, accept, FRESH, fault, gate, KEEP, LONGEST, lease, open, player, REVOKED, type Rec } from './room.ts';

// Hub (plan 4.1 to 4.3; M7 design note), the one instance, env.HUB.getByName('hub'): who is online, the lobby's games,
// and the calls owed to rooms after a logout, a ban or a restore. Everything in memory comes back from its storage, the
// sockets' attachments and D1.
const FLUSH = 500; // between two sends to the sockets (P:216)
const RETRY = 2_000; // after a failed read
const STALE = 60_000; // a user's row is read again after this, which repairs a lost refresh() (4.2)
const BEAT = 300_000; // the longest the alarm waits while a socket is connected
const SETTLE = LONGEST + 60_000; // a reconcile lasts longer than a room's longest report lease (5.3)
const CALLS = 50; // room calls in one invocation (A-20)
const WAIT = 5_000; // for the calls of one alarm run
const PAGE = 200; // games in one page of the reconcile (P:888)
const TOP = 50; // names on the online list
const AFTER = 3_600_000; // how long a finished game's seats are taken to be still there, for say and rematch
const HERE = 'hub'; // the `room` of a revoke's stored call to the Hub's own sockets

// A room's report (5.1): its counts, best-effort, or an acknowledged one, kept as the game's lobby entry. An end's `at`
// is the time its result was applied, which the reconcile reads (P:888).
type Counts = { game: string; move: number; viewers: number };
type Entry = Counts &
  Pick<Rec, 'variant' | 'seats' | 'mode' | 'level' | 'rating' | 'opts'> & {
    kind: 'open' | 'join' | 'end';
    at: number;
    lost: boolean;
  };
export type Report = Counts | Entry;
type User = { top: ReturnType<typeof player> | null; at: number }; // `top`: shown online; `at`: when it was read
type Call = { room: string; uid: number; tries: number };
type Run = { T: number; R: number; cursor: [number, string]; end: boolean };

// `calls`: a room's revoke(uid), its reapply() for uid 0, the Hub's own refresh(uid), its `room` being HERE, or a logout
// to finish, its `room` being s:<session hash>.
const TABLES = `CREATE TABLE IF NOT EXISTS ended (id TEXT PRIMARY KEY, at INTEGER NOT NULL, lost INTEGER NOT NULL, p1 INTEGER, p2 INTEGER) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS ended_at ON ended (at, id);
  CREATE TABLE IF NOT EXISTS calls (room TEXT, uid INTEGER, at INTEGER NOT NULL, tries INTEGER NOT NULL, PRIMARY KEY (room, uid)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS actions (uid INTEGER, kind TEXT, at INTEGER, until INTEGER, PRIMARY KEY (uid, kind, at)) WITHOUT ROWID`;
const ENDED = `INSERT INTO ended VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (id) DO UPDATE SET at = excluded.at, lost = excluded.lost WHERE excluded.at > at RETURNING id`;
const GONE = 'SELECT 1 FROM ended WHERE id = ?';
const LATELY = 'SELECT id FROM ended WHERE at > ? AND ? IN (p1, p2)';
const DUE = `SELECT room, uid, tries FROM calls WHERE at <= ?
  ORDER BY room LIKE 's:%' DESC, room = '${HERE}' DESC, uid = 0, at LIMIT ${CALLS}`;
const OWED = `SELECT (SELECT MIN(at) FROM calls) AS call,
  (SELECT MIN(at) FROM (SELECT MIN(at) AS at FROM ended UNION ALL SELECT MIN(at) FROM actions)) AS row`;
const PAGED = `SELECT id, at FROM ended WHERE (at, id) > (?, ?) AND at < ? ORDER BY at, id LIMIT ${PAGE}`;

export class Hub extends DurableObject<Env> {
  private games = new Map<string, Entry>();
  private users = new Map<number, User>(); // of the connected users; load() fills it
  private asked = new WeakSet<WebSocket>(); // sockets whose hello was taken
  private sent?: string; // the presence every ready socket has, if they all have the same
  private busy = false; // a flush is waiting or running
  private next = 0; // no flush starts before this
  private beat = 0; // the alarm's next run at the latest while a socket is connected; 0 after a start
  private sql = this.ctx.storage.sql;
  private kv = this.ctx.storage.kv;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.sql.exec(TABLES);
    for (const [, e] of this.kv.list<Entry>({ prefix: 'game:' })) this.games.set(e.game, e);
  }

  // Sockets

  async fetch(req: Request) {
    const first = !this.ctx.getWebSockets().length;
    const res = accept(this.ctx, req);
    if (first && res.webSocket) await this.arm(); // the beat starts
    return res;
  }

  // The first hello makes a socket ready; the queue comes with the lobby.
  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const a = gate(ws, data, Date.now());
    if (!a) return;
    const msg = typeof data === 'string' ? parseHub(data) : undefined;
    if (!msg) return fault(ws, 'illegal', 'Bad message');
    if (msg.t !== 'hello' || a.seen !== undefined || this.asked.has(ws)) return fault(ws, 'forbidden', 'Not now');
    this.asked.add(ws);
    const read = await this.load(ws).then(() => true, logged('hub', 'hello'));
    if (!read) return ws.close(1011, 'unavailable');
    this.schedule();
    if (!this.sockets(a.uid).some(([w]) => w === ws)) return; // closed, revoked or expired meanwhile
    ws.serializeAttachment({ ...a, seen: 0 } satisfies Att);
    this.sent = undefined; // the others have an older one
    ws.send(this.presence());
  }

  async webSocketClose(ws: WebSocket) {
    const { uid, seen } = ws.deserializeAttachment() as Att;
    if (!this.sockets(uid).length) this.users.delete(uid);
    if (seen !== undefined) this.schedule();
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }

  // The one way to the sockets, so an expired one is closed before every send.
  private sockets(uid?: number) {
    return open(this.ctx, Date.now(), uid);
  }

  private ready() {
    return this.sockets().filter(([, a]) => a.seen !== undefined);
  }

  // Reads the user of a socket saying hello, who needs the session and ban check, and every ready user whose entry is
  // missing or old (4.2). An entry is stored only over the one noted before the read, and only for that very socket or
  // a ready one, so a refresh() during the read is not undone.
  private async load(asks?: WebSocket) {
    const now = Date.now();
    const old = (uid: number) => (this.users.get(uid)?.at ?? 0) <= now - STALE;
    const due = this.sockets().filter(([ws, a]) => ws === asks || (a.seen !== undefined && old(a.uid)));
    const noted = new Map(due.map(([, { uid }]) => [uid, this.users.get(uid)]));
    if (!noted.size) return;
    const read = await db.profiles(this.env.DB, [...noted.keys()], now);
    const rows = new Map(read.map((row) => [row.id, row]));
    for (const [id, was] of noted) {
      const row = rows.get(id);
      if (!row) this.refresh(id);
      else if (this.users.get(id) === was && this.sockets(id).some(([ws, a]) => ws === asks || a.seen !== undefined))
        this.users.set(id, { top: row.show_online ? player(id, row, seasonOf(now)) : null, at: now });
    }
  }

  // The user's sockets close, and their next hello reads the row afresh: after PUT /api/me, a revoke or a failed check.
  refresh(uid: number) {
    this.users.delete(uid);
    for (const [ws] of this.sockets(uid)) ws.close(REVOKED, 'revoked');
    this.schedule();
  }

  // Everyone with a ready socket counts; the list names those who opted in, by rating (4.4).
  private presence() {
    const online = new Set(this.ready().map(([, a]) => a.uid));
    const top = [...online].flatMap((uid) => this.users.get(uid)?.top ?? []);
    top.sort((a, b) => b.rating - a.rating || (a.name < b.name ? -1 : 1));
    return JSON.stringify({ t: 'presence', online: online.size, top: top.slice(0, TOP) } satisfies HubOut);
  }

  // One flush at a time, FLUSH after the last one, or RETRY after a failed read (4.3).
  private schedule() {
    if (this.busy) return;
    this.busy = true;
    setTimeout(() => this.flush(), Math.max(0, this.next - Date.now()));
  }

  // Reads the users that are due, then sends a presence that is new; nothing goes out while that read fails.
  private async flush() {
    let wait = FLUSH;
    try {
      await this.load();
      const text = this.presence();
      if (text !== this.sent) for (const [ws] of this.ready()) ws.send(text);
      this.sent = text;
    } catch (err) {
      wait = RETRY;
      logged('hub', 'flush')(err);
    }
    this.busy = false;
    this.next = Date.now() + wait;
    if (wait === RETRY) this.schedule();
  }

  // Reports

  // Each rule only moves an entry forward, so a late older report changes nothing (5.1). The answer waits for the write.
  async report(r: Report): Promise<true> {
    const e = this.games.get(r.game);
    if (!('kind' in r)) {
      if (e && (r.move > e.move || r.viewers !== e.viewers)) this.keep({ ...e, ...r, move: Math.max(r.move, e.move) });
    } else if (r.kind === 'end') await this.end(r);
    else if (e ? e.kind === 'open' && r.kind === 'join' : !this.sql.exec(GONE, r.game).toArray().length)
      this.keep({ ...r, move: Math.max(r.move, e?.move ?? 0) });
    return true;
  }

  private keep(e: Entry) {
    this.kv.put(`game:${e.game}`, e);
    this.games.set(e.game, e);
  }

  // The entry goes; its row waits 31 days for a reconcile, and one under way is owed the call at once (P:888). Nothing
  // is awaited in between, or a late report let in there would find the entry and store it again.
  private async end({ game, at, lost, seats }: Entry) {
    const stored = this.store(() => {
      this.kv.delete(`game:${game}`);
      const run = this.run();
      const news = this.sql.exec(ENDED, game, at, +lost, ...seats).toArray().length;
      if (news && run && run.T <= at && at < run.R) this.owe([game], 0, Date.now());
    });
    this.games.delete(game);
    await stored;
  }

  // Calls owed

  // Logout (5.2): stored first, then the session deleted and the sockets closed; the alarm repeats both until done.
  async logout(uid: number, hash: string): Promise<boolean> {
    const room = `s:${hash}`;
    await this.store(() => this.owe([room], uid, Date.now() + RETRY));
    return this.call({ room, uid, tries: 0 });
  }

  // Closes the user's sockets here and in their games' rooms (P:226): at once, waiting a second at most for the rooms,
  // and once more from the alarm in 10 s, by when no upgrade checked before the revoke is still accepted.
  async revoke(uid: number): Promise<true> {
    this.refresh(uid);
    const rooms = new Set(await db.seated(this.env.DB, uid));
    for (const e of this.games.values()) if (e.seats.includes(uid)) rooms.add(e.game);
    for (const { id } of this.sql.exec<{ id: string }>(LATELY, Date.now() - AFTER, uid)) rooms.add(id);
    rooms.add(HERE);
    await this.store(() => this.owe(rooms, uid, Date.now() + 2 * FRESH));
    const calls = [...rooms].slice(0, CALLS).map((id) => this.make(id, uid).catch(logged('hub', 'revoke')));
    await within(1_000, Promise.all(calls));
    return true;
  }

  // The call a row of `calls` stands for. Async, so an id the namespace refuses is a failed call like any other.
  private async make(room: string, uid: number): Promise<boolean> {
    if (room.startsWith('s:')) {
      await db.endSession(this.env.DB, room.slice(2)).run();
      return this.revoke(uid);
    }
    if (room === HERE) {
      this.refresh(uid);
      return true;
    }
    const stub = this.env.ROOMS.get(this.env.ROOMS.idFromString(room));
    return uid ? stub.revoke(uid) : stub.reapply();
  }

  private owe(rooms: Iterable<string>, uid: number, at: number) {
    for (const room of rooms) this.sql.exec('INSERT OR REPLACE INTO calls VALUES (?, ?, ?, 0)', room, uid, at);
  }

  // One try of a stored call. Its next lease is stored before the call, and only the row that still holds that lease
  // goes, so a call owed again meanwhile stays.
  private async call({ room, uid, tries }: Call): Promise<boolean> {
    const next = lease({ tries }, Date.now());
    this.sql.exec('UPDATE calls SET at = ?, tries = ? WHERE room = ? AND uid = ?', next.at, next.tries, room, uid);
    if (!(await this.make(room, uid).catch(logged('hub', 'call')))) return false;
    const row = [room, uid, next.at, next.tries];
    this.sql.exec('DELETE FROM calls WHERE room = ? AND uid = ? AND at = ? AND tries = ?', ...row);
    return true;
  }

  // The one way to write a row that needs the alarm: both are one commit (5.2). Not async: a write or an alarm that
  // fails throws here, with nothing stored.
  private store(write: () => unknown) {
    let armed: Promise<void> | undefined;
    this.ctx.storage.transactionSync(() => {
      write();
      armed = this.arm();
    });
    return armed;
  }

  // The alarm for the earliest thing owed, read from storage as it is now: a page of the reconcile, a call, the oldest
  // row's 31 days, rounded up to a whole day so the prune runs once a day, and the beat while a socket is connected.
  private arm() {
    const { call, row } = this.sql.exec<{ call: number | null; row: number | null }>(OWED).one();
    const run = this.run();
    const inf = Number.POSITIVE_INFINITY;
    const page = run && !run.end ? 0 : inf;
    const prune = row === null ? inf : Math.ceil((row + KEEP) / DAY) * DAY;
    const beat = this.ctx.getWebSockets().length ? this.beat : inf;
    const next = Math.min(page, call ?? inf, prune, beat);
    if (next < inf) return this.ctx.storage.setAlarm(Math.max(next, Date.now()));
  }

  // In order (5.3): the beat, the calls due, the prune, a page of the reconcile with the next alarm. A logout runs alone,
  // since its revoke makes room calls of its own. Nothing about a reconcile is held across the wait for the calls.
  async alarm() {
    this.beat = Date.now() + BEAT;
    this.schedule();
    const due = this.sql.exec<Call>(DUE, Date.now()).toArray();
    const calls = due.slice(0, due[0]?.room.startsWith('s:') ? 1 : CALLS).map((row) => this.call(row));
    await within(WAIT, Promise.all(calls)); // a later answer still ends its row
    for (const table of ['ended', 'actions']) this.sql.exec(`DELETE FROM ${table} WHERE at <= ?`, Date.now() - KEEP);
    await this.store(() => this.page());
  }

  // Reconcile after a restore to T (P:888), and the account actions M11 runs again

  private run() {
    return this.kv.get<Run>('reconcile');
  }

  private page() {
    const run = this.run();
    if (!run || run.end) return;
    const rows = this.sql.exec<{ id: string; at: number }>(PAGED, ...run.cursor, run.R).toArray();
    const ids = rows.map((row) => row.id);
    this.owe(ids, 0, Date.now());
    const last = rows.at(-1);
    this.kv.put('reconcile', { ...run, cursor: last ? [last.at, last.id] : run.cursor, end: rows.length < PAGE });
  }

  // Done once every game was called and SETTLE has passed, by when a room whose end report was pending has sent it.
  private done(run: Run) {
    const owed = this.sql.exec('SELECT 1 FROM calls WHERE uid = 0 LIMIT 1').toArray().length;
    return run.end && !owed && Date.now() >= run.R + SETTLE;
  }

  // Starts a run at every call, from the earlier T while the last one is not done, and answers its start, R: every
  // result applied in [T, R) is applied again.
  async reconcile(T: number): Promise<number> {
    const R = Date.now();
    await this.store(() => {
      const last = this.run();
      const from = last && !this.done(last) ? Math.min(T, last.T) : T;
      this.kv.put('reconcile', { T: from, R, cursor: [from, ''], end: false } satisfies Run);
    });
    return R;
  }

  // The run as it stands, with the games it found lost; never starts one. An unfinished one is armed again.
  async reconciled() {
    const run = this.run();
    if (!run) return null;
    const done = this.done(run);
    if (!done) await this.arm();
    const lost = this.sql.exec<{ id: string }>('SELECT id FROM ended WHERE lost = 1 AND at >= ?', run.T).toArray();
    return { T: run.T, R: run.R, done, lost: lost.map((row) => row.id) };
  }

  async account(uid: number, kind: 'deleted' | 'ban', at: number, until: number | null): Promise<void> {
    const row = [uid, kind, at, until];
    await this.store(() => this.sql.exec('INSERT OR REPLACE INTO actions VALUES (?, ?, ?, ?)', ...row));
  }

  async actions(since: number) {
    type Action = { uid: number; kind: 'deleted' | 'ban'; at: number; until: number | null };
    return this.sql.exec<Action>('SELECT uid, kind, at, until FROM actions WHERE at >= ? ORDER BY at', since).toArray();
  }
}
