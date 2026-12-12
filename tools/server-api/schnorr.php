<?php
/*
 * schnorr.php - BIP340 Schnorr verification for Nostr events (pure PHP 8.3).
 *
 * Purpose
 * -------
 * The X Group server API receives Nostr kind-1 events of the shape
 * {id, pubkey, created_at, kind, tags, content, sig} (id/pubkey: 64 hex,
 * sig: 128 hex). Historically the server stored them without checking the
 * signature (audit item #5), so anyone could forge an event under any
 * pubkey. This file provides the missing verification so api.php/lib.php
 * can require_once it and reject forged events before storing them.
 *
 * No Composer, no dependencies, no output, no side effects on include.
 *
 * Public API / return contract
 * ----------------------------
 * xg_bip340_verify($pubkeyHex, $msgHex, $sigHex)
 *     BIP340 verification where $msgHex is the 32-byte message hash
 *     (for Nostr: the event id). Returns:
 *       true  - signature is valid for this pubkey and message hash.
 *       false - signature is invalid or any input is malformed.
 *       null  - cannot verify at all: neither the GMP nor the bcmath
 *               extension is available on this host. Malformed input
 *               still returns false even then (it is invalid regardless
 *               of backend), so null strictly means "well-formed input,
 *               but no bigint backend to check it with".
 * xg_nostr_event_id($ev)
 *     Recomputes the NIP-01 event id, or null if the event shape is
 *     malformed. No bigint backend needed.
 * xg_verify_nostr_event($ev)
 *     Full check: shape, recomputed id === $ev['id'] (hash_equals),
 *     then the BIP340 signature over that id. true/false/null as above;
 *     null only for a missing bigint extension.
 *
 * Callers handling writes should fail closed on null (reject or queue
 * the event) rather than storing it unverified. The health endpoint
 * should report verification capability - extension_loaded('gmp') ||
 * extension_loaded('bcmath'), ideally naming which backend is active -
 * so a host missing both extensions is visible in monitoring instead of
 * silently accepting unverified events.
 *
 * Backends / math
 * ---------------
 * secp256k1 arithmetic in Jacobian coordinates (one modular inversion
 * per verification point conversion instead of one per step). Field
 * arithmetic is mod p; scalar range checks are mod n (group order).
 * Big integers come from GMP when available (fast, preferred), else
 * bcmath (correct but slower - decimal-string arithmetic). The small
 * xg__bi_* abstraction below hides the difference: GMP values are GMP
 * objects, bcmath values are decimal strings; every helper normalises
 * results into [0, modulus) so sign handling never leaks upward.
 *
 * Verification follows BIP340 exactly: lift_x(pubkey) to the even-y
 * point P, reject r >= p or s >= n, compute the tagged challenge
 * e = H_tagged('BIP0340/challenge', r || pubkey || msg) mod n, then
 * R = s*G - e*P and require R is not infinity, R.y is even and
 * R.x == r. (Equivalent to s*G == R' + e*P for R' = lift_x(r).)
 * The two scalar multiplications share one double-and-add ladder
 * (Shamir's trick) with precomputed affine addends G, -P and G-P,
 * using mixed Jacobian+affine addition.
 *
 * Defensive by design: untyped parameters with internal validation,
 * no exception escapes any public function, nothing is logged, and
 * event content is never echoed or recorded here.
 */

/* ---------------------------------------------------------------------
 * Bigint abstraction (internal). Values are GMP objects or bcmath
 * decimal strings depending on backend; never mix the two.
 * ------------------------------------------------------------------- */

function xg__bi_backend()
{
    static $backend = false;
    if ($backend === false) {
        if (extension_loaded('gmp')) {
            $backend = 'gmp';
        } elseif (extension_loaded('bcmath')) {
            $backend = 'bcmath';
        } else {
            $backend = null;
        }
    }
    return $backend;
}

function xg__bi_from_int($value)
{
    if (xg__bi_backend() === 'gmp') {
        return gmp_init($value);
    }
    return (string) $value;
}

function xg__bi_from_hex($hex)
{
    if (xg__bi_backend() === 'gmp') {
        return gmp_init($hex, 16);
    }
    $dec = '0';
    $len = strlen($hex);
    for ($i = 0; $i < $len; $i++) {
        $dec = bcadd(bcmul($dec, '16', 0), (string) hexdec($hex[$i]), 0);
    }
    return $dec;
}

