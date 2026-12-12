<?php
/* X Group — server API entry point (tools/server-api/api.php).
 *
 * Deploy: upload api.php, lib.php, webpush.php and .htaccess into
 * public_html/api/ on the API site, create config.php there from
 * config.php.example, import schema.sql in phpMyAdmin, then hit
 * GET /api/health. No shell step, no Composer, no framework.
 *
 * What the API does: it is an ADDITIONAL transport for the chat
 * app, not a replacement for Nostr/MQTT/Blossom. The app posts
 * the SAME signed kind-1 event it would publish to a relay; the
 * server stores the envelope bytes as-is and never decrypts.
 * Joining, reading and publishing stay login-free — the sender is
 * identified by the device's Nostr pubkey, exactly as on the
 * relays. Accounts are opt-in only.
 *
 * What the server enforces (for server-routed messages ONLY —
 * the Nostr/MQTT paths remain honest-users, see README.md):
 *  - the 5,000-member cap (distinct sender pubkeys per room),
 *  - admin delete-for-everyone (the server's own admin list),
 *  - disappearing messages (expired rows are deleted by the cron),
 *  - view-once (a row is delivered once, then deleted).
 */
require_once __DIR__ . '/lib.php';
require_once __DIR__ . '/webpush.php';

xg_cors();
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

/* Path resolution: .htaccess rewrites /api/<path> to
   api.php?__path=<path>. PATH_INFO and the raw URI are fallbacks
   so the file also works when served without the rewrite. */
$path = '';
if (isset($_GET['__path']) && is_string($_GET['__path'])) $path = $_GET['__path'];
elseif (isset($_SERVER['PATH_INFO']) && is_string($_SERVER['PATH_INFO'])) $path = $_SERVER['PATH_INFO'];
else {
    $uri = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
    $scriptDir = rtrim(dirname($_SERVER['SCRIPT_NAME'] ?? '/api.php'), '/');
    if ($scriptDir !== '' && strpos($uri, $scriptDir) === 0) $uri = substr($uri, strlen($scriptDir));
    $path = $uri;
}
$path = trim($path, '/');
$parts = $path === '' ? array() : explode('/', $path);
$seg = function ($i) use ($parts) { return isset($parts[$i]) ? $parts[$i] : null; };

/* ------------------------------------------------------------------ */
/* GET /api/health — liveness.                                        */
/* ------------------------------------------------------------------ */
if ($method === 'GET' && $seg(0) === 'health') {
    xg_json(array('ok' => true, 'version' => 1, 'time' => time()));
}

/* ------------------------------------------------------------------ */
/* GET /api/vapid — the server's Web Push public key, so the app can
   subscribe under it. Null when no key is configured (push is
   then unavailable, everything else still works).                  */
/* ------------------------------------------------------------------ */
if ($method === 'GET' && $seg(0) === 'vapid') {
    $c = xg_config();
    $pub = isset($c['vapid_public']) && is_string($c['vapid_public']) ? $c['vapid_public'] : null;
    xg_json(array('ok' => true, 'vapidPublicKey' => $pub));
}

/* ------------------------------------------------------------------ */
/* POST /api/codes — allocate the next 4-char user code.
   Body: ignored entirely (like the Cloudflare worker before it).
   Returns {"ok": true, "seq": N}; the app turns the seq into the
   code with the same permutation the worker used (seq 1 -> "1NTP").
   Anonymous — no account, no token, no personal data is read or
   stored; the only state is one integer (see counter_state).
   Rate-limited per IP (a device needs one code, ever). 409 when
   the 4-char namespace is exhausted; 500 when the counter is not
   seeded (import schema-codes.sql and seed it — see README).      */
