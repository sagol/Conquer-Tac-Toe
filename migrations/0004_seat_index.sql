-- Admission (P:133) counts a user's open and active games in each seat, and a bot game's seat (D-23) counts the
-- user's finished bot games of one variant in each seat (db.ts COUNT, PARITY). Without these indexes the counts
-- walk the user's whole history, and the parity count's p2 arm read every finished game of the variant on games_status.
CREATE INDEX games_p1_state ON games(p1, status, mode, variant);
CREATE INDEX games_p2_state ON games(p2, status, mode, variant);
