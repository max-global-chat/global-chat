<?php
/* X Group — server API shared library (tools/server-api/lib.php).
 *
 * Plain PHP 8.3 + PDO MySQL. No framework, no Composer, no
 * external dependency. Only lib.php, api.php and webpush.php are
 * uploaded to the server, plus config.php (created ON THE SERVER
 * from config.php.example — never committed to the repo).
 *
 * Security rules this file enforces:
 *  - Prepared statements everywhere (no interpolated SQL, ever).
 *  - Passwords only as password_hash() (bcrypt) hashes.
 *  - Account tokens are random_bytes(32), stored only as SHA-256
 *    hashes, with an expiry. The plaintext token is returned once,
 *    at register/login, and never stored or logged.
 *  - The cron secret is compared with hash_equals().
 *  - Envelope contents are NEVER logged (only metadata: room,
 *    sender pubkey, sizes, ids).
 *  - JSON in, JSON out. CORS allows the two app origins only.
 */

function xg_config() {
    static $cfg = null;
    if ($cfg !== null) return $cfg;
    $file = __DIR__ . '/config.php';
    if (!is_file($file)) {
        xg_error(500, 'server_misconfigured', 'config.php is missing (copy config.php.example to config.php on the server)');
    }
    $cfg = require $file;
    if (!is_array($cfg)) xg_error(500, 'server_misconfigured', 'config.php must return an array');
    return $cfg;
}

function xg_db() {
    static $pdo = null;
    if ($pdo !== null) return $pdo;
    $c = xg_config();
    $dsn = 'mysql:host=' . $c['db_host'] . ';dbname=' . $c['db_name'] . ';charset=utf8mb4';
    try {
        $pdo = new PDO($dsn, $c['db_user'], $c['db_pass'], array(
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ));
    } catch (PDOException $e) {
        error_log('x-group api: db connect failed: ' . $e->getMessage());
        xg_error(500, 'db_unavailable', 'database unavailable');
    }
    return $pdo;
}

function xg_json($data, $status = 200) {
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($data, JSON_UNESCAPED_SLASHES);
    exit;
}

function xg_error($status, $code, $msg) {
    xg_json(array('ok' => false, 'error' => $code, 'message' => $msg), $status);
}

/* CORS: the app origins only, nothing else. The API is a
   same-project backend, not a public API — a browser from any
   other origin gets no CORS headers and the preflight fails. */