function xg__bi_add($a, $b)
{
    if (xg__bi_backend() === 'gmp') {
        return gmp_add($a, $b);
    }
    return bcadd($a, $b, 0);
}

function xg__bi_sub($a, $b)
{
    if (xg__bi_backend() === 'gmp') {
        return gmp_sub($a, $b);
    }
    return bcsub($a, $b, 0);
}

function xg__bi_div_small($a, $k)
{
    if (xg__bi_backend() === 'gmp') {
        return gmp_div_q($a, $k);
    }
    return bcdiv($a, (string) $k, 0);
}

/* Result is always in [0, $m), even when $a is negative. */
function xg__bi_mod($a, $m)
{
    if (xg__bi_backend() === 'gmp') {
        return gmp_mod($a, $m);
    }
    $r = bcmod($a, $m, 0);
    if (bccomp($r, '0', 0) < 0) {
        $r = bcadd($r, $m, 0);
    }
    return $r;
}

function xg__bi_addmod($a, $b, $m)
{
    return xg__bi_mod(xg__bi_add($a, $b), $m);
}

function xg__bi_submod($a, $b, $m)
{
    return xg__bi_mod(xg__bi_sub($a, $b), $m);
}

function xg__bi_mulmod($a, $b, $m)
{
    if (xg__bi_backend() === 'gmp') {
        return gmp_mod(gmp_mul($a, $b), $m);
    }
    return xg__bi_mod(bcmul($a, $b, 0), $m);
}

function xg__bi_sqrmod($a, $m)
{
    return xg__bi_mulmod($a, $a, $m);
}

function xg__bi_mul_small_mod($a, $k, $m)
{
    return xg__bi_mulmod($a, xg__bi_from_int($k), $m);
}

function xg__bi_cmp($a, $b)
{
    if (xg__bi_backend() === 'gmp') {
        return gmp_cmp($a, $b);
    }
    return bccomp($a, $b, 0);
}

function xg__bi_is_zero($a)
{
    if (xg__bi_backend() === 'gmp') {
        return gmp_cmp($a, 0) === 0;
    }
    return bccomp($a, '0', 0) === 0;
}

/* Precondition: $a >= 0 (true for every normalised field element). */
function xg__bi_is_odd($a)
{
    if (xg__bi_backend() === 'gmp') {
        return gmp_testbit($a, 0);
    }
    return bcmod($a, '2', 0) === '1';
}

/* Returns null only if bcmath refuses the operation. */
function xg__bi_powmod($a, $exp, $m)
{
    if (xg__bi_backend() === 'gmp') {
        return gmp_powm($a, $exp, $m);
    }
    return bcpowmod($a, $exp, $m, 0);
}

/* Inverse mod p (p prime, $a != 0), or null if it cannot be computed. */
function xg__bi_invmod_p($a, $consts)
{
    if (xg__bi_is_zero($a)) {
        return null;
    }
    if (xg__bi_backend() === 'gmp') {
        $inv = gmp_invert($a, $consts['p']);
        return $inv === false ? null : $inv;
    }
    /* Fermat: a^(p-2) mod p. */
    return bcpowmod($a, $consts['p_minus_2'], $consts['p'], 0);
}

/* Precondition: 0 <= $a < 2^256. Returns exactly 64 lowercase hex chars. */
function xg__bi_to_hex64($a)
{
    if (xg__bi_backend() === 'gmp') {
        return str_pad(gmp_strval($a, 16), 64, '0', STR_PAD_LEFT);
    }
    if (bccomp($a, '0', 0) === 0) {
        return str_repeat('0', 64);
    }
    $digits = '0123456789abcdef';
    $hex = '';
    $v = $a;
    while (bccomp($v, '0', 0) > 0) {
        $hex = $digits[(int) bcmod($v, '16', 0)] . $hex;
        $v = bcdiv($v, '16', 0);
    }
    return str_pad($hex, 64, '0', STR_PAD_LEFT);
}

/* Bit $i (0 = least significant) of a 64-char hex string. */
function xg__hex_bit($hex64, $i)
{
    $nibble = hexdec($hex64[63 - intdiv($i, 4)]);
    return ($nibble >> ($i % 4)) & 1;
}

function xg__is_hex($value, $length)
{
    return is_string($value)
        && strlen($value) === $length
        && ctype_xdigit($value);
}

