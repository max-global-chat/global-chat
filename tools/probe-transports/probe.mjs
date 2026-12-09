// Transport probe — tests every Nostr relay and MQTT broker the app
// uses and writes transports.json (same-origin list, resilience #4).
//
// Run:  node tools/probe-transports/probe.mjs [--out <path>]
//   Default output: <repo root>/transports.json (the file the app
//   loads at boot). No extra dependencies: Node 24 built-in
//   WebSocket, nostr-tools from tools/e2ee-prototype/node_modules
//   (signing only), and a hand-rolled minimal MQTT 3.1.1 client
//   over WebSocket (CONNECT/CONNACK + SUBSCRIBE/SUBACK + QoS 1
//   PUBLISH/PUBACK + round-trip echo) — no mqtt package needed.
//
// What a probe does (per endpoint, ~8 s timeout each, all endpoints
// probed concurrently):
//   Nostr: live REQ (waits for EVENT/EOSE) + a signed kind-1 publish
//     with a THROWAWAY key and a scratch tag (never the live room,
//     no room tag — the event cannot land in any real chat). A relay
//     is healthy only when BOTH answer; a relay that answers REQ but
//     rejects writes (write-restricted / paid) is DOWN for our use
//     (the app publishes to every relay in the fan-out). One retry
//     per step: failing once then succeeding = degraded (flaky);
//     slow (> 2,500 ms, the app's slow threshold) = degraded.
//   MQTT: CONNECT + CONNACK, subscribe to a unique probe topic,
//     publish QoS 1 to it, wait for the echo + PUBACK. A full round
//     trip proves the broker. Latency = publish-to-echo ms.
// Never depends on nostr.watch (its API 502'd at check time); every
// endpoint is tested directly. Exit 0 when the file was written
// (even if some endpoints are down — down is a result, not a
// failure); exit 1 only when the file could not be written.
import { writeFileSync } from 'node:fs';
import { generateSecretKey, finalizeEvent } from '../e2ee-prototype/node_modules/nostr-tools/lib/esm/index.js';

const RELAYS = ['wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.damus.io', 'wss://relay.snort.social', 'wss://relay.nos.social', 'wss://nostr.mom', 'wss://offchain.pub'];
const BROKERS = [
  { name: 'EMQX', url: 'wss://broker.emqx.io:8084/mqtt' },
  { name: 'HiveMQ', url: 'wss://broker.hivemq.com:8884/mqtt' },
  { name: 'Mosquitto', url: 'wss://test.mosquitto.org:8081/mqtt' },
  { name: 'iotbhai', url: 'wss://mqtt.iotbhai.io' },
];
const SLOW_MS = 2500;      /* matches the app's NOSTR_SCORE_SLOW_MS */
const ATTEMPT_TIMEOUT_MS = 8000;
const HARD_CAP_MS = 90000; /* whole run never exceeds this */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' timeout after ' + ms + 'ms')), ms); });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

