-- X Group — code counter table (tools/server-api/schema-codes.sql).
--
-- Import in phpMyAdmin AFTER schema.sql (select the API database >
-- Import > choose this file). Safe to run twice: every statement
-- is IF NOT EXISTS / INSERT IGNORE. MySQL 8 / MariaDB 10.5+.
--
-- What is stored: ONE integer — the last handed-out sequence
-- number. Nothing else. No personal data, no device ids, no names.
-- The app turns a seq into the 4-char code with the same
-- permutation the Cloudflare worker used (seq 1 -> "1NTP"); the
-- server only ever hands out the seq.
--
-- SEEDING (do this right after importing, BEFORE deploying the
-- app change — see README.md "The code counter"):
--   the counter must continue AFTER the Cloudflare worker's
--   current sequence, or codes will collide. Run this in
--   phpMyAdmin's SQL tab (replace N with the worker's seq + 1000):
--     INSERT IGNORE INTO counter_state (id, seq) VALUES (1, N);
--   INSERT IGNORE only inserts when the row does not exist yet, so
--   re-running it never resets a live counter.

CREATE TABLE IF NOT EXISTS counter_state (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    seq BIGINT UNSIGNED NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
