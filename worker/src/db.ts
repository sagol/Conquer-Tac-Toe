// All SQL (plan 5, "SQL"): plain statements, every value bound. No upserts, and one trigger, 0002's age guard (4.3).
import { DAY } from 'engine/play';

type Status = { banned_until: number | null; deleted_at: number | null };
// The account's own settings (M5.1): language and privacy (concept 8, 10.1).
type Prefs = { locale: string | null; public_boards: number; show_online: number; messages: number };
export type User = { id: number; handle: string; created_at: number; google_sub: string | null } & Status & Prefs;
export type Session = User & { id_hash: string; expires_at: number };
export type Row = { key: string; value: string };

const sql = (db: D1Database, query: string, ...values: unknown[]) => db.prepare(query).bind(...values);
const USER =
  'id, handle, created_at, google_sub, banned_until, deleted_at, locale, public_boards, show_online, messages';
const SESSION = `SELECT ${USER.replace(/\w+/g, 'u.$&')}, s.id_hash, s.expires_at
  FROM sessions s JOIN users u ON u.id = s.user_id
  WHERE s.id_hash = ? AND s.gated = 1 AND u.age_checked_at IS NOT NULL`;
// gated = 1: a session only an M5.1 sign-in writes (D-26; 0002 defaults the column to 0).
const ADD_SESSION = 'INSERT INTO sessions (id_hash, user_id, expires_at, gated) VALUES (?, ?, ?, 1)';
// D-27: no email and no Google name; name holds the handle. Every account is created by a gated sign-in (D-26).
const ADD_USER = `INSERT INTO users (id, google_sub, handle, name, created_at, age_checked_at) VALUES (?, ?, ?, ?, ?, ?)
  RETURNING ${USER}`;
// A known account's first gated sign-in sets the gate time once; later ones keep it.
const GATED = 'UPDATE users SET age_checked_at = ? WHERE id = ? AND age_checked_at IS NULL';
const SCRUB = `UPDATE users SET google_sub = NULL, email = NULL, age_checked_at = NULL, locale = NULL, public_boards = 0,
  show_online = 0, messages = 0, handle = 'deleted-' || id, name = 'deleted-' || id WHERE id = ?`;
const RELEASE_SUB = 'UPDATE users SET google_sub = NULL WHERE google_sub = ? AND deleted_at IS NOT NULL';
const USER_BY_SUB = `SELECT ${USER} FROM users WHERE google_sub = ?`;
const AUDIT = "INSERT INTO audit_log (actor, action, data, at) VALUES (?, 'settings', ?, ?)";

export const session = (db: D1Database, hash: string) => sql(db, SESSION, hash).first<Session>();

// The statement that deletes a session: logout runs it alone, a sign-in batches it.
export const endSession = (db: D1Database, hash: string) => sql(db, 'DELETE FROM sessions WHERE id_hash = ?', hash);

// A sign-in's new session, in one batch with the deletion of the one the browser presented ('' when none) and the
// account's gate time (GATED).
export const swapSession = (db: D1Database, old: string, hash: string, uid: number, now: number, expires: number) =>
  db.batch([endSession(db, old), sql(db, GATED, now, uid), sql(db, ADD_SESSION, hash, uid, expires)]);

// The cron's expiry of sessions, flow records and handle offers (4.1).
export const expire = async (db: D1Database, table: 'sessions' | 'oauth_flows' | 'handle_offers', now: number) =>
  (await sql(db, `DELETE FROM ${table} WHERE expires_at <= ?`, now).run()).meta.changes;
// D1 reports a constraint clash only in its error text.
export const isUnique = (err: unknown) => /UNIQUE/.test(String(err));

// One eligible gate answer (D-26): written by the gate, consumed once by the callback before the code exchange.
export const addFlow = (db: D1Database, hash: string, expires: number) =>
  sql(db, 'INSERT INTO oauth_flows (id_hash, expires_at) VALUES (?, ?)', hash, expires).run();
export const takeFlow = (db: D1Database, hash: string, now: number) =>
  sql(db, 'DELETE FROM oauth_flows WHERE id_hash = ? AND expires_at > ? RETURNING id_hash', hash, now).first();

