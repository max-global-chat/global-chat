-- X Group — user directory (tools/server-api/schema-directory.sql).
--
-- Import in phpMyAdmin (select the API database > Import > choose
-- this file). Safe to run twice: IF NOT EXISTS.
--
-- Why this table exists: a member's 4-char code is how people find
-- each other ("add by code"). The code alone does not say which
-- device key it belongs to, so the app publishes a signed directory
-- row (POST /api/directory) binding code -> pubkey + display name +
-- country, and anyone can resolve a code back to that identity
-- (GET /api/directory?code=XXXX) to start a 1-to-1 chat. Writes and
-- deletes require a fresh signed proof from the pubkey itself
-- (see README "Directory contract"); reads are public and return
-- only code/pubkey/name/country.
--
-- One row per code (PRIMARY KEY) and one code per pubkey (UNIQUE):
-- re-publishing under a new code moves the row, and a code owned by
-- a different pubkey is refused (409), never taken over.
-- updated_at is unix seconds of the last accepted publish.
--
-- Deploy order is flexible: api.php feature-detects this table, so
-- before the import GET answers 404 and POST/DELETE answer 503
-- instead of failing. Importing it later turns the endpoint on
-- with no code change.
CREATE TABLE IF NOT EXISTS directory (
    code CHAR(4) NOT NULL,
    pubkey CHAR(64) NOT NULL,
    name VARCHAR(64) NOT NULL DEFAULT '',
    country CHAR(2) NOT NULL DEFAULT '',
    updated_at BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (code),
    UNIQUE KEY uq_directory_pubkey (pubkey)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
