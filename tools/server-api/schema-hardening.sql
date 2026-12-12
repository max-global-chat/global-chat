-- X Group — server hardening migration (tools/server-api/schema-hardening.sql).
-- Hardening round 12 Dec 2026 (audit #5/#6/#7/#8).
--
-- Import in phpMyAdmin (select the API database > Import > choose
-- this file) BEFORE or AFTER uploading the new PHP files — the
-- code feature-detects every piece and keeps legacy behaviour
-- until it exists, so either order is safe. Best order: import
-- this file + schema-unfurl.sql first, then upload the PHP.
--
-- RUN ONCE. The CREATE TABLE is IF NOT EXISTS, but the ALTERs are
-- not re-runnable on MySQL 8 (MariaDB tolerates some repeats):
-- a second import will error on the duplicate column/keys.
-- That error is harmless — it means the migration already ran.
-- Do NOT edit or drop existing data; nothing here deletes
-- messages, accounts, subscriptions or group meta. The only
-- rows removed are duplicate push_jobs (step 3), keeping the
-- oldest job per message.

-- 1. group_meta.publisher_pubkey: the last accepted signed
--    preview writer (POST /api/groups/meta proof, audit #8).
--    MariaDB form shown; on MySQL 8 remove "IF NOT EXISTS".
ALTER TABLE group_meta ADD COLUMN IF NOT EXISTS publisher_pubkey CHAR(64) NULL;

-- 2. push_subscriptions keyed (endpoint, room): one device can
--    follow many groups (audit #7). The old endpoint-only unique
--    key made each new room overwrite the previous one.
ALTER TABLE push_subscriptions DROP INDEX uq_endpoint_hash;
ALTER TABLE push_subscriptions ADD UNIQUE KEY uq_endpoint_room (endpoint_hash, room);

-- 3. push_jobs idempotent: one job per (room, message_id).
--    First delete duplicate jobs from the replay era, keeping
--    the lowest id per message, then add the unique key.
DELETE j FROM push_jobs j
JOIN push_jobs k
  ON k.room = j.room AND k.message_id = j.message_id AND k.id < j.id;
ALTER TABLE push_jobs ADD UNIQUE KEY uq_room_message (room, message_id);

-- 4. view_once_deliveries: per-recipient view-once delivery
--    (audit #6). One row per (message, recipient pubkey) the
--    server has handed the envelope to; the message row itself
--    survives for other recipients until expiry/30 days.
CREATE TABLE IF NOT EXISTS view_once_deliveries (
    message_row_id BIGINT UNSIGNED NOT NULL,
    recipient_pubkey CHAR(64) NOT NULL,
    delivered_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (message_row_id, recipient_pubkey),
    KEY idx_recipient (recipient_pubkey, delivered_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
