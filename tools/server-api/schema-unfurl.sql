-- X Group — link-unfurl cache (tools/server-api/schema-unfurl.sql).
--
-- Import in phpMyAdmin (select the API database > Import > choose
-- this file). Safe to run twice: IF NOT EXISTS. unfurl.php also
-- creates this table lazily if it is missing, so the endpoint
-- works either way; importing it here is the tidy path.
--
-- One row per unfurled URL (keyed by SHA-256 of the URL): the
-- extracted title/description and the RELATIVE thumbnail path
-- under public_html/thumbs/ (never a hotlinked original).
-- Successes are cached 7 days, failures 1 hour (negative cache,
-- so a dead link is not re-fetched on every view). The cron
-- deletes expired rows and their thumbnail files.
CREATE TABLE IF NOT EXISTS unfurl_cache (
    url_hash CHAR(64) NOT NULL,
    url TEXT NOT NULL,
    ok TINYINT(1) NOT NULL DEFAULT 0,
    title VARCHAR(255) NOT NULL DEFAULT '',
    description VARCHAR(512) NOT NULL DEFAULT '',
    thumb_path VARCHAR(128) NULL,
    fetched_at INT UNSIGNED NOT NULL DEFAULT 0,
    expires_at INT UNSIGNED NOT NULL DEFAULT 0,
    PRIMARY KEY (url_hash),
    KEY idx_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