// D-25's data steps for one account, in order, as one transaction: its sessions, notifications, blocks and handle
// offers, then the identity and preferences. The room and Hub steps arrive with M6 and M7, the learning rows with the
// milestones that add their tables, and the routes and the cron's resumption with M9 and M11.
export const deleteAccount = (db: D1Database, id: number) =>
  db.batch([
    sql(db, 'DELETE FROM sessions WHERE user_id = ?', id),
    sql(db, 'DELETE FROM notifications WHERE user_id = ?', id),
    sql(db, 'DELETE FROM blocks WHERE user_id = ?1 OR blocked_id = ?1', id),
    sql(db, 'DELETE FROM handle_offers WHERE user_id = ?', id),
    sql(db, SCRUB, id),
  ]);

// D-25: a deleted account gives up its Google subject, so the same Google account signs up afresh. One round trip:
// the release, then the read of the live row.
export const userBySub = async (db: D1Database, sub: string): Promise<User | null> =>
  (await db.batch<User>([sql(db, RELEASE_SUB, sub), sql(db, USER_BY_SUB, sub)]))[1].results[0] ?? null;

export const userByHandle = (db: D1Database, handle: string) =>
  sql(db, `SELECT ${USER} FROM users WHERE handle = ?`, handle).first<User>();

export const addUser = (db: D1Database, id: number, sub: string | null, handle: string, now: number) =>
  sql(db, ADD_USER, id, sub, handle, handle, now, now).first<User>();

// GET /api/handles (D-27): the account's offers replaced by these, each live until `expires`.
const OFFER = 'INSERT INTO handle_offers (user_id, handle, expires_at) VALUES (?, ?, ?)';
export const offerHandles = (db: D1Database, uid: number, handles: string[], expires: number) =>
  db.batch([
    sql(db, 'DELETE FROM handle_offers WHERE user_id = ?', uid),
    ...handles.map((h) => sql(db, OFFER, uid, h, expires)),
  ]);

// The account's own settings (PUT /api/me), on a live account only, and a handle only while it is a live offer to this
// account, checked in the same statement (D-27): otherwise null. A pick leaves the offers live, so the account may pick
// again among them until they expire, within HANDLE_LIMIT. A taken handle throws a UNIQUE error; name follows handle.
const OFFERED =
  'AND EXISTS (SELECT 1 FROM handle_offers o WHERE o.user_id = users.id AND o.handle = ? AND o.expires_at > ?)';
export function updateMe(db: D1Database, id: number, values: Partial<Prefs & { handle: string }>, now: number) {
  const columns = { ...values, ...(values.handle !== undefined && { name: values.handle }) };
  const set = Object.keys(columns).map((key) => `${key} = ?`);
  const offer = values.handle !== undefined ? [values.handle, now] : [];
  const query = `UPDATE users SET ${set} WHERE id = ? AND deleted_at IS NULL ${offer.length ? OFFERED : ''}`;
  return sql(db, `${query} RETURNING ${USER}`, ...Object.values(columns), id, ...offer).first<User>();
}

const ROWS = 'SELECT key, value FROM settings';
export const settingRows = (db: D1Database) => db.prepare(ROWS).all<Row>();

// One transaction: each key's row replaced by DELETE then INSERT, one audit row naming the Access subject, then the
// rows as the write left them, the batch's last result.
export const writeSettings = (db: D1Database, values: Record<string, unknown>, actor: string, now: number) =>
  db.batch<Row>([
    ...Object.entries(values).flatMap(([key, value]) => [
      sql(db, 'DELETE FROM settings WHERE key = ?', key),
      sql(db, 'INSERT INTO settings (key, value) VALUES (?, ?)', key, JSON.stringify(value)),
    ]),
    sql(db, AUDIT, actor, JSON.stringify(values), now),
    db.prepare(ROWS),
  ]);

export const ping = async (db: D1Database) => db.prepare('SELECT 1').first();

