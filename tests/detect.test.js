// /api/detect when a provider is down: the outage and the silent Hive
// fallback must both reach Sentry, without the image URL.
// Redis, Sentry, Hive and Sightengine are faked; no network.  Run: npm test

const test = require('node:test');
const assert = require('node:assert/strict');

if (!process.env.DEBUG) console.log = console.warn = console.error = () => {};

Object.assign(process.env, {
  UPSTASH_REST_URL: 'https://fake.upstash.io',
  UPSTASH_REST_TOKEN: 'fake',
  HIVE_API_KEY: 'hive',
  SIGHTENGINE_API_USER: 'user',
  SIGHTENGINE_API_SECRET: 'secret',
});
delete process.env.SUPABASE_URL;

const store = new Map();
class FakeRedis {
  async get(k) { if (!store.has(k)) return null; const v = store.get(k); try { return JSON.parse(v); } catch { return v; } }
  async set(k, v) { store.set(k, typeof v === 'string' ? v : JSON.stringify(v)); return 'OK'; }
  async incr(k) { const n = Number(store.get(k) || 0) + 1; store.set(k, String(n)); return n; }
  async expire() { return 1; }
}
const redisId = require.resolve('@upstash/redis');
require.cache[redisId] = { id: redisId, filename: redisId, loaded: true, exports: { Redis: FakeRedis } };

const sentryEvents = [];
const sentryId = require.resolve('@sentry/node');
require.cache[sentryId] = { id: sentryId, filename: sentryId, loaded: true, exports: {
  init() {}, captureEvent() {}, captureException() {},
  captureMessage(message, ctx) { sentryEvents.push({ message, ...ctx }); },
  flush: async () => true,
} };

const detect = require('../api/detect');

const IMAGE = 'https://cdn.example.com/person-photo.jpg';
let hiveResponse, sightengineResponse, sightengineUploadResponse, imageDownloads, downloadReply, headerBytes;
global.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.startsWith('https://api.thehive.ai/')) return { json: async () => hiveResponse };
  if (url.startsWith('https://api.sightengine.com/')) {
    const reply = opts.method === 'POST' ? sightengineUploadResponse : sightengineResponse;
    return { json: async () => reply };
  }
  // Our own download after Sightengine couldn't fetch the image.
  if (opts.redirect === 'manual') {
    imageDownloads.push({ url, headers: opts.headers });
    return downloadReply(url);
  }
  // The image header (C2PA/EXIF) check.
  if (headerBytes) return { ok: true, status: 206, headers: new Headers(), body: new Blob([headerBytes]).stream() };
  return { ok: false, status: 404, headers: new Map(), arrayBuffer: async () => new ArrayBuffer(0) };
};
const reply = (status, headers = {}, bytes = 0) => ({
  ok: status >= 200 && status < 300, status, headers: new Headers(headers), arrayBuffer: async () => new ArrayBuffer(bytes),
});
const SE_CANT_DOWNLOAD = { status: 'failure', error: { type: 'media_error', code: 18, message: 'Could not download media, got HTTP error 429 from the server hosting the media.' } };

async function scan(imageUrl = IMAGE) {
  const res = { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
  await detect({ method: 'POST', body: { imageUrl, userId: 'fs_test_user', isPro: false, width: 800, height: 800, pageHost: 'example.com' }, headers: {} }, res);
  return res;
}

const HIVE_BAD_KEY = { return_code: 403, message: 'Invalid Auth Token.' };

test.beforeEach(() => {
  store.clear();
  sentryEvents.length = 0;
  imageDownloads = [];
  sightengineUploadResponse = null;
  downloadReply = () => reply(404);
  headerBytes = null;
});

test('both providers down: 503, and a fatal Sentry event without the image URL', async () => {
  hiveResponse = HIVE_BAD_KEY;
  sightengineResponse = { status: 'failure', error: { type: 'usage_limit', code: 32, message: `Monthly limit reached for ${IMAGE}` } };
  const res = await scan();
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error, 'SERVICE_UNAVAILABLE');
  const outage = sentryEvents.find(e => e.fingerprint?.[0] === 'detection-outage');
  assert.ok(outage, 'outage reaches Sentry');
  assert.equal(outage.level, 'fatal');
  assert.match(outage.extra.hive, /Invalid Auth Token/);
  assert.match(outage.extra.sightengine, /Monthly limit/);
  assert.ok(!JSON.stringify(outage).includes(IMAGE), 'image URL scrubbed');
});

test('Hive down, Sightengine up: the scan works and Sentry gets a warning', async () => {
  hiveResponse = HIVE_BAD_KEY;
  sightengineResponse = { status: 'success', type: { ai_generated: 0.97, illustration: 0.01, photo: 0.99 } };
  const res = await scan();
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  const warning = sentryEvents.find(e => e.fingerprint?.[0] === 'hive-failed');
  assert.ok(warning, 'Hive failure reaches Sentry');
  assert.equal(warning.level, 'warning');
  assert.ok(!sentryEvents.some(e => e.fingerprint?.[0] === 'detection-outage'));
});