/* ---------------- Nostr ---------------- */
function nostrReqOnce(url, id) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let ws = null, done = false;
    const finish = (ok, ms, note) => { if (done) return; done = true; try { ws && ws.close(); } catch (e) {} resolve({ ok, ms, note }); };
    try { ws = new WebSocket(url); } catch (e) { finish(false, Date.now() - t0, 'connect threw: ' + (e && e.message)); return; }
    const timer = setTimeout(() => finish(false, Date.now() - t0, 'REQ timeout'), ATTEMPT_TIMEOUT_MS);
    ws.onopen = () => { try { ws.send(JSON.stringify(['REQ', 'probe-' + id, { kinds: [1], limit: 1 }])); } catch (e) { clearTimeout(timer); finish(false, Date.now() - t0, 'send threw'); } };
    ws.onmessage = (ev) => {
      try {
        const m = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
        if (Array.isArray(m) && (m[0] === 'EVENT' || m[0] === 'EOSE')) { clearTimeout(timer); finish(true, Date.now() - t0, ''); }
      } catch (e) { /* ignore non-JSON frames */ }
    };
    ws.onerror = () => { clearTimeout(timer); finish(false, Date.now() - t0, 'ws error'); };
    ws.onclose = () => { clearTimeout(timer); finish(false, Date.now() - t0, 'socket closed before answer'); };
  });
}
function nostrPublishOnce(url, id) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let ws = null, done = false;
    const finish = (ok, ms, note) => { if (done) return; done = true; try { ws && ws.close(); } catch (e) {} resolve({ ok, ms, note }); };
    let ev;
    try {
      const sk = generateSecretKey();
      ev = finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [['t', 'xgrp-probe-' + id]], content: 'x-group transport probe ' + new Date().toISOString() }, sk);
    } catch (e) { finish(false, 0, 'signing failed'); return; }
    try { ws = new WebSocket(url); } catch (e) { finish(false, Date.now() - t0, 'connect threw: ' + (e && e.message)); return; }
    const timer = setTimeout(() => finish(false, Date.now() - t0, 'publish timeout'), ATTEMPT_TIMEOUT_MS);
    ws.onopen = () => { try { ws.send(JSON.stringify(['EVENT', ev])); } catch (e) { clearTimeout(timer); finish(false, Date.now() - t0, 'send threw'); } };
    ws.onmessage = (ev2) => {
      try {
        const m = JSON.parse(typeof ev2.data === 'string' ? ev2.data : '');
        if (Array.isArray(m) && m[0] === 'OK' && m[1] === ev.id) {
          clearTimeout(timer);
          if (m[2] === true) finish(true, Date.now() - t0, '');
          else finish(false, Date.now() - t0, 'rejected: ' + String(m[3] || 'no reason'));
        }
      } catch (e) { /* ignore non-JSON frames */ }
    };
    ws.onerror = () => { clearTimeout(timer); finish(false, Date.now() - t0, 'ws error'); };
    ws.onclose = () => { clearTimeout(timer); finish(false, Date.now() - t0, 'socket closed before OK'); };
  });
}
async function probeRelay(url) {
  const id = Math.random().toString(36).slice(2, 10);
  let req = await nostrReqOnce(url, id);
  let reqFlaky = false;
  if (!req.ok) { const retry = await nostrReqOnce(url, id + 'r'); if (retry.ok) { req = retry; reqFlaky = true; } }
  if (!req.ok) return { url, status: 'down', latencyMs: null, note: 'REQ failed: ' + (req.note || '') };
  let pub = await nostrPublishOnce(url, id);
  let pubFlaky = false;
  if (!pub.ok) { const retry = await nostrPublishOnce(url, id + 'r'); if (retry.ok) { pub = retry; pubFlaky = true; } }
  const ms = Math.max(req.ms || 0, pub.ms || 0);
  if (!pub.ok) return { url, status: 'down', latencyMs: ms, note: 'REQ ok, publish failed: ' + (pub.note || '') };
  if (reqFlaky || pubFlaky) return { url, status: 'degraded', latencyMs: ms, note: 'flaky: failed once, then answered' };
  if (ms > SLOW_MS) return { url, status: 'degraded', latencyMs: ms, note: 'slow: ' + ms + 'ms > ' + SLOW_MS + 'ms' };
  return { url, status: 'healthy', latencyMs: ms, note: '' };
}

