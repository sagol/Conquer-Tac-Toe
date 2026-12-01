// All SQL (plan 5, "SQL"): plain statements, every value bound. No triggers and no upserts (4.3).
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
  FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ? AND u.age_checked_at IS NOT NULL`;
const ADD_SESSION = 'INSERT INTO sessions (id_hash, user_id, expires_at) VALUES (?, ?, ?)';
// D-27: no email and no Google name; name holds the handle.
const ADD_USER = `INSERT INTO users (id, google_sub, handle, name, created_at) VALUES (?, ?, ?, ?, ?) RETURNING ${USER}`;
const RELEASE_SUB = 'UPDATE users SET google_sub = NULL WHERE google_sub = ? AND deleted_at IS NOT NULL';
const USER_BY_SUB = `SELECT ${USER} FROM users WHERE google_sub = ?`;
const AUDIT = "INSERT INTO audit_log (actor, action, data, at) VALUES (?, 'settings', ?, ?)";

export const session = (db: D1Database, hash: string) => sql(db, SESSION, hash).first<Session>();

// The statement that deletes a session: logout runs it alone, a sign-in batches it.
export const endSession = (db: D1Database, hash: string) => sql(db, 'DELETE FROM sessions WHERE id_hash = ?', hash);

// A sign-in's new session, in one batch with the deletion of the one the browser presented ('' when none) and the
// account's first gate time (D-26): every sign-in passed the gate, so it is set once and kept.
export const swapSession = (db: D1Database, old: string, hash: string, uid: number, now: number, expires: number) =>
  db.batch([
    endSession(db, old),
    sql(db, 'UPDATE users SET age_checked_at = ? WHERE id = ? AND age_checked_at IS NULL', now, uid),
    sql(db, ADD_SESSION, hash, uid, expires),
  ]);

// The cron's expiry of sessions and flow records (4.1).
export const expire = async (db: D1Database, table: 'sessions' | 'oauth_flows', now: number) =>
  (await sql(db, `DELETE FROM ${table} WHERE expires_at <= ?`, now).run()).meta.changes;
// D1 reports a constraint clash only in its error text.
export const isUnique = (err: unknown) => /UNIQUE/.test(String(err));

// One eligible gate answer (D-26): written by the gate, consumed once by the callback before the code exchange.
export const addFlow = (db: D1Database, hash: string, expires: number) =>
  sql(db, 'INSERT INTO oauth_flows (id_hash, expires_at) VALUES (?, ?)', hash, expires).run();
export const takeFlow = (db: D1Database, hash: string, now: number) =>
  sql(db, 'DELETE FROM oauth_flows WHERE id_hash = ? AND expires_at > ? RETURNING id_hash', hash, now).first();

// D-25's data steps for one account, in order, as one transaction: its sessions, notifications and blocks, then the
// identity and preferences. The room and Hub steps arrive with M6 and M7, and the learning rows with the milestones
// that add their tables. The cron finishes every deletion that has not run to the end (deleted_at set, handle not yet
// deleted-<id>).
export const unfinishedDeletions = async (db: D1Database) =>
  (
    await db
      .prepare("SELECT id FROM users WHERE deleted_at IS NOT NULL AND handle <> 'deleted-' || id")
      .all<{ id: number }>()
  ).results;
export const deleteAccount = (db: D1Database, id: number) =>
  db.batch([
    sql(db, 'DELETE FROM sessions WHERE user_id = ?', id),
    sql(db, 'DELETE FROM notifications WHERE user_id = ?', id),
    sql(db, 'DELETE FROM blocks WHERE user_id = ?1 OR blocked_id = ?1', id),
    sql(
      db,
      `UPDATE users SET google_sub = NULL, email = NULL, age_checked_at = NULL, locale = NULL, public_boards = 0,
      show_online = 0, messages = 0, handle = 'deleted-' || id, name = 'deleted-' || id WHERE id = ?`,
      id,
    ),
  ]);

// D-25: a deleted account gives up its Google subject, so the same Google account signs up afresh. One round trip:
// the release, then the read of the live row.
export const userBySub = async (db: D1Database, sub: string): Promise<User | null> =>
  (await db.batch<User>([sql(db, RELEASE_SUB, sub), sql(db, USER_BY_SUB, sub)]))[1].results[0] ?? null;

export const userByHandle = (db: D1Database, handle: string) =>
  sql(db, `SELECT ${USER} FROM users WHERE handle = ?`, handle).first<User>();

export const addUser = (db: D1Database, id: number, sub: string | null, handle: string, now: number) =>
  sql(db, ADD_USER, id, sub, handle, handle, now).first<User>();

// The account's own settings (PUT /api/me): the caller names the columns from its fixed list; a taken handle throws
// a UNIQUE error.
export function updateMe(db: D1Database, id: number, values: Record<string, unknown>) {
  const set = Object.keys(values).map((key) => `${key} = ?`);
  return sql(db, `UPDATE users SET ${set} WHERE id = ? RETURNING ${USER}`, ...Object.values(values), id).first<User>();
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