test('free results say how many free checks are left today', async () => {
  hiveResponse = { status: [{ response: { output: [{ classes: [{ class: 'ai_generated', score: 0.02 }] }] } }] };
  sightengineResponse = { status: 'success', type: { ai_generated: 0.03, illustration: 0.01, photo: 0.99 } };
  const left = [];
  for (const n of [1, 2, 3]) left.push((await scan(`https://cdn.example.com/photo-${n}.jpg`)).body.freeChecksLeft);
  assert.deepEqual(left, [2, 1, 0]);
  assert.equal((await scan('https://cdn.example.com/photo-4.jpg')).statusCode, 429);
});

test('Sightengine can\'t download the image: we download it, upload the bytes, and the scan works', async () => {
  hiveResponse = HIVE_BAD_KEY;
  sightengineResponse = SE_CANT_DOWNLOAD;
  sightengineUploadResponse = { status: 'success', type: { ai_generated: 0.97, illustration: 0.01, photo: 0.99 } };
  downloadReply = () => reply(200, { 'content-type': 'image/jpeg', 'content-length': '2048' }, 2048);
  const res = await scan();
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.aiProbability, 0.97);
  assert.equal(res.body.freeChecksLeft, 2);
  assert.equal(imageDownloads.length, 1);
  assert.equal(imageDownloads[0].headers.Referer, 'https://example.com/', 'page sent as referer for hotlink-protected hosts');
  assert.ok(!sentryEvents.some(e => e.fingerprint?.[0] === 'detection-outage'));
});

test('the image host refuses us too: a clear 422, no outage alert, no free check used', async () => {
  hiveResponse = HIVE_BAD_KEY;
  sightengineResponse = SE_CANT_DOWNLOAD;
  downloadReply = () => reply(403);
  const res = await scan();
  assert.equal(res.statusCode, 422);
  assert.equal(res.body.error, 'IMAGE_UNREACHABLE');
  assert.match(res.body.message, /upload it at fauxspy\.com\/check/);
  assert.ok(!sentryEvents.some(e => e.fingerprint?.[0] === 'detection-outage'), 'not reported as an outage');
  const warning = sentryEvents.find(e => e.fingerprint?.[0] === 'image-unreachable');
  assert.equal(warning?.extra.imageHost, 'cdn.example.com');
  assert.ok(!JSON.stringify(warning).includes(IMAGE), 'full image URL not sent');
  assert.ok(![...store.keys()].some(k => k.startsWith('usage:')), 'no free check counted');
});

test('our download never follows a redirect to a private address', async () => {
  hiveResponse = HIVE_BAD_KEY;
  sightengineResponse = SE_CANT_DOWNLOAD;
  downloadReply = () => reply(302, { location: 'http://169.254.169.254/latest/meta-data/' });
  const res = await scan();
  assert.equal(res.statusCode, 422);
  assert.deepEqual(imageDownloads.map(d => d.url), [IMAGE], 'the private address is never fetched');
});

test('both providers up: nothing sent to Sentry', async () => {
  hiveResponse = { status: [{ response: { output: [{ classes: [{ class: 'ai_generated', score: 0.02 }] }] } }] };
  sightengineResponse = { status: 'success', type: { ai_generated: 0.03, illustration: 0.01, photo: 0.99 } };
  const res = await scan();
  assert.equal(res.statusCode, 200);
  assert.equal(sentryEvents.length, 0);
});

// Content Credentials (C2PA): AI generators sign their output too, so
// credentials must never stand in for the pixel check.
const C2PA_UUID = Buffer.from('6332706100110010800000aa00389b71', 'hex');
function box(type, payload) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.length);
  head.write(type, 4, 'ascii');
  return Buffer.concat([head, payload]);
}
const cborText = s => Buffer.concat([Buffer.from([0x78, Buffer.byteLength(s)]), Buffer.from(s)]);
function jpegWithCredentials(generator, sourceType) {
  const claim = Buffer.concat([
    Buffer.from('claim_generator'), cborText(generator),
    ...(sourceType ? [Buffer.from('digitalSourceType'), cborText(`http://cv.iptc.org/newscodes/digitalsourcetype/${sourceType}`)] : []),
  ]);
  // Real files nest the claim inside a manifest box inside the store box.
  const store = box('jumb', Buffer.concat([
    box('jumd', Buffer.concat([C2PA_UUID, Buffer.from([0x03]), Buffer.from('c2pa\0')])),
    box('jumb', box('cbor', claim)),
  ]));
  const packet = Buffer.concat([Buffer.from([0x4a, 0x50, 0x02, 0x11, 0, 0, 0, 1]), store]); // JPEG XT header
  const len = Buffer.alloc(2);
  len.writeUInt16BE(packet.length + 2);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xeb]), len, packet, Buffer.from([0xff, 0xd9])]);
}
const HIVE_AI = { status: [{ response: { output: [{ classes: [{ class: 'ai_generated', score: 0.96 }] }] } }] };
const HIVE_REAL = { status: [{ response: { output: [{ classes: [{ class: 'ai_generated', score: 0.02 }] }] } }] };