/* ---------------------------------------------------------------------
 * secp256k1 constants and Jacobian point arithmetic (internal).
 * A point is array(X, Y, Z) representing affine (X/Z^2, Y/Z^3);
 * Z == 0 is the point at infinity. Curve: y^2 = x^3 + 7 (a = 0).
 * ------------------------------------------------------------------- */

function xg__ec_consts()
{
    static $consts = null;
    if ($consts !== null) {
        return $consts;
    }
    $p = xg__bi_from_hex(
        'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F'
    );
    $consts = array(
        'p' => $p,
        'n' => xg__bi_from_hex(
            'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141'
        ),
        'gx' => xg__bi_from_hex(
            '79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798'
        ),
        'gy' => xg__bi_from_hex(
            '483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8'
        ),
        /* (p + 1) / 4: exponent for the square root in lift_x,
         * valid because p = 3 (mod 4). */
        'lift_exp' => xg__bi_div_small(
            xg__bi_add($p, xg__bi_from_int(1)),
            4
        ),
        'p_minus_2' => xg__bi_sub($p, xg__bi_from_int(2)),
        'zero' => xg__bi_from_int(0),
        'one' => xg__bi_from_int(1),
    );
    return $consts;
}

function xg__ec_infinity($consts)
{
    return array($consts['one'], $consts['one'], $consts['zero']);
}

function xg__ec_is_infinity($pt)
{
    return xg__bi_is_zero($pt[2]);
}

/* Jacobian doubling for a = 0 (formula dbl-2009-l). */
function xg__ec_double($pt, $consts)
{
    $p = $consts['p'];
    if (xg__bi_is_zero($pt[2]) || xg__bi_is_zero($pt[1])) {
        return xg__ec_infinity($consts);
    }
    $x = $pt[0];
    $y = $pt[1];
    $z = $pt[2];

    $y2 = xg__bi_sqrmod($y, $p);
    $s = xg__bi_mul_small_mod(xg__bi_mulmod($x, $y2, $p), 4, $p);
    $m = xg__bi_mul_small_mod(xg__bi_sqrmod($x, $p), 3, $p);
    $x3 = xg__bi_submod(
        xg__bi_sqrmod($m, $p),
        xg__bi_mul_small_mod($s, 2, $p),
        $p
    );
    $y3 = xg__bi_submod(
        xg__bi_mulmod($m, xg__bi_submod($s, $x3, $p), $p),
        xg__bi_mul_small_mod(xg__bi_sqrmod($y2, $p), 8, $p),
        $p
    );
    $z3 = xg__bi_mul_small_mod(xg__bi_mulmod($y, $z, $p), 2, $p);
    return array($x3, $y3, $z3);
}

/*
 * Mixed addition: Jacobian point $pt plus affine point ($ax, $ay).
 * Handles $pt = infinity, $pt == affine point (doubles) and
 * $pt == -(affine point) (returns infinity).
 */
function xg__ec_mixed_add($pt, $ax, $ay, $consts)
{
    $p = $consts['p'];
    if (xg__bi_is_zero($pt[2])) {
        return array($ax, $ay, $consts['one']);
    }
    $x1 = $pt[0];
    $y1 = $pt[1];
    $z1 = $pt[2];

    $z1z1 = xg__bi_sqrmod($z1, $p);
    $u2 = xg__bi_mulmod($ax, $z1z1, $p);
    $s2 = xg__bi_mulmod($ay, xg__bi_mulmod($z1, $z1z1, $p), $p);
    $h = xg__bi_submod($u2, $x1, $p);
    $r = xg__bi_mul_small_mod(xg__bi_submod($s2, $y1, $p), 2, $p);

    if (xg__bi_is_zero($h)) {
        if (xg__bi_is_zero($r)) {
            return xg__ec_double($pt, $consts);
        }
        return xg__ec_infinity($consts);
    }

    $i = xg__bi_mul_small_mod(xg__bi_sqrmod($h, $p), 4, $p);
    $j = xg__bi_mulmod($h, $i, $p);
    $v = xg__bi_mulmod($x1, $i, $p);
    $x3 = xg__bi_submod(
        xg__bi_submod(xg__bi_sqrmod($r, $p), $j, $p),
        xg__bi_mul_small_mod($v, 2, $p),
        $p
    );
    $y3 = xg__bi_submod(
        xg__bi_mulmod($r, xg__bi_submod($v, $x3, $p), $p),
        xg__bi_mul_small_mod(xg__bi_mulmod($y1, $j, $p), 2, $p),
        $p
    );
    $z3 = xg__bi_mul_small_mod(xg__bi_mulmod($z1, $h, $p), 2, $p);
    return array($x3, $y3, $z3);
}