/* ---------------- MQTT (minimal 3.1.1 over WebSocket) ---------------- */
function mqttVarLen(n) {
  const out = [];
  do { let b = n % 128; n = Math.floor(n / 128); if (n > 0) b |= 0x80; out.push(b); } while (n > 0);
  return out;
}
function mqttStr(s) {
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([Buffer.from([(b.length >> 8) & 0xff, b.length & 0xff]), b]);
}
function mqttPacket(type, flags, body) {
  const rem = mqttVarLen(body.length);
  return Buffer.concat([Buffer.from([(type << 4) | flags, ...rem]), body]);
}
function mqttConnectPacket(clientId) {
  const body = Buffer.concat([
    mqttStr('MQTT'), Buffer.from([4, 0x02, 0, 60]), mqttStr(clientId),
  ]);
  return mqttPacket(1, 0, body);
}
function parseMqttPackets(buf, onPacket) {
  /* returns leftover bytes; calls onPacket(type, flags, payload) per complete packet */
  let off = 0;
  while (off < buf.length) {
    if (off + 1 >= buf.length) break;
    const type = buf[off] >> 4, flags = buf[off] & 0x0f;
    let mult = 1, len = 0, i = off + 1;
    for (;;) {
      if (i >= buf.length) return buf.slice(off);
      const b = buf[i++];
      len += (b & 0x7f) * mult; mult *= 128;
      if (!(b & 0x80)) break;
      if (mult > 128 * 128 * 128) return buf.slice(off);
    }
    if (i + len > buf.length) return buf.slice(off);
    onPacket(type, flags, buf.slice(i, i + len));
    off = i + len;
  }
  return buf.slice(off);
}
function probeBroker(broker) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const topic = 'xgrp-probe/' + Math.random().toString(36).slice(2, 10);
    const clientId = 'xgrp-probe-' + Math.random().toString(36).slice(2, 8);
    let ws = null, done = false, buf = Buffer.alloc(0), pubAt = 0, packetId = 1;
    const finish = (ok, ms, note) => {
      if (done) return; done = true;
      try { if (ws) { try { ws.send(mqttPacket(14, 0, Buffer.alloc(0))); } catch (e) {} ws.close(); } } catch (e) {}
      resolve({ url: broker.url, name: broker.name, status: ok ? 'healthy' : 'down', latencyMs: ok ? ms : null, note: ok ? '' : note });
    };
    const timer = setTimeout(() => finish(false, null, 'timeout (no round trip in ' + ATTEMPT_TIMEOUT_MS + 'ms)'), ATTEMPT_TIMEOUT_MS);
    const onData = (data) => {
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
      buf = Buffer.concat([buf, chunk]);
      buf = parseMqttPackets(buf, (type, flags, payload) => {
        if (type === 2) { /* CONNACK */
          if (payload.length < 2 || payload[1] !== 0) { clearTimeout(timer); finish(false, null, 'CONNACK refused (code ' + (payload[1] === undefined ? '?' : payload[1]) + ')'); return; }
          try { ws.send(mqttPacket(8, 2, Buffer.concat([Buffer.from([0, packetId]), mqttStr(topic), Buffer.from([0])]))); } catch (e) { clearTimeout(timer); finish(false, null, 'subscribe send threw'); }
        } else if (type === 9) { /* SUBACK: subscribed, publish QoS 1 */
          pubAt = Date.now();
          const pl = Buffer.concat([mqttStr(topic), Buffer.from([0, packetId]), Buffer.from('probe-' + Date.now(), 'utf8')]);
          try { ws.send(mqttPacket(3, 2, pl)); } catch (e) { clearTimeout(timer); finish(false, null, 'publish send threw'); }
        } else if (type === 3) { /* PUBLISH (our echo) */
          clearTimeout(timer);
          finish(true, Date.now() - pubAt, '');
        } else if (type === 4) { /* PUBACK: broker got it, but the echo is the real proof — wait for it */ }
      });
    };
    try { ws = new WebSocket(broker.url, 'mqtt'); } catch (e) { clearTimeout(timer); finish(false, null, 'connect threw: ' + (e && e.message)); return; }
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => { try { ws.send(mqttConnectPacket(clientId)); } catch (e) { clearTimeout(timer); finish(false, null, 'connect send threw'); } };
    ws.onmessage = (ev) => { try { onData(ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : ev.data); } catch (e) { clearTimeout(timer); finish(false, null, 'message handling threw'); } };
    ws.onerror = () => { clearTimeout(timer); finish(false, null, 'ws error'); };
    ws.onclose = () => { clearTimeout(timer); finish(false, null, 'socket closed before round trip'); };
  });
}

/* ---------------- run ---------------- */
async function main() {
  const args = process.argv.slice(2);
  let outPath = new URL('../../transports.json', import.meta.url).pathname;
  for (let i = 0; i < args.length; i++) if (args[i] === '--out' && args[i + 1]) outPath = args[i + 1];
  const started = Date.now();
  const hardCap = sleep(HARD_CAP_MS).then(() => 'cap');
  const work = (async () => {
    const relays = await Promise.all(RELAYS.map((u) => probeRelay(u)));
    const brokers = await Promise.all(BROKERS.map((b) => probeBroker(b)));
    return { relays, brokers };
  })();
  const result = await Promise.race([work.then((r) => ({ done: true, ...r })), hardCap.then(() => ({ done: false }))]);
  if (!result.done) {
    console.error('probe run hit the ' + HARD_CAP_MS + 'ms cap; writing partial results');
  }
  const relays = result.relays || RELAYS.map((u) => ({ url: u, status: 'down', latencyMs: null, note: 'probe timed out' }));
  const brokers = result.brokers || BROKERS.map((b) => ({ url: b.url, name: b.name, status: 'down', latencyMs: null, note: 'probe timed out' }));
  const doc = { version: 1, checkedAt: Date.now(), relays, brokers };
  writeFileSync(outPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  console.log('transports.json written to ' + outPath + ' in ' + ((Date.now() - started) / 1000).toFixed(1) + 's');
  console.log('relays:');
  for (const r of relays) console.log('  ' + String(r.status).padEnd(9) + ' ' + String(r.latencyMs === null ? '-' : r.latencyMs + 'ms').padEnd(7) + ' ' + r.url + (r.note ? '  (' + r.note + ')' : ''));
  console.log('brokers:');
  for (const b of brokers) console.log('  ' + String(b.status).padEnd(9) + ' ' + String(b.latencyMs === null ? '-' : b.latencyMs + 'ms').padEnd(7) + ' ' + b.url + (b.note ? '  (' + b.note + ')' : ''));
  const up = relays.filter((r) => r.status !== 'down').length + brokers.filter((b) => b.status !== 'down').length;
  console.log('usable: ' + up + ' of ' + (relays.length + brokers.length) + ' endpoints');
}
main().catch((e) => { console.error('probe failed:', e && e.stack || e); process.exit(1); });