function xg_cors() {
    $allowed = array('https://global-chat.is-a.dev', 'https://x-group.is-a.dev');
    $origin = isset($_SERVER['HTTP_ORIGIN']) ? $_SERVER['HTTP_ORIGIN'] : '';
    if (in_array($origin, $allowed, true)) {
        header('Access-Control-Allow-Origin: ' . $origin);
        header('Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS');
        header('Access-Control-Allow-Headers: Content-Type, Authorization, X-Cron-Secret');
        header('Access-Control-Max-Age: 86400');
    }
    if (($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'OPTIONS') {
        http_response_code(204);
        exit;
    }
}

/* Decode a JSON request body. Returns [] for an empty body.
   Enforces a 256 KB cap so a flood cannot fill memory. */
function xg_input() {
    $raw = file_get_contents('php://input');
    if ($raw === false || $raw === '') return array();
    if (strlen($raw) > 256 * 1024) xg_error(413, 'too_large', 'request body too large');
    $d = json_decode($raw, true);
    if (!is_array($d)) xg_error(400, 'bad_json', 'request body is not valid JSON');
    return $d;
}

/* Room ids are the app's own ids only: the default group
   ('max-global-chat-v1'), created groups ('gc-...'), and 1-to-1
   rooms ('dm-<24hex>-<24hex>'). Anything else is rejected. */
function xg_valid_room($room) {
    return is_string($room) && $room !== '' && strlen($room) <= 128
        && preg_match('/^[A-Za-z0-9][A-Za-z0-9._-]*$/', $room) === 1;
}

function xg_valid_pubkey($pk) {
    return is_string($pk) && preg_match('/^[0-9a-f]{64}$/', $pk) === 1;
}

function xg_valid_hex64($s) {
    return is_string($s) && preg_match('/^[0-9a-f]{64}$/', $s) === 1;
}

/* A Schnorr signature is 64 bytes = 128 hex characters. (The id and
   pubkey are 32 bytes = 64 hex.) Requiring 64 hex for the sig would
   reject every real signed event the app posts. */
function xg_valid_hex128($s) {
    return is_string($s) && preg_match('/^[0-9a-f]{128}$/', $s) === 1;
}

/* Validate a Nostr event envelope the way the app's own transports
   do: kind 1, a tags array carrying a room (g) and a channel (c),
   a string content, a 64-hex id and a 128-hex Schnorr signature. The SIGNATURE is
   NOT verified here — exactly as the Nostr path does not verify
   message signatures (only key bundles are verified, client-side).
   A forged plaintext message is possible on either transport;
   E2EE content still cannot be forged without the sender key.
   The server NEVER decrypts: it stores the envelope bytes as-is. */
function xg_validate_event($ev) {
    if (!is_array($ev)) return 'event must be an object';
    if (($ev['kind'] ?? null) !== 1) return 'event kind must be 1';
    if (!xg_valid_hex64($ev['id'] ?? '')) return 'event id must be 64 hex';
    if (!xg_valid_hex128($ev['sig'] ?? '')) return 'event sig must be 128 hex';
    if (!xg_valid_pubkey($ev['pubkey'] ?? '')) return 'event pubkey must be 64 hex';
    if (!is_string($ev['content'] ?? null)) return 'event content must be a string';
    if (!is_array($ev['tags'] ?? null)) return 'event tags must be an array';
    $g = null; $c = null;
    foreach ($ev['tags'] as $t) {
        if (!is_array($t) || !isset($t[0])) continue;
        if ($t[0] === 'g' && isset($t[1]) && is_string($t[1])) $g = $t[1];
        if ($t[0] === 'c' && isset($t[1]) && is_string($t[1])) $c = $t[1];
    }
    if ($g === null || $g === '') return 'event is missing its room tag (g)';
    if ($c !== 'messages') return 'only the messages channel is stored by this API';
    $len = strlen(json_encode($ev));
    if ($len > 100000) return 'event exceeds the 100 KB relay cap';
    return null;
}

/* Expiry from the event's NIP-40 expiration tag (seconds) — the
   tag sits OUTSIDE the encrypted content, so it works for v1 and
   v2 alike. Returns milliseconds since epoch, or null. */
function xg_event_expires_at_ms($ev) {
    if (!is_array($ev['tags'] ?? null)) return null;
    foreach ($ev['tags'] as $t) {
        if (is_array($t) && ($t[0] ?? '') === 'expiration' && isset($t[1]) && is_numeric($t[1])) {
            $s = (int)$t[1];
            if ($s > 0) return $s * 1000;
        }
    }
    return null;
}

/* The message id inside the envelope content (v1 plaintext and v2
   both carry it). Returns null when the content is not a JSON
   object with a string id — the caller treats that as invalid. */
function xg_event_message_id($ev) {
    $d = json_decode($ev['content'] ?? '', true);
    if (!is_array($d)) return null;
    if (!isset($d['id']) || !is_string($d['id']) || $d['id'] === '') return null;
    return $d['id'];
}

/* A push preview is sender-supplied, optional, and never trusted:
   at most 120 chars, control characters stripped. */
function xg_preview($s) {
    if (!is_string($s) || $s === '') return null;
    $s = preg_replace('/[\x00-\x1F\x7F]/u', '', $s);
    $s = trim($s);
    if ($s === '') return null;
    if (function_exists('mb_substr')) $s = mb_substr($s, 0, 120, 'UTF-8');
    else $s = substr($s, 0, 120);
    return $s;
}

/* Simple per-key rate limit, stored in MySQL so it survives
   across PHP processes (shared hosting has no shared memory).
   Returns true when the call is allowed. */
function xg_rate_limit($key, $limit, $windowSec) {
    $pdo = xg_db();
    $now = time();
    $windowStart = $now - ($now % $windowSec);
    try {
        $pdo->beginTransaction();
        $st = $pdo->prepare('SELECT cnt FROM rate_limits WHERE k = ? AND window_start = ? FOR UPDATE');
        $st->execute(array($key, $windowStart));
        $row = $st->fetch();
        if ($row) {
            $cnt = (int)$row['cnt'];
            if ($cnt >= $limit) { $pdo->rollBack(); return false; }
            $st = $pdo->prepare('UPDATE rate_limits SET cnt = cnt + 1 WHERE k = ? AND window_start = ?');
            $st->execute(array($key, $windowStart));
        } else {
            $st = $pdo->prepare('INSERT INTO rate_limits (k, window_start, cnt) VALUES (?, ?, 1)');
            $st->execute(array($key, $windowStart));
            /* Prune old windows so the table never grows. */
            $st = $pdo->prepare('DELETE FROM rate_limits WHERE window_start < ?');
            $st->execute(array($windowStart - $windowSec));
        }
        $pdo->commit();
        return true;
    } catch (Exception $e) {
        try { if ($pdo->inTransaction()) $pdo->rollBack(); } catch (Exception $e2) {}
        /* A rate-limit failure must never block the API itself. */
        return true;
    }
}

function xg_client_ip() {
    $ip = $_SERVER['REMOTE_ADDR'] ?? 'unknown';
    return is_string($ip) ? substr($ip, 0, 64) : 'unknown';
}

/* The account token: 'Authorization: Bearer <token>', or a
   'token' field in the JSON body, or ?token=. The token is looked
   up by its SHA-256 hash and must not be expired. Returns the
   account row (id, username) or null. Transport never requires
   a token; account features do. */
function xg_token_account($body = null) {
    $token = null;
    $auth = $_SERVER['HTTP_AUTHORIZATION'] ?? '';
    if (is_string($auth) && stripos($auth, 'Bearer ') === 0) $token = trim(substr($auth, 7));
    if ($token === null && is_array($body) && isset($body['token']) && is_string($body['token'])) $token = $body['token'];
    if ($token === null && isset($_GET['token']) && is_string($_GET['token'])) $token = $_GET['token'];
    if ($token === null || $token === '' || strlen($token) > 128) return null;
    $hash = hash('sha256', $token);
    $pdo = xg_db();
    $st = $pdo->prepare('SELECT a.id, a.username FROM account_tokens t JOIN accounts a ON a.id = t.account_id WHERE t.token_hash = ? AND t.expires_at > NOW() LIMIT 1');
    $st->execute(array($hash));
    $row = $st->fetch();
    return $row ? $row : null;
}

/* Mint a new token for an account: random_bytes(32), stored only
   as a SHA-256 hash, 30-day expiry. Returns the PLAINTEXT token
   (the only time it exists) or null on failure. */
function xg_mint_token($accountId, $deviceId, $pubkey) {
    $token = bin2hex(random_bytes(32));
    $hash = hash('sha256', $token);
    $pdo = xg_db();
    $st = $pdo->prepare('INSERT INTO account_tokens (account_id, token_hash, device_id, pubkey, expires_at) VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 30 DAY))');
    $ok = $st->execute(array($accountId, $hash, $deviceId, $pubkey));
    if (!$ok) return null;
    return $token;
}

/* Is this account an admin of this room? The server keeps its OWN
   admin list (room_admins), seeded by the room's first publisher
   (creator-admin) and managed by admins via /api/rooms/admins.
   This is separate from the app's in-meta admin list — the two can
   drift; the server enforces its own list, for server-routed
   messages only. */
function xg_is_room_admin($accountId, $room) {
    $pdo = xg_db();
    $st = $pdo->prepare('SELECT 1 FROM room_admins WHERE room = ? AND account_id = ? LIMIT 1');
    $st->execute(array($room, $accountId));
    return (bool)$st->fetch();
}

/* Distinct senders in a room (server-routed messages only, last
   30 days — older rows are cleaned by the cron). Used for the
   5,000-member cap. */
function xg_room_sender_count($room) {
    $pdo = xg_db();
    $st = $pdo->prepare('SELECT COUNT(DISTINCT sender_pubkey) AS c FROM messages WHERE room = ?');
    $st->execute(array($room));
    $row = $st->fetch();
    return $row ? (int)$row['c'] : 0;
}

/* ------------------------------------------------------------------ */
/* 4-char user codes (the counter, POST /api/codes).                  */
/*                                                                    */
/* The encoding is the SAME permutation the Cloudflare worker used    */
/* (tools/counter-worker/worker.js) — and the same one the app uses   */
/* (seqToCode in index.html) — so existing codes stay valid and new   */
/* codes continue the same namespace:                                 */
/*   MOD = 36^4 = 1679616, MULTIPLIER = 1138573, OFFSET = 618576,     */
/*   code = base36((seq * MULTIPLIER + OFFSET) % MOD), zero-padded    */
/*   to 4 chars, alphabet 0-9A-Z. seq 1 maps to "1NTP". The           */
/*   permutation is a bijection, so every seq maps to a distinct      */
/*   code. Rude codes are never handed out: their seq is burned       */
/*   (skipped) and the next seq is taken instead.                     */
/* ------------------------------------------------------------------ */
define('XG_CODE_MOD', 1679616);
define('XG_CODE_MULTIPLIER', 1138573);
define('XG_CODE_OFFSET', 618576);
define('XG_CODE_ALPHABET', '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
/* Must stay in sync with worker.js and the app's CODE_RUDE. */
$xg_code_rude = array(
    'ANAL', 'ANUS', 'ARSE', 'CLIT', 'COCK', 'CRAP', 'CUNT', 'DICK',
    'DYKE', 'FUCK', 'FUKK', 'GOOK', 'JIZZ', 'KIKE', 'PISS', 'PORN',
    'SHIT', 'SLUT', 'SPIC', 'TWAT', 'WANK', 'WHOR', 'SH1T', '5HIT',
    'F0CK', 'C0CK', 'D1CK', 'P1SS', 'TW4T', 'SLU7', 'CUN7', 'FUKC',
    /* '0000' is not rude, but seq 1214832 maps to it and an
       all-zero code looks like a missing/unset code — burn it too. */
    '0000',
);

function xg_code_for_seq($seq) {
    $n = ($seq * XG_CODE_MULTIPLIER + XG_CODE_OFFSET) % XG_CODE_MOD;
    $s = '';
    do {
        $s = XG_CODE_ALPHABET[$n % 36] . $s;
        $n = (int)($n / 36);
    } while ($n > 0);
    return str_pad($s, 4, '0', STR_PAD_LEFT);
}

function xg_code_is_rude($code) {
    global $xg_code_rude;
    return in_array($code, $xg_code_rude, true);
}

/* Allocate the next code sequence, atomically.
   One UPDATE statement, row-locked: two simultaneous callers can
   never receive the same seq (the MySQL LAST_INSERT_ID trick —
   the UPDATE sets the session's last-insert-id to the new value,
   and the SELECT reads it back before anything else can run on
   this connection). A rude code burns its seq and the loop takes
   the next one. Returns array('seq' => N), array('exhausted' =>
   true) when the 4-char namespace is used up, or null when the
   counter is not usable (the counter_state row is missing — the
   table is seeded by schema-codes.sql at deploy time and is NEVER
   auto-created at 0 here, because seq 1 ("1NTP") is already taken
   by the first member; auto-seeding at 0 would hand out a
   duplicate). */
function xg_alloc_code_seq($pdo) {
    for ($i = 0; $i < 1000; $i++) {
        try {
            $st = $pdo->prepare('UPDATE counter_state SET seq = LAST_INSERT_ID(seq + 1) WHERE id = 1');
            $st->execute();
            if ($st->rowCount() === 0) return null; /* counter row missing — not seeded */
            $row = $pdo->query('SELECT LAST_INSERT_ID() AS s')->fetch();
            $seq = $row ? (int)$row['s'] : 0;
        } catch (PDOException $e) {
            error_log('x-group api: counter alloc failed: ' . $e->getMessage());
            return null;
        }
        if ($seq < 1) return null;
        if ($seq >= XG_CODE_MOD) return array('exhausted' => true);
        if (!xg_code_is_rude(xg_code_for_seq($seq))) return array('seq' => $seq);
        /* rude code — burn this seq and take the next one */
    }
    error_log('x-group api: counter alloc gave up after 1000 rude seqs in a row');
    return null;
}