// The seats as the room reads them (M6, B-26; section 8): handle, message setting, account age and deletion, the
// newest rating_log seq in the pool (any variant, 0 when none) and the newest ratings row of the pool and variant up
// to a season (any season for the result), which the room seeds when it is older. The display and the result share it.
type Stats = Record<
  'rd' | 'vol' | 'last_at' | 'games' | 'wins' | 'losses' | 'draws' | 'streak' | 'best_streak',
  number
>;
export type SeatRow = Stats & {
  id: number;
  handle: string;
  messages: number;
  created_at: number;
  deleted_at: number | null;
  seq: number;
  r: number | null; // null: no ratings row yet
  season: number;
};
const SEATS = `SELECT u.id, u.handle, u.messages, u.created_at, u.deleted_at,
  (SELECT COALESCE(MAX(seq), 0) FROM rating_log WHERE user_id = u.id AND pool = ?2) AS seq,
  r.season, r.r, r.rd, r.vol, r.last_at, r.games, r.wins, r.losses, r.draws, r.streak, r.best_streak
  FROM users u LEFT JOIN ratings r ON r.user_id = u.id AND r.pool = ?2 AND r.variant = ?3 AND r.season = (SELECT MAX(season)
    FROM ratings WHERE user_id = u.id AND pool = ?2 AND variant = ?3 AND season <= ?4)
  WHERE u.id IN (SELECT value FROM json_each(?1))`;
const seats = (db: D1Database, ids: (number | null)[], pool: string, variant: string, season: number) =>
  sql(db, SEATS, JSON.stringify(ids.filter((id) => id !== null)), pool, variant, season);
export const shown = async (...args: Parameters<typeof seats>) => (await seats(...args).all<SeatRow>()).results;

// The game's side of the result read (section 8): its guard row, its games row (status null when there is none) and,
// for two human seats, the pair limit (B-28): the most rated PvP pair games already in one 24 h window that holds the
// game's end. A window can always slide right to start at a game or at the end itself, so those are its only starts.
// Applied in end order this is the count of the 24 h before the end; applied in any order no window passes five.
// `near` is materialized and read through games_pair (migration 0003), so a result reads the pair's games only.
export type Game = {
  ended: number;
  status: string | null;
  p1_delta: number | null;
  p2_delta: number | null;
  pair: number;
};
const GAME = `WITH near AS MATERIALIZED (SELECT ended_at FROM games WHERE ?2 IS NOT NULL AND ?3 IS NOT NULL AND rated = 1 AND mode = 'pvp'
    AND ended_at > ?4 - ?5 AND ended_at < ?4 + ?5 AND id != ?1 AND ((p1 = ?2 AND p2 = ?3) OR (p1 = ?3 AND p2 = ?2)))
  SELECT EXISTS (SELECT 1 FROM game_ends WHERE game_id = ?1) AS ended, g.status, g.p1_delta, g.p2_delta,
  (SELECT MAX(n) FROM (SELECT (SELECT COUNT(*) FROM near WHERE ended_at >= s.at AND ended_at < s.at + ?5) AS n
    FROM (SELECT ?4 AS at UNION ALL SELECT ended_at FROM near WHERE ended_at <= ?4) s)) AS pair
  FROM (SELECT 1) LEFT JOIN games g ON g.id = ?1`;

// One snapshot (section 8, step 1): the game and its seats, each seat's newest ratings row in any season.
export async function resultRead(
  db: D1Database,
  id: string,
  ids: (number | null)[],
  pool: string,
  variant: string,
  at: number,
) {
  const read = [sql(db, GAME, id, ids[0], ids[1], at, DAY), seats(db, ids, pool, variant, Number.MAX_SAFE_INTEGER)];
  const [g, s] = await db.batch(read);
  return { game: g.results[0] as Game, seats: s.results as SeatRow[] };
}

// A zero-move end (B-20): the conditional UPDATE and, in the same batch, the status it left.
export async function zeroEnd(db: D1Database, row: Record<string, unknown>, id: string, from: string) {
  const status = sql(db, 'SELECT status FROM games WHERE id = ?', id);
  const [u, s] = await db.batch<{ status: string }>([update(db, 'games', row, { id, status: from }), status]);
  return { changed: u.meta.changes > 0, status: s.results[0]?.status ?? null };
}

