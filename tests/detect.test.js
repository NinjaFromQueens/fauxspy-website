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
let hiveResponse, sightengineResponse, sightengineUploadResponse, imageDownloads, downloadReply;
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
  // The image header (C2PA/EXIF) check: nothing useful there.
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
