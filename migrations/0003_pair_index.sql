-- The pair limit (B-28) reads one pair's rated games within 24 h of a result's end, in either seat order
-- (db.ts GAME). Without this index each result scans both seats' whole game history.
CREATE INDEX games_pair ON games(p1, p2, ended_at);