test('an AI image carrying Content Credentials is not called camera-verified', async () => {
  headerBytes = jpegWithCredentials('Adobe_Firefly/3.0', 'trainedAlgorithmicMedia');
  hiveResponse = HIVE_AI;
  sightengineResponse = { status: 'success', type: { ai_generated: 0.97, illustration: 0.01, photo: 0.99 } };
  const res = await scan();
  assert.equal(res.statusCode, 200);
  assert.notEqual(res.body.verdictLabel, 'Camera Verified');
  assert.notEqual(res.body.method, 'c2pa_verified');
  assert.equal(res.body.isAI, true, 'the pixel check decides');
  assert.equal(res.body.contentCredentials.aiDeclared, true);
  assert.equal(res.body.c2pa, undefined, "old clients would print \"verified\"");
  assert.match(res.body.indicators[0], /say it was made or edited with AI/);
});

test('camera Content Credentials are reported, but the pixel check still decides', async () => {
  headerBytes = jpegWithCredentials('Leica M11-P');
  hiveResponse = HIVE_REAL;
  sightengineResponse = { status: 'success', type: { ai_generated: 0.03, illustration: 0.01, photo: 0.99 } };
  const res = await scan();
  assert.equal(res.statusCode, 200);
  assert.notEqual(res.body.verdictLabel, 'Camera Verified');
  assert.equal(res.body.contentCredentials.aiDeclared, false);
  assert.match(res.body.indicators[0], /signature isn't verified/);
});

test('a cached "Camera Verified" result from before the fix is ignored', async () => {
  let h = 0;
  for (const c of IMAGE) { h = ((h << 5) - h) + c.charCodeAt(0); h &= h; }
  const stale = { success: true, isAI: false, aiProbability: 0, verdictLabel: 'Camera Verified', method: 'c2pa_verified' };
  store.set(`detect:v7:${Math.abs(h).toString(36)}`, JSON.stringify({ free: stale, pro: stale }));
  hiveResponse = HIVE_AI;
  sightengineResponse = { status: 'success', type: { ai_generated: 0.97, illustration: 0.01, photo: 0.99 } };
  const res = await scan();
  assert.equal(res.statusCode, 200);
  assert.notEqual(res.body.cached, true);
  assert.notEqual(res.body.verdictLabel, 'Camera Verified');
});

// Pro results: a second-opinion line and a next step instead of a
// hard-coded guess at which generator made the image.
const PRO_KEY = 'FAUX-TEST-PRO0-0000-0001';
async function proScan() {
  store.set(`license:${PRO_KEY}`, JSON.stringify({ status: 'active', tokenBalance: 10, topupBalance: 0 }));
  const res = { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
  await detect({ method: 'POST', body: { imageUrl: IMAGE, userId: 'fs_test_user', licenseKey: PRO_KEY, width: 800, height: 800, pageHost: 'example.com' }, headers: {} }, res);
  return res;
}

test('Pro AI photo: second model agrees, a next step, and no "Likely from" guess', async () => {
  hiveResponse = HIVE_AI;
  sightengineResponse = { status: 'success', type: { ai_generated: 0.94, illustration: 0.02, photo: 0.98 } };
  const res = await proScan();
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.verdictLabel, 'AI Photo');
  const ind = res.body.indicators;
  assert.match(ind[0], /^AI confidence: 96\.0%/);
  assert.equal(ind[1], 'A second detection model agrees (94% AI)');
  assert.match(ind[ind.length - 1], /^Next step: /);
  assert.ok(!ind.some(i => /Likely from/.test(i)));
});

test('Pro: when the two models disagree, the result says it is less certain', async () => {
  hiveResponse = HIVE_REAL;
  sightengineResponse = { status: 'success', type: { ai_generated: 0.81, illustration: 0.02, photo: 0.98 } };
  const res = await proScan();
  assert.equal(res.body.verdictLabel, 'No AI Detected');
  assert.match(res.body.indicators[1], /scored it higher \(81% AI\), so treat this result as less certain/);
  assert.match(res.body.indicators.at(-1), /Reverse-search it/);
});

test('Pro: no second opinion when Hive failed, since Sightengine is already the main score', async () => {
  hiveResponse = HIVE_BAD_KEY;
  sightengineResponse = { status: 'success', type: { ai_generated: 0.97, illustration: 0.01, photo: 0.99 } };
  const res = await proScan();
  assert.equal(res.statusCode, 200);
  assert.ok(!res.body.indicators.some(i => /second detection model/.test(i)));
});
