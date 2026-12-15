// Signup lists (/api/waitlist): the video list the extension now links to when
// someone tries to check a video, plus the checks every list shares.
// Redis and Resend are in-memory fakes.  Run: npm test

const test = require('node:test');
const assert = require('node:assert/strict');

if (!process.env.DEBUG) console.log = console.warn = console.error = () => {};

Object.assign(process.env, {
  UPSTASH_REST_URL: 'https://fake.upstash.io',
  UPSTASH_REST_TOKEN: 'fake',
  RESEND_API_KEY: 're_fake',
  RESEND_AUDIENCE_ID: 'aud_pro_waitlist',
  NEWSLETTER_AUDIENCE_ID: 'aud_newsletter',
});

const store = new Map();
const sets = new Map();
class FakeRedis {
  async get(k) { return store.has(k) ? structuredClone(store.get(k)) : null; }
  async set(k, v) { store.set(k, structuredClone(v)); return 'OK'; }
  async sadd(k, ...m) { const s = sets.get(k) || new Set(); m.forEach(x => s.add(x)); sets.set(k, s); return 1; }
  async incr() { return 1; }
}

const sentEmails = [];
const audienceAdds = [];
class FakeResend {
  constructor() {
    this.emails = { send: async (msg) => { sentEmails.push(msg); return { data: { id: 'e1' }, error: null }; } };
    this.contacts = { create: async (c) => { audienceAdds.push(c); return { data: { id: 'c1' }, error: null }; } };
  }
}

function stub(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub('@upstash/redis', { Redis: FakeRedis });
stub('resend', { Resend: FakeResend });

const waitlist = require('../api/waitlist');

async function post(query, body) {
  const res = {
    statusCode: 200, body: undefined,
    setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; },
  };
  await waitlist({ method: 'POST', query, body, headers: { 'x-forwarded-for': '203.0.113.9' } }, res);
  return res;
}

test('video list: stores the signup with its source and sends one confirmation', async () => {
  sentEmails.length = 0; audienceAdds.length = 0;
  const res = await post({ list: 'video' }, { email: ' Viewer@Example.com ', source: 'extension' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  const saved = store.get('video-waitlist:viewer@example.com');
  assert.equal(saved.source, 'extension');
  assert.ok(sets.get('video-waitlist:all').has('viewer@example.com'));
  assert.equal(sentEmails.length, 1);
  assert.match(sentEmails[0].subject, /video/i);
  assert.match(sentEmails[0].html, /Investigate this image/);
  assert.equal(audienceAdds.length, 0, 'video signups stay out of the broadcast audiences');
});

test('video list: a second signup is recognised and not emailed again', async () => {
  sentEmails.length = 0;
  const res = await post({ list: 'video' }, { email: 'viewer@example.com' });
  assert.equal(res.body.alreadySubscribed, true);
  assert.equal(sentEmails.length, 0);
});

test('video list: source defaults to the video page', async () => {
  await post({ list: 'video' }, { email: 'page@example.com' });
  assert.equal(store.get('video-waitlist:page@example.com').source, 'video-page');
});

test('bad input is rejected and bots are ignored', async () => {
  assert.equal((await post({ list: 'video' }, {})).statusCode, 400);
  assert.equal((await post({ list: 'video' }, { email: 'not-an-email' })).statusCode, 400);
  const bot = await post({ list: 'video' }, { email: 'bot@example.com', website: 'http://spam' });
  assert.equal(bot.statusCode, 200);
  assert.equal(store.has('video-waitlist:bot@example.com'), false);
});

test('the Pro waitlist still goes to its own list and audience', async () => {
  audienceAdds.length = 0;
  await post({}, { email: 'pro@example.com' });
  assert.ok(store.has('waitlist:pro@example.com'));
  assert.equal(store.has('video-waitlist:pro@example.com'), false);
  assert.equal(audienceAdds[0]?.audienceId, 'aud_pro_waitlist');
});