/* ------------------------------------------------------------------ */
if ($method === 'POST' && $seg(0) === 'codes' && $seg(1) === null) {
    if (!xg_rate_limit('ip:' . xg_client_ip(), 10, 60)) xg_error(429, 'rate_limited', 'too many code requests from this address');
    $pdo = xg_db();
    $got = xg_alloc_code_seq($pdo);
    if ($got === null) xg_error(500, 'counter_unavailable', 'the code counter is not seeded (import schema-codes.sql)');
    if (isset($got['exhausted'])) xg_error(409, 'exhausted', 'the 4-character code namespace is exhausted');
    xg_json(array('ok' => true, 'seq' => (int)$got['seq']));
}

/* ------------------------------------------------------------------ */
/* POST /api/messages — publish an envelope to a room.
   Body: {"room": "...", "event": {...}, "preview": "...?",
          "viewOnce": bool?, "token": "...?"}
   The token is optional and only links the publish to an account
   (for the admin list); transport never requires it.               */
/* ------------------------------------------------------------------ */
if ($method === 'POST' && $seg(0) === 'messages' && $seg(1) === null) {
    $body = xg_input();
    if (!xg_rate_limit('ip:' . xg_client_ip(), 60, 60)) xg_error(429, 'rate_limited', 'too many requests from this address');
    $room = $body['room'] ?? null;
    $event = $body['event'] ?? null;
    if (!xg_valid_room($room)) xg_error(400, 'bad_room', 'room is missing or invalid');
    $err = xg_validate_event($event);
    if ($err !== null) xg_error(400, 'bad_event', $err);
    $mid = xg_event_message_id($event);
    if ($mid === null) xg_error(400, 'bad_event', 'envelope content has no message id');
    $sender = $event['pubkey'];
    if (!xg_rate_limit('pub:' . $sender, 120, 60)) xg_error(429, 'rate_limited', 'too many messages from this device');
    $pdo = xg_db();
    /* The 5,000-member cap: a sender new to this room is refused
       once 5,000 distinct senders have already posted here.
       Existing members are never locked out. */
    $st = $pdo->prepare('SELECT 1 FROM messages WHERE room = ? AND sender_pubkey = ? LIMIT 1');
    $st->execute(array($room, $sender));
    if (!$st->fetch()) {
        if (xg_room_sender_count($room) >= 5000) xg_error(403, 'room_full', 'This group is full');
    }
    $expiresMs = xg_event_expires_at_ms($event);
    $expiresAt = ($expiresMs !== null) ? gmdate('Y-m-d H:i:s', (int)($expiresMs / 1000)) : null;
    $viewOnce = !empty($body['viewOnce']) ? 1 : 0;
    $preview = xg_preview($body['preview'] ?? null);
    $eventJson = json_encode($event, JSON_UNESCAPED_SLASHES);
    $nowMs = (int)(microtime(true) * 1000);
    try {
        $pdo->beginTransaction();
        $st = $pdo->prepare('INSERT INTO messages (room, message_id, event, sender_pubkey, event_created_at, expires_at, view_once, preview) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)');
        $st->execute(array($room, $mid, $eventJson, $sender, (int)($event['created_at'] ?? 0), $expiresAt, $viewOnce, $preview));
        $rowId = (int)$pdo->lastInsertId();
        /* Creator-admin: the first publisher of a room that has no
           admins yet becomes its first admin. */
        $st = $pdo->prepare('SELECT COUNT(*) AS c FROM room_admins WHERE room = ?');
        $st->execute(array($room));
        $ac = $st->fetch();
        if ($ac && (int)$ac['c'] === 0) {
            $acct = xg_token_account($body);
            if ($acct) {
                $st = $pdo->prepare('INSERT IGNORE INTO room_admins (room, account_id, added_by) VALUES (?, ?, ?)');
                $st->execute(array($room, (int)$acct['id'], (int)$acct['id']));
            }
        }
        /* Queue a push job (the cron sends it; a publish never
           waits on push delivery). The sender's device id rides
           along so the cron can skip the sender's own devices. */
        $senderName = '';
        $senderDevice = (isset($body['deviceId']) && is_string($body['deviceId'])) ? substr($body['deviceId'], 0, 128) : null;
        $st = $pdo->prepare('INSERT INTO push_jobs (message_id, room, sender_pubkey, sender_name, preview, sender_device_id) VALUES (?, ?, ?, ?, ?, ?)');
        $st->execute(array($mid, $room, $sender, $senderName, $preview, $senderDevice));
        $pdo->commit();
    } catch (PDOException $e) {
        try { if ($pdo->inTransaction()) $pdo->rollBack(); } catch (Exception $e2) {}
        error_log('x-group api: publish failed: ' . $e->getMessage());
        xg_error(500, 'store_failed', 'could not store the message');
    }
    xg_json(array('ok' => true, 'id' => $rowId, 'storedAt' => $nowMs), 201);
}