// The result batch's statements (section 8, step 3), every value bound; no upserts.
// A notification only for an account not deleted when the batch commits (B-25: D-25 deletes them in one batch).
export const notify = (db: D1Database, user: number, kind: string, data: string, at: number) => {
  const live = { where: 'EXISTS (SELECT 1 FROM users WHERE id = ? AND deleted_at IS NULL)', values: [user] };
  return insert(db, 'notifications', { user_id: user, kind, data, created_at: at }, live);
};
// A row; with a guard, an INSERT ... SELECT that adds it only while the guard holds.
export const insert = (db: D1Database, table: string, row: Record<string, unknown>, guard?: Guard) => {
  const q = Object.keys(row).map(() => '?');
  const tail = guard ? `SELECT ${q} WHERE ${guard.where}` : `VALUES (${q})`;
  return sql(db, `INSERT INTO ${table} (${Object.keys(row)}) ${tail}`, ...Object.values(row), ...(guard?.values ?? []));
};
export const update = (db: D1Database, table: string, row: Record<string, unknown>, where: Record<string, unknown>) =>
  sql(
    db,
    `UPDATE ${table} SET ${Object.keys(row).map((k) => `${k} = ?`)} WHERE ${Object.keys(where)
      .map((k) => `${k} = ?`)
      .join(' AND ')}`,
    ...Object.values(row),
    ...Object.values(where),
  );

// Admission (P:133): the checks an admitting write carries in its own statement, so concurrent creates, joins and
// rematches cannot pass them together. Each user in `adds` holds fewer than `limit` open or active games besides this
// one (two counts on games_p1_state and games_p2_state, migration 0004; bot games included); every user in `all` is live and not banned (auth.ts). The limit is
// settings().game_limit, bound like every value.
const COUNT = `(SELECT COUNT(*) FROM games WHERE p1 = ? AND status IN ('open','active') AND id != ?)
  + (SELECT COUNT(*) FROM games WHERE p2 = ? AND status IN ('open','active') AND id != ?)`;
const LIVE = 'EXISTS (SELECT 1 FROM users WHERE id = ? AND deleted_at IS NULL AND COALESCE(banned_until, 0) <= ?)';
type Guard = { where: string; values: unknown[] };
function admission(id: string, adds: number[], all: number[], limit: number, now: number): Guard {
  const where = [...adds.map(() => `${COUNT} < ?`), ...all.map(() => LIVE)].join(' AND ');
  return { where, values: [...adds.flatMap((u) => [u, id, u, id, limit]), ...all.flatMap((u) => [u, now])] };
}

// Create's and a rematch's insert of a new row (P:129); its columns are those the result later writes over (finish.ts).
// True when the admission let it in.
export async function createGame(
  db: D1Database,
  row: Record<string, unknown> & { id: string },
  humans: number[],
  limit: number,
  now: number,
) {
  return (await insert(db, 'games', row, admission(row.id, humans, humans, limit, now)).run()).meta.changes > 0;
}

// The join's write (P:131): the limit for the joiner only, the live and ban checks for both users.
export async function joinGame(
  db: D1Database,
  id: string,
  seats: [number, number],
  joiner: number,
  limit: number,
  now: number,
) {
  const a = admission(id, [joiner], seats, limit, now); // the seats are the joiner and the creator
  const query = `UPDATE games SET p1 = ?, p2 = ?, status = 'active' WHERE id = ? AND status = 'open' AND ${a.where}`;
  return (await sql(db, query, ...seats, id, ...a.values).run()).meta.changes > 0;
}

