-- Teen accounts (plan M5.1, 4.3, D-26, D-27). The guard comes first: a row in either rating table, or accounts
-- while maintenance is off, fails its CHECK, and D1 stops the file there, before any DROP. On empty tables under
-- maintenance (or on an empty database) the file runs on. The one approved exception to additive-only (owner,
-- 2026-11-30) is the rebuild of the two empty rating tables below.
CREATE TABLE migration_guard_0002 (n INTEGER NOT NULL CHECK (n = 0));
INSERT INTO migration_guard_0002 SELECT (SELECT COUNT(*) FROM ratings) + (SELECT COUNT(*) FROM rating_log)
  + (EXISTS (SELECT 1 FROM users) AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'maintenance' AND value = 'true'));
DROP TABLE migration_guard_0002;

ALTER TABLE users ADD COLUMN locale TEXT;
ALTER TABLE users ADD COLUMN age_checked_at INTEGER;
ALTER TABLE users ADD COLUMN public_boards INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN show_online INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN messages INTEGER NOT NULL DEFAULT 1;
-- Provenance an earlier version cannot forge (D-26): a session counts only when an M5.1 sign-in wrote it with
-- gated = 1, and no account row is inserted without its gate time. The 542b345 inserts name neither column, so a
-- callback of that version that finishes after this file, however late, creates no account and no usable session.
ALTER TABLE sessions ADD COLUMN gated INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER users_age_checked BEFORE INSERT ON users WHEN NEW.age_checked_at IS NULL
  BEGIN SELECT RAISE(ABORT, 'age_checked_at required'); END;

-- One row per eligible gate answer: the OAuth state's SHA-256 and its expiry, nothing else (D-26).
CREATE TABLE oauth_flows (id_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE blocks (
  user_id INTEGER NOT NULL, blocked_id INTEGER NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (user_id, blocked_id));
-- The five handles GET /api/handles last offered an account, each for 10 minutes; a rename needs a live one (D-27).
CREATE TABLE handle_offers (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, handle TEXT NOT NULL,
  expires_at INTEGER NOT NULL, PRIMARY KEY (user_id, handle));

-- Ratings per variant; rating_log keeps one sequence per user and pool across every variant (section 8).
DROP TABLE rating_log;
DROP TABLE ratings;
CREATE TABLE ratings (
  user_id INTEGER NOT NULL REFERENCES users(id), pool TEXT NOT NULL CHECK (pool IN ('pvp','bot')),
  variant TEXT NOT NULL, season INTEGER NOT NULL, r REAL NOT NULL, rd REAL NOT NULL, vol REAL NOT NULL,
  seq INTEGER NOT NULL, last_at INTEGER NOT NULL,
  games INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0, losses INTEGER NOT NULL DEFAULT 0,
  draws INTEGER NOT NULL DEFAULT 0, streak INTEGER NOT NULL DEFAULT 0, best_streak INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, pool, variant, season));
CREATE INDEX ratings_board ON ratings(pool, variant, season, r DESC);
CREATE TABLE rating_log (
  user_id INTEGER NOT NULL REFERENCES users(id), pool TEXT NOT NULL CHECK (pool IN ('pvp','bot')),
  variant TEXT NOT NULL,
  seq INTEGER NOT NULL, season INTEGER NOT NULL, game_id TEXT NOT NULL, r REAL NOT NULL, rd REAL NOT NULL,
  delta REAL NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (user_id, pool, seq));

-- Name-derived handles go (D-27): two passes through the reserved '~' form, which no producer writes, so no row
-- meets another's target under UNIQUE(handle); then no email or Google name is left, and no session.
UPDATE users SET handle = '~' || id WHERE google_sub IS NOT NULL;
UPDATE users SET handle = 'p' || id WHERE google_sub IS NOT NULL;
UPDATE users SET email = NULL, name = handle;
DELETE FROM sessions;