/* ------------------------------------------------------------------ */
/* GET /api/messages?room=...&since=...&limit=...&pub=...
   Poll for new envelopes in a room. `since` is a server row id
   (the `next` cursor from the previous poll); since=0 returns the
   most recent 100 rows. Rows are oldest-first, capped at 100.
   Expired rows are never returned. View-once rows are delivered
   once — to a poller other than their sender — then deleted.
   `pub` (my Nostr pubkey, optional) keeps my own view-once rows
   from being consumed by my own poll.                              */
/* ------------------------------------------------------------------ */
if ($method === 'GET' && $seg(0) === 'messages' && $seg(1) === null) {
    $room = $_GET['room'] ?? null;
    if (!xg_valid_room($room)) xg_error(400, 'bad_room', 'room is missing or invalid');
    $since = isset($_GET['since']) ? (int)$_GET['since'] : 0;
    if ($since < 0) $since = 0;
    $limit = isset($_GET['limit']) ? (int)$_GET['limit'] : 100;
    if ($limit < 1) $limit = 1;
    if ($limit > 100) $limit = 100;
    $myPub = (isset($_GET['pub']) && xg_valid_pubkey($_GET['pub'])) ? $_GET['pub'] : null;
    $pdo = xg_db();
    if ($since === 0) {
        $st = $pdo->prepare('SELECT id, message_id, event, sender_pubkey, view_once FROM messages WHERE room = ? AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY id DESC LIMIT ?');
        $st->bindValue(1, $room, PDO::PARAM_STR);
        $st->bindValue(2, $limit, PDO::PARAM_INT);
        $st->execute();
        $rows = array_reverse($st->fetchAll());
    } else {
        $st = $pdo->prepare('SELECT id, message_id, event, sender_pubkey, view_once FROM messages WHERE room = ? AND id > ? AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY id ASC LIMIT ?');
        $st->bindValue(1, $room, PDO::PARAM_STR);
        $st->bindValue(2, $since, PDO::PARAM_INT);
        $st->bindValue(3, $limit, PDO::PARAM_INT);
        $st->execute();
        $rows = $st->fetchAll();
    }
    $out = array();
    $next = $since;
    $consumeIds = array();
    foreach ($rows as $r) {
        $id = (int)$r['id'];
        if ($id > $next) $next = $id;
        if ((int)$r['view_once'] === 1) {
            if ($myPub !== null && $r['sender_pubkey'] === $myPub) continue; /* my own view-once row: leave it for its recipient */
            $consumeIds[] = $id; /* delivered once, then gone */
        }
        $ev = json_decode($r['event'], true);
        if (!is_array($ev)) continue;
        $out[] = $ev;
    }
    if ($consumeIds) {
        $placeholders = implode(',', array_fill(0, count($consumeIds), '?'));
        $st = $pdo->prepare('DELETE FROM messages WHERE id IN (' . $placeholders . ')');
        $st->execute($consumeIds);
    }
    xg_json(array('ok' => true, 'messages' => $out, 'next' => $next));
}

/* ------------------------------------------------------------------ */
/* DELETE /api/messages — admin-only delete-for-everyone.
   Body: {"token": "...", "room": "...", "messageId": "..."}
   The caller's account must be in the room's server admin list.
   The row is removed; the app still sends its normal Nostr
   delete event as well, so wss-only copies disappear too.         */