// The read after an admitting write that changed no row or threw (P:133): the row, and who the admission refused. A
// missing, deleted or banned user is `forbidden`, which wins; a count at the limit is `limit`, for `adds` only, so a
// lowered game_limit never refuses a join's creator (P:131). A refusal is never retried as transient.
export type Refusal = 'limit' | 'forbidden';
export type GameRow = {
  p1: number | null;
  p2: number | null;
  status: string;
  result: string | null;
  reason: string | null;
  ended_by: string | null;
  ended_at: number | null;
};
const ADMITTED = 'SELECT p1, p2, status, result, reason, ended_by, ended_at FROM games WHERE id = ?';
const ADMITS = `SELECT deleted_at, banned_until, ${COUNT} AS n FROM users WHERE id = ?`;
const ALIVE = 'SELECT deleted_at, banned_until FROM users WHERE id = ?'; // a join's creator: no count is compared (P:131)
export async function admitted(db: D1Database, id: string, adds: number[], all: number[], limit: number, now: number) {
  const reads = all.map((u) => (adds.includes(u) ? sql(db, ADMITS, u, id, u, id, u) : sql(db, ALIVE, u)));
  const [game, ...users] = await db.batch([sql(db, ADMITTED, id), ...reads]);
  const refused = new Map<number, Refusal>();
  for (const [i, u] of all.entries()) {
    const s = users[i].results[0] as (Status & { n: number }) | undefined;
    if (!s || s.deleted_at !== null || (s.banned_until ?? 0) > now) refused.set(u, 'forbidden');
    else if (adds.includes(u) && s.n >= limit) refused.set(u, 'limit');
  }
  return { row: (game.results[0] as GameRow | undefined) ?? null, refused };
}

// D-23 (P:81): the seats of a new bot game, the human's from the parity of their done bot games in the variant: even
// in p1, odd in p2, both counts covered by migration 0004's indexes. ML leaves lesson games out.
const PARITY = `SELECT (SELECT COUNT(*) FROM games WHERE p1 = ?1 AND mode = 'bot' AND status = 'done' AND variant = ?2)
  + (SELECT COUNT(*) FROM games WHERE p2 = ?1 AND mode = 'bot' AND status = 'done' AND variant = ?2) AS n`;
type Seats = [number | null, number | null];
export const botSeats = async (db: D1Database, uid: number, variant: string): Promise<Seats> =>
  ((await sql(db, PARITY, uid, variant).first<{ n: number }>())?.n ?? 0) % 2 ? [null, uid] : [uid, null];

// A block in either direction (P:83): a rematch of the pair is refused.
const BLOCKED =
  'SELECT EXISTS (SELECT 1 FROM blocks WHERE (user_id = ?1 AND blocked_id = ?2) OR (user_id = ?2 AND blocked_id = ?1)) AS b';
export const blocked = async (db: D1Database, a: number, b: number) =>
  (await sql(db, BLOCKED, a, b).first<{ b: number }>())?.b === 1;

// The Hub's reads (M7). The user's open and active games in either seat, on migration 0004's indexes.
const SEATED = `SELECT id FROM games WHERE p1 = ?1 AND status IN ('open', 'active')
  UNION SELECT id FROM games WHERE p2 = ?1 AND status IN ('open', 'active')`;
export const seated = async (db: D1Database, uid: number) =>
  (await sql(db, SEATED, uid).all<{ id: string }>()).results.map((row) => row.id);

// Users for the online list: handle, setting and the PvP rating of the variant they were last rated in, the row with
// the pool's highest seq. A deleted or banned user, or one without a live session, has no row.
type Profile = Pick<SeatRow, 'id' | 'handle' | 'r' | 'rd' | 'vol' | 'season'> & { show_online: number };
const PROFILES = `SELECT u.id, u.handle, u.show_online, r.season, r.r, r.rd, r.vol
  FROM users u LEFT JOIN ratings r ON r.rowid =
    (SELECT rowid FROM ratings WHERE user_id = u.id AND pool = 'pvp' ORDER BY seq DESC LIMIT 1)
  WHERE u.id IN (SELECT value FROM json_each(?1)) AND u.deleted_at IS NULL AND COALESCE(u.banned_until, 0) <= ?2
    AND EXISTS (SELECT 1 FROM sessions WHERE user_id = u.id AND expires_at > ?2)`;
export const profiles = async (db: D1Database, ids: number[], now: number) =>
  (await sql(db, PROFILES, JSON.stringify(ids), now).all<Profile>()).results;