/* Jacobian -> affine array(x, y), or null for infinity/failure. */
function xg__ec_to_affine($pt, $consts)
{
    $p = $consts['p'];
    if (xg__bi_is_zero($pt[2])) {
        return null;
    }
    $zInv = xg__bi_invmod_p($pt[2], $consts);
    if ($zInv === null) {
        return null;
    }
    $zInv2 = xg__bi_sqrmod($zInv, $p);
    $x = xg__bi_mulmod($pt[0], $zInv2, $p);
    $y = xg__bi_mulmod($pt[1], xg__bi_mulmod($zInv2, $zInv, $p), $p);
    return array($x, $y);
}

/*
 * lift_x per BIP340: given x (already checked < p), return the even y
 * with y^2 = x^3 + 7 (mod p), or null if no such point exists.
 */
function xg__ec_lift_x_even_y($x, $consts)
{
    $p = $consts['p'];
    $y2 = xg__bi_addmod(
        xg__bi_mulmod(xg__bi_sqrmod($x, $p), $x, $p),
        xg__bi_from_int(7),
        $p
    );
    $y = xg__bi_powmod($y2, $consts['lift_exp'], $p);
    if ($y === null) {
        return null;
    }
    if (xg__bi_cmp(xg__bi_sqrmod($y, $p), $y2) !== 0) {
        return null;
    }
    if (xg__bi_is_odd($y)) {
        $y = xg__bi_submod($consts['zero'], $y, $p);
    }
    return $y;
}

/* ---------------------------------------------------------------------
 * Public API.
 * ------------------------------------------------------------------- */

/*
 * BIP340 Schnorr verification. $msgHex is the 32-byte message hash
 * (the Nostr event id). Hex may be upper or lower case; the bytes are
 * what is verified. Returns true, false, or null when neither GMP
 * nor bcmath is available (see header for the full contract).
 */
function xg_bip340_verify($pubkeyHex, $msgHex, $sigHex)
{
    try {
        if (!xg__is_hex($pubkeyHex, 64)
            || !xg__is_hex($msgHex, 64)
            || !xg__is_hex($sigHex, 128)
        ) {
            return false;
        }
        if (xg__bi_backend() === null) {
            return null;
        }

        $consts = xg__ec_consts();
        $p = $consts['p'];
        $n = $consts['n'];

        $rHex = substr($sigHex, 0, 64);
        $sHex = substr($sigHex, 64, 64);
        $px = xg__bi_from_hex($pubkeyHex);
        $r = xg__bi_from_hex($rHex);
        $s = xg__bi_from_hex($sHex);

        if (xg__bi_cmp($px, $p) >= 0) {
            return false;
        }
        $py = xg__ec_lift_x_even_y($px, $consts);
        if ($py === null) {
            return false;
        }
        if (xg__bi_cmp($r, $p) >= 0 || xg__bi_cmp($s, $n) >= 0) {
            return false;
        }

        /* e = tagged_hash('BIP0340/challenge',
         *                 r_bytes || pubkey_bytes || msg_bytes) mod n */
        $rBytes = hex2bin($rHex);
        $pubkeyBytes = hex2bin($pubkeyHex);
        $msgBytes = hex2bin($msgHex);
        if ($rBytes === false || $pubkeyBytes === false
            || $msgBytes === false
        ) {
            return false;
        }
        $tagHash = hash('sha256', 'BIP0340/challenge', true);
        $eBytes = hash(
            'sha256',
            $tagHash . $tagHash . $rBytes . $pubkeyBytes . $msgBytes,
            true
        );
        $e = xg__bi_mod(xg__bi_from_hex(bin2hex($eBytes)), $n);

        /* Affine addends for Shamir's trick: G, -P and G - P.
         * $gMinusP stays null when G - P is the point at infinity
         * (i.e. P == G), in which case that ladder step adds nothing. */
        $negPy = xg__bi_submod($consts['zero'], $py, $p);
        $gMinusP = null;
        $gMinusPJac = xg__ec_mixed_add(
            array($consts['gx'], $consts['gy'], $consts['one']),
            $px,
            $negPy,
            $consts
        );
        if (!xg__ec_is_infinity($gMinusPJac)) {
            $gMinusP = xg__ec_to_affine($gMinusPJac, $consts);
            if ($gMinusP === null) {
                return false;
            }
        }

        /* R = s*G - e*P via one shared double-and-add ladder. */
        $sBits = xg__bi_to_hex64($s);
        $eBits = xg__bi_to_hex64($e);
        $q = xg__ec_infinity($consts);
        for ($i = 255; $i >= 0; $i--) {
            $q = xg__ec_double($q, $consts);
            $sBit = xg__hex_bit($sBits, $i);
            $eBit = xg__hex_bit($eBits, $i);
            if ($sBit === 1 && $eBit === 1) {
                if ($gMinusP !== null) {
                    $q = xg__ec_mixed_add(
                        $q,
                        $gMinusP[0],
                        $gMinusP[1],
                        $consts
                    );
                }
            } elseif ($sBit === 1) {
                $q = xg__ec_mixed_add(
                    $q,
                    $consts['gx'],
                    $consts['gy'],
                    $consts
                );
            } elseif ($eBit === 1) {
                $q = xg__ec_mixed_add($q, $px, $negPy, $consts);
            }
        }

        $affine = xg__ec_to_affine($q, $consts);
        if ($affine === null) {
            return false;
        }
        if (xg__bi_is_odd($affine[1])) {
            return false;
        }
        return xg__bi_cmp($affine[0], $r) === 0;
    } catch (Throwable $t) {
        return false;
    }
}