/* ------------------------------------------------------------------ */
if ($method === 'DELETE' && $seg(0) === 'messages' && $seg(1) === null) {
    $body = xg_input();
    $acct = xg_token_account($body);
    if (!$acct) xg_error(401, 'auth_required', 'a signed-in server account is required');
    $room = $body['room'] ?? null;
    $mid = $body['messageId'] ?? null;
    if (!xg_valid_room($room)) xg_error(400, 'bad_room', 'room is missing or invalid');
    if (!is_string($mid) || $mid === '' || strlen($mid) > 128) xg_error(400, 'bad_message', 'messageId is missing or invalid');
    if (!xg_is_room_admin((int)$acct['id'], $room)) xg_error(403, 'not_admin', 'only a room admin can delete for everyone');
    $pdo = xg_db();
    $st = $pdo->prepare('DELETE FROM messages WHERE room = ? AND message_id = ?');
    $st->execute(array($room, $mid));
    $deleted = (int)$st->rowCount();
    $st = $pdo->prepare('DELETE FROM push_jobs WHERE room = ? AND message_id = ? AND processed_at IS NULL');
    $st->execute(array($room, $mid));
    xg_json(array('ok' => true, 'deleted' => $deleted));
}

/* ------------------------------------------------------------------ */
/* POST /api/rooms/admins — add or remove a room admin.
   Body: {"token": "...", "room": "...", "username": "...",
          "action": "add"|"remove"} — caller must already be an
   admin of the room.                                                */
/* ------------------------------------------------------------------ */
if ($method === 'POST' && $seg(0) === 'rooms' && $seg(1) === 'admins') {
    $body = xg_input();
    $acct = xg_token_account($body);
    if (!$acct) xg_error(401, 'auth_required', 'a signed-in server account is required');
    $room = $body['room'] ?? null;
    $username = $body['username'] ?? null;
    $action = $body['action'] ?? null;
    if (!xg_valid_room($room)) xg_error(400, 'bad_room', 'room is missing or invalid');
    if (!is_string($username) || $username === '') xg_error(400, 'bad_username', 'username is missing');
    if ($action !== 'add' && $action !== 'remove') xg_error(400, 'bad_action', 'action must be add or remove');
    if (!xg_is_room_admin((int)$acct['id'], $room)) xg_error(403, 'not_admin', 'only a room admin can change admins');
    $pdo = xg_db();
    $st = $pdo->prepare('SELECT id FROM accounts WHERE username = ? LIMIT 1');
    $st->execute(array($username));
    $target = $st->fetch();
    if (!$target) xg_error(404, 'no_such_account', 'no account with that username');
    if ($action === 'add') {
        $st = $pdo->prepare('INSERT IGNORE INTO room_admins (room, account_id, added_by) VALUES (?, ?, ?)');
        $st->execute(array($room, (int)$target['id'], (int)$acct['id']));
    } else {
        $st = $pdo->prepare('DELETE FROM room_admins WHERE room = ? AND account_id = ?');
        $st->execute(array($room, (int)$target['id']));
    }
    xg_json(array('ok' => true));
}

/* ------------------------------------------------------------------ */
/* POST /api/auth/register — create an OPTIONAL account.
   Body: {"username": "...", "password": "...",
          "pubkey": "...?", "deviceId": "...?"}
   Usernames are unique, 3–32 chars. The password is stored ONLY
   as a password_hash() (bcrypt) hash, never plaintext. Returns a
   token (plaintext, once). An account links a device identity to
   a username so the same person can sign in on another device —
   the fix for "the password doesn't work on another device".
   Transport never requires a token.                                */
/* ------------------------------------------------------------------ */
if ($method === 'POST' && $seg(0) === 'auth' && $seg(1) === 'register') {
    $body = xg_input();
    if (!xg_rate_limit('ip:' . xg_client_ip(), 10, 60)) xg_error(429, 'rate_limited', 'too many attempts from this address');
    $username = $body['username'] ?? null;
    $password = $body['password'] ?? null;
    if (!is_string($username) || !preg_match('/^[A-Za-z0-9._-]{3,32}$/', $username)) xg_error(400, 'bad_username', 'username must be 3–32 letters, digits, . _ or -');
    if (!is_string($password) || strlen($password) < 4 || strlen($password) > 128) xg_error(400, 'bad_password', 'password must be 4–128 characters');
    $pdo = xg_db();
    $st = $pdo->prepare('SELECT id FROM accounts WHERE username = ? LIMIT 1');
    $st->execute(array($username));
    if ($st->fetch()) xg_error(409, 'username_taken', 'that username is already taken');
    $hash = password_hash($password, PASSWORD_BCRYPT);
    if ($hash === false) xg_error(500, 'hash_failed', 'could not hash the password');
    $st = $pdo->prepare('INSERT INTO accounts (username, password_hash) VALUES (?, ?)');
    $st->execute(array($username, $hash));
    $accountId = (int)$pdo->lastInsertId();
    $deviceId = (isset($body['deviceId']) && is_string($body['deviceId'])) ? substr($body['deviceId'], 0, 128) : null;
    $pubkey = (isset($body['pubkey']) && xg_valid_pubkey($body['pubkey'])) ? $body['pubkey'] : null;
    $token = xg_mint_token($accountId, $deviceId, $pubkey);
    if ($token === null) xg_error(500, 'token_failed', 'could not create a session');
    xg_json(array('ok' => true, 'username' => $username, 'token' => $token), 201);
}

/* ------------------------------------------------------------------ */
/* POST /api/auth/login — same shape as register. A wrong password
   is a 401; nothing about the account leaks in the error.          */
/* ------------------------------------------------------------------ */
if ($method === 'POST' && $seg(0) === 'auth' && $seg(1) === 'login') {
    $body = xg_input();
    if (!xg_rate_limit('ip:' . xg_client_ip(), 10, 60)) xg_error(429, 'rate_limited', 'too many attempts from this address');
    $username = $body['username'] ?? null;
    $password = $body['password'] ?? null;
    if (!is_string($username) || !is_string($password)) xg_error(400, 'bad_credentials', 'username and password are required');
    $pdo = xg_db();
    $st = $pdo->prepare('SELECT id, username, password_hash FROM accounts WHERE username = ? LIMIT 1');
    $st->execute(array($username));
    $acct = $st->fetch();
    if (!$acct || !password_verify($password, $acct['password_hash'])) {
        /* Same error either way: never reveal whether the username
           exists. A small sleep blunts online guessing. */
        usleep(200000);
        xg_error(401, 'bad_credentials', 'wrong username or password');
    }
    $deviceId = (isset($body['deviceId']) && is_string($body['deviceId'])) ? substr($body['deviceId'], 0, 128) : null;
    $pubkey = (isset($body['pubkey']) && xg_valid_pubkey($body['pubkey'])) ? $body['pubkey'] : null;
    $token = xg_mint_token((int)$acct['id'], $deviceId, $pubkey);
    if ($token === null) xg_error(500, 'token_failed', 'could not create a session');
    xg_json(array('ok' => true, 'username' => $acct['username'], 'token' => $token));
}

/* ------------------------------------------------------------------ */
/* GET /api/auth/me — who is this token? (token via Authorization
   header or ?token=).                                              */
/* ------------------------------------------------------------------ */
if ($method === 'GET' && $seg(0) === 'auth' && $seg(1) === 'me') {
    $acct = xg_token_account(null);
    if (!$acct) xg_error(401, 'auth_required', 'invalid or expired token');
    xg_json(array('ok' => true, 'username' => $acct['username']));
}

/* ------------------------------------------------------------------ */
/* POST /api/push/subscribe — store a Web Push subscription.
   Body: {"endpoint": "...", "keys": {"p256dh": "...",
          "auth": "..."}, "room": "...", "deviceId": "...?",
          "token": "...?"}
   The subscription is tied to the SERVER's VAPID key (the client
   subscribes under it — see GET /api/vapid). The token is
   optional and only links the subscription to an account.        */