/*
 * Recompute the NIP-01 event id:
 *   sha256(JSON.stringify([0, pubkey, created_at, kind, tags, content]))
 * JSON_UNESCAPED_SLASHES|JSON_UNESCAPED_UNICODE matches JS
 * JSON.stringify byte-for-byte for valid UTF-8 strings (PHP escapes
 * the same control characters and leaves slashes/unicode raw).
 * Returns lowercase hex, or null on any malformed field.
 */
function xg_nostr_event_id($ev)
{
    try {
        if (!is_array($ev)) {
            return null;
        }
        foreach (array('pubkey', 'created_at', 'kind', 'tags', 'content')
                 as $key) {
            if (!array_key_exists($key, $ev)) {
                return null;
            }
        }
        $pubkey = $ev['pubkey'];
        $createdAt = $ev['created_at'];
        $kind = $ev['kind'];
        $tags = $ev['tags'];
        $content = $ev['content'];

        if (!xg__is_hex($pubkey, 64)) {
            return null;
        }
        if (!is_int($createdAt) || $createdAt < 0) {
            return null;
        }
        if (!is_int($kind) || $kind < 0) {
            return null;
        }
        if (!is_string($content)) {
            return null;
        }
        if (!is_array($tags) || !array_is_list($tags)) {
            return null;
        }
        foreach ($tags as $tag) {
            if (!is_array($tag) || !array_is_list($tag)) {
                return null;
            }
            foreach ($tag as $item) {
                if (!is_string($item)) {
                    return null;
                }
            }
        }

        $json = json_encode(
            array(0, $pubkey, $createdAt, $kind, $tags, $content),
            JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE
        );
        if ($json === false) {
            return null;
        }
        return hash('sha256', $json);
    } catch (Throwable $t) {
        return null;
    }
}

/*
 * Full Nostr event verification: shape, id recomputation compared
 * with hash_equals (so a non-lowercase or mismatched id fails), then
 * the BIP340 signature over that id. Returns true, false, or null
 * only when no bigint backend is available to check the signature.
 */
function xg_verify_nostr_event($ev)
{
    try {
        if (!is_array($ev)) {
            return false;
        }
        foreach (array('id', 'pubkey', 'created_at', 'kind', 'tags',
                       'content', 'sig') as $key) {
            if (!array_key_exists($key, $ev)) {
                return false;
            }
        }
        if (!xg__is_hex($ev['id'], 64) || !xg__is_hex($ev['sig'], 128)) {
            return false;
        }
        $recomputed = xg_nostr_event_id($ev);
        if ($recomputed === null) {
            return false;
        }
        if (!hash_equals($recomputed, $ev['id'])) {
            return false;
        }
        return xg_bip340_verify($ev['pubkey'], $ev['id'], $ev['sig']);
    } catch (Throwable $t) {
        return false;
    }
}