/* ------------------------------------------------------------------ */
if ($method === 'POST' && $seg(0) === 'push' && $seg(1) === 'subscribe') {
    $body = xg_input();
    $endpoint = $body['endpoint'] ?? null;
    $keys = $body['keys'] ?? null;
    $room = $body['room'] ?? null;
    if (!is_string($endpoint) || $endpoint === '' || strlen($endpoint) > 1024 || strpos($endpoint, 'https://') !== 0) xg_error(400, 'bad_endpoint', 'endpoint must be an https URL');
    if (!is_array($keys) || !is_string($keys['p256dh'] ?? null) || !is_string($keys['auth'] ?? null)) xg_error(400, 'bad_keys', 'keys.p256dh and keys.auth are required');
    if (!xg_valid_room($room)) xg_error(400, 'bad_room', 'room is missing or invalid');
    $deviceId = (isset($body['deviceId']) && is_string($body['deviceId'])) ? substr($body['deviceId'], 0, 128) : null;
    $acct = xg_token_account($body);
    $pdo = xg_db();
    $hash = hash('sha256', $endpoint);
    $st = $pdo->prepare('INSERT INTO push_subscriptions (endpoint, endpoint_hash, p256dh, auth, room, device_id, account_id) VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE p256dh = VALUES(p256dh), auth = VALUES(auth), room = VALUES(room), device_id = VALUES(device_id), account_id = VALUES(account_id), last_used_at = NOW()');
    $st->execute(array($endpoint, $hash, $keys['p256dh'], $keys['auth'], $room, $deviceId, $acct ? (int)$acct['id'] : null));
    xg_json(array('ok' => true));
}

/* ------------------------------------------------------------------ */
/* POST /api/cron/run — the Hostinger cron hits this every minute
   with the cron secret (header X-Cron-Secret, or {"secret": ...}
   in the body). It does two jobs:
   1. Cleanup: delete expired rows and rows older than 30 days
      (the app's 30-day rule, enforced server-side), and prune
      processed push jobs older than a day.
   2. Push: send queued push jobs (at most 100 per run) to every
      subscription for the message's room except the sender's own
      device. Dead endpoints (404/410) are deleted; a job that
      fails three times is dropped.
   The secret is compared with hash_equals(); a wrong secret is a
   403 and reveals nothing.                                        */
/* ------------------------------------------------------------------ */
if ($method === 'POST' && $seg(0) === 'cron' && $seg(1) === 'run') {
    $body = xg_input();
    $c = xg_config();
    $secret = isset($c['cron_secret']) ? (string)$c['cron_secret'] : '';
    $given = isset($_SERVER['HTTP_X_CRON_SECRET']) ? (string)$_SERVER['HTTP_X_CRON_SECRET'] : (isset($body['secret']) ? (string)$body['secret'] : '');
    if ($secret === '' || $given === '' || !hash_equals($secret, $given)) xg_error(403, 'forbidden', 'bad cron secret');
    $pdo = xg_db();
    /* 1. Cleanup. */
    $st = $pdo->prepare('DELETE FROM messages WHERE (expires_at IS NOT NULL AND expires_at <= NOW()) OR created_at < DATE_SUB(NOW(), INTERVAL 30 DAY)');
    $st->execute();
    $cleaned = (int)$st->rowCount();
    $st = $pdo->prepare('DELETE FROM push_jobs WHERE processed_at IS NOT NULL AND processed_at < DATE_SUB(NOW(), INTERVAL 1 DAY)');
    $st->execute();
    $st = $pdo->prepare('DELETE FROM account_tokens WHERE expires_at <= NOW()');
    $st->execute();
    /* 2. Push. Nothing to do without a VAPID key. */
    $vapidPub = isset($c['vapid_public']) ? (string)$c['vapid_public'] : '';
    $vapidPriv = isset($c['vapid_private']) ? (string)$c['vapid_private'] : '';
    $vapidSub = isset($c['vapid_subject']) && $c['vapid_subject'] !== '' ? (string)$c['vapid_subject'] : 'https://x-group.is-a.dev/';
    $sent = 0; $failed = 0; $dead = 0;
    if ($vapidPub !== '' && $vapidPriv !== '') {
        $st = $pdo->prepare('SELECT id, message_id, room, sender_pubkey, sender_name, preview, sender_device_id FROM push_jobs WHERE processed_at IS NULL AND attempts < 3 ORDER BY id ASC LIMIT 100');
        $st->execute();
        $jobs = $st->fetchAll();
        foreach ($jobs as $job) {
            $room = $job['room'];
            $from = ($job['sender_name'] !== '') ? $job['sender_name'] : 'Someone';
            $preview = ($job['preview'] !== null && $job['preview'] !== '') ? $job['preview'] : 'New message';
            $payload = json_encode(array('from' => $from, 'preview' => $preview, 'g' => $room, 't' => 'X Group'), JSON_UNESCAPED_SLASHES);
            $st2 = $pdo->prepare('SELECT id, endpoint, p256dh, auth, device_id FROM push_subscriptions WHERE room = ?');
            $st2->execute(array($room));
            $subs = $st2->fetchAll();
            $jobOk = true;
            foreach ($subs as $sub) {
                /* Never push a message back to the device that
                   sent it — the sender already sees it. */
                if ($job['sender_device_id'] !== null && $job['sender_device_id'] !== '' && $sub['device_id'] !== null && $sub['device_id'] === $job['sender_device_id']) continue;
                $code = wp_send($sub['endpoint'], $sub['p256dh'], $sub['auth'], $payload, $vapidPriv, $vapidSub);
                if ($code === null) { $jobOk = false; continue; }
                if ($code === 404 || $code === 410) {
                    $del = $pdo->prepare('DELETE FROM push_subscriptions WHERE id = ?');
                    $del->execute(array((int)$sub['id']));
                    $dead++;
                } elseif ($code >= 200 && $code < 300) {
                    $sent++;
                    $upd = $pdo->prepare('UPDATE push_subscriptions SET last_used_at = NOW() WHERE id = ?');
                    $upd->execute(array((int)$sub['id']));
                } else {
                    $jobOk = false;
                }
            }
            $st3 = $pdo->prepare('UPDATE push_jobs SET attempts = attempts + 1, processed_at = IF(? = 1, NOW(), NULL) WHERE id = ?');
            $st3->execute(array($jobOk ? 1 : 0, (int)$job['id']));
            if (!$jobOk) $failed++;
        }
    }
    xg_json(array('ok' => true, 'cleaned' => $cleaned, 'sent' => $sent, 'failed' => $failed, 'deadSubscriptionsRemoved' => $dead));
}

/* ------------------------------------------------------------------ */
/* POST /api/groups/meta — publish a group's live name/logo for the
   per-group share preview (see go.php). Body: {"room", "name",
   "logo"} where logo is a data-URL image (or "" to clear it).
   The name/logo are public (anyone in the group sees them), so no
   auth — but the room, name and logo are validated and the write
   is rate-limited per IP and per room. The app calls this whenever
   the group meta changes; the preview page reads it back. A group
   with no row here falls back to the X defaults in go.php.     */
/* ------------------------------------------------------------------ */
if ($method === 'POST' && $seg(0) === 'groups' && $seg(1) === 'meta' && $seg(2) === null) {
    $body = xg_input();
    if (!xg_rate_limit('ip:' . xg_client_ip(), 30, 60)) xg_error(429, 'rate_limited', 'too many requests from this address');
    $room = $body['room'] ?? null;
    if (!xg_valid_room($room)) xg_error(400, 'bad_room', 'room is missing or invalid');
    if (!xg_rate_limit('roommeta:' . $room, 10, 60)) xg_error(429, 'rate_limited', 'too many meta updates for this group');
    $name = $body['name'] ?? null;
    if (!is_string($name)) xg_error(400, 'bad_name', 'name is missing');
    $name = trim($name);
    if ($name === '' || strlen($name) > 40) xg_error(400, 'bad_name', 'name must be 1-40 characters');
    $logo = $body['logo'] ?? null;
    if ($logo === null) $logo = '';
    if (!is_string($logo)) xg_error(400, 'bad_logo', 'logo must be a string');
    if ($logo !== '') {
        if (strlen($logo) > 200 * 1024) xg_error(400, 'bad_logo', 'logo is too large');
        if (!preg_match('/^data:image\/(jpeg|png|gif|webp);base64,[A-Za-z0-9+\/=]+$/', $logo)) xg_error(400, 'bad_logo', 'logo must be a data-URL image');
    }
    $pdo = xg_db();
    $st = $pdo->prepare('INSERT INTO group_meta (room, name, logo, updated_at) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name), logo = VALUES(logo), updated_at = VALUES(updated_at)');
    $st->execute(array($room, $name, ($logo === '' ? null : $logo), time()));
    xg_json(array('ok' => true, 'room' => $room));
}

/* ------------------------------------------------------------------ */
/* GET /api/groups/meta?room=... — read a group's live name/logo
   (the preview page's source). 404 when the group has never
   published its meta.                                                */
/* ------------------------------------------------------------------ */
if ($method === 'GET' && $seg(0) === 'groups' && $seg(1) === 'meta' && $seg(2) === null) {
    $room = $_GET['room'] ?? null;
    if (!xg_valid_room($room)) xg_error(400, 'bad_room', 'room is missing or invalid');
    $pdo = xg_db();
    $st = $pdo->prepare('SELECT room, name, logo, updated_at FROM group_meta WHERE room = ? LIMIT 1');
    $st->execute(array($room));
    $row = $st->fetch();
    if (!$row) xg_error(404, 'not_found', 'no meta for this group yet');
    xg_json(array('ok' => true, 'room' => $row['room'], 'name' => $row['name'], 'logo' => $row['logo'], 'updated_at' => (int)$row['updated_at']));
}

/* ------------------------------------------------------------------ */
/* GET /api/groups/logo?room=... — serve a group's logo image bytes
   (the og:image URL the preview page uses). The logo is stored as
   a data URL; this decodes it and serves it with the right
   content type. 404 when the group has no logo. No JSON wrapper —
   this is a raw image response.                                     */
/* ------------------------------------------------------------------ */
if ($method === 'GET' && $seg(0) === 'groups' && $seg(1) === 'logo' && $seg(2) === null) {
    $room = $_GET['room'] ?? null;
    if (!xg_valid_room($room)) xg_error(400, 'bad_room', 'room is missing or invalid');
    $pdo = xg_db();
    $st = $pdo->prepare('SELECT logo FROM group_meta WHERE room = ? LIMIT 1');
    $st->execute(array($room));
    $row = $st->fetch();
    $logo = ($row && is_string($row['logo'])) ? $row['logo'] : '';
    if ($logo === '' || !preg_match('/^data:image\/(jpeg|png|gif|webp);base64,([A-Za-z0-9+\/=]+)$/', $logo, $m)) {
        http_response_code(404);
        header('Content-Type: text/plain; charset=utf-8');
        echo 'no logo for this group';
        exit;
    }
    $bin = base64_decode($m[2], true);
    if ($bin === false || $bin === '') {
        http_response_code(404);
        header('Content-Type: text/plain; charset=utf-8');
        echo 'no logo for this group';
        exit;
    }
    $mime = 'image/' . $m[1];
    if ($mime === 'image/jpg') $mime = 'image/jpeg';
    header('Content-Type: ' . $mime);
    header('Content-Length: ' . strlen($bin));
    header('Cache-Control: public, max-age=3600');
    echo $bin;
    exit;
}

/* No route matched. */
xg_error(404, 'not_found', 'unknown endpoint');
