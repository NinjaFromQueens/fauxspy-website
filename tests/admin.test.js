// Admin API (/api/admin/data): auth, unread counts that come from the records,
// read/unread/replied changes, replies that escape what was typed, the three
// signup lists, licenses, the phone-app poll and the Stripe revenue snapshot.
// Redis, Resend and Stripe are in-memory fakes.  Run: npm test

const test = require('node:test');
const assert = require('node:assert/strict');

if (!process.env.DEBUG) console.log = console.warn = console.error = () => {};

Object.assign(process.env, {
  UPSTASH_REST_URL: 'https://fake.upstash.io',
  UPSTASH_REST_TOKEN: 'fake',
  ADMIN_TOKEN: 'admin-secret-123',
  RESEND_API_KEY: 're_fake',
  STRIPE_SECRET_KEY: 'sk_test_fake',
});

const store = new Map();
const sets = new Map();
const lists = new Map();
const hashes = new Map();
class FakeRedis {
  async get(k) { return store.has(k) ? structuredClone(store.get(k)) : null; }
  async mget(...keys) { return keys.map(k => (store.has(k) ? structuredClone(store.get(k)) : null)); }
  async set(k, v) { store.set(k, structuredClone(v)); return 'OK'; }
  async del(k) { return store.delete(k) ? 1 : 0; }
  async smembers(k) { return [...(sets.get(k) || [])]; }
  async scard(k) { return (sets.get(k) || new Set()).size; }
  async sadd(k, ...m) { const s = sets.get(k) || new Set(); m.forEach(x => s.add(x)); sets.set(k, s); return 1; }
  async lrange(k, a, b) { return (lists.get(k) || []).slice(a, b + 1); }
  async hgetall(k) { return hashes.get(k) || null; }
}

const sentEmails = [];
class FakeResend {
  constructor() { this.emails = { send: async (msg) => { sentEmails.push(msg); return { data: { id: 'e1' }, error: null }; } }; }
}

const stripeData = { subscriptions: [], invoices: [] };
function FakeStripe() {
  return {
    subscriptions: { async list() { return { data: stripeData.subscriptions, has_more: false }; } },
    invoices: { async list() { return { data: stripeData.invoices, has_more: false }; } },
  };
}

function stub(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub('@upstash/redis', { Redis: FakeRedis });
stub('resend', { Resend: FakeResend });
stub('stripe', FakeStripe);

const admin = require('../api/admin/data');

function mockRes() {
  return {
    statusCode: 200, body: undefined, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; },
    end() { return this; },
  };
}
async function call({ method = 'GET', query = {}, body, token = 'admin-secret-123' } = {}) {
  const res = mockRes();
  await admin({ method, query, body, headers: token ? { 'x-admin-token': token } : {} }, res);
  return res;
}

function seedContact(id, status, extra = {}) {
  store.set(`contact:${id}`, { id, name: 'Sam', email: `${id}@example.com`, topic: 'support', message: 'hi', status, timestamp: '2026-12-01T10:00:00Z', ...extra });
  sets.set('contact:all', new Set([...(sets.get('contact:all') || []), id]));
}

test('rejects a missing or wrong token', async () => {
  assert.equal((await call({ query: { resource: 'contact' }, token: null })).statusCode, 401);
  assert.equal((await call({ query: { resource: 'contact' }, token: 'admin-secret-12X' })).statusCode, 401);
});

test('contact unread count comes from the records and repairs the stored counter', async () => {
  seedContact('c1', 'unread');
  seedContact('c2', 'read');
  seedContact('c3', 'unread');
  store.set('contact:unread', 57);
  const res = await call({ query: { resource: 'contact' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.unread, 2);
  assert.equal(res.body.total, 3);
  assert.equal(store.get('contact:unread'), 2);
});

test('a contact message can be marked read, unread and replied', async () => {
  for (const status of ['read', 'unread', 'replied']) {
    const res = await call({ method: 'POST', body: { action: 'contact-status', id: 'c1', status } });
    assert.equal(res.statusCode, 200);
    assert.equal(store.get('contact:c1').status, status);
  }
  assert.equal((await call({ method: 'POST', body: { action: 'contact-status', id: 'c1', status: 'deleted' } })).statusCode, 400);
  assert.equal((await call({ method: 'POST', body: { action: 'contact-status', id: 'nope', status: 'read' } })).statusCode, 404);
});

test('opening a replied inbox message keeps it marked replied', async () => {
  store.set('inbox:m1', { id: 'm1', from: 'a@example.com', subject: 'Hi', status: 'replied', timestamp: '2026-12-01T10:00:00Z' });
  sets.set('inbox:all', new Set(['m1']));
  await call({ method: 'POST', body: { action: 'mark-read', id: 'm1' } });
  assert.equal(store.get('inbox:m1').status, 'replied');
  await call({ method: 'POST', body: { action: 'inbox-status', id: 'm1', status: 'unread' } });
  assert.equal(store.get('inbox:m1').status, 'unread');
  const res = await call({ query: { resource: 'inbox' } });
  assert.equal(res.body.unread, 1);
});

test('a reply escapes HTML typed into it and marks the contact message replied', async () => {
  seedContact('c9', 'read');
  sentEmails.length = 0;
  const res = await call({ method: 'POST', body: { action: 'reply', contactId: 'c9', to: 'c9@example.com', subject: 'Re: hi', body: 'Use <b>this</b>\nThanks' } });
  assert.equal(res.statusCode, 200);
  assert.equal(sentEmails.length, 1);
  assert.match(sentEmails[0].html, /Use &lt;b&gt;this&lt;\/b&gt;<br>Thanks/);
  assert.equal(sentEmails[0].text, 'Use <b>this</b>\nThanks');
  assert.equal(store.get('contact:c9').status, 'replied');
});

test('CSV export neutralises spreadsheet formulas', async () => {
  seedContact('c10', 'unread', { name: '=HYPERLINK("http://evil")', message: 'a, "quoted"\nline' });
  const res = await call({ query: { resource: 'contact', format: 'csv' } });
  assert.equal(res.headers['Content-Type'], 'text/csv');
  assert.match(res.body, /"'=HYPERLINK\(""http:\/\/evil""\)"/);
  assert.match(res.body, /"a, ""quoted""\nline"/);
});

test('each signup list loads on its own, without IPs', async () => {
  store.set('newsletter:x@example.com', { email: 'x@example.com', source: 'blog', timestamp: '2026-12-02T00:00:00Z', ip: '203.0.113.9' });
  sets.set('newsletter:all', new Set(['x@example.com', 'orphan@example.com']));
  sets.set('waitlist:all', new Set(['w@example.com']));
  const res = await call({ query: { resource: 'waitlist', list: 'newsletter' } });
  assert.equal(res.body.list, 'newsletter');
  assert.equal(res.body.total, 2);
  assert.equal(res.body.signups[0].email, 'x@example.com');
  assert.equal(res.body.signups[0].ip, undefined);
  assert.equal(res.body.signups[1].email, 'orphan@example.com');
  assert.equal((await call({ query: { resource: 'waitlist', list: 'license' } })).statusCode, 400);
  const counts = await call({ query: { resource: 'list-counts' } });
  assert.deepEqual(counts.body.counts, { waitlist: 1, newsletter: 2, 'app-waitlist': 0, 'video-waitlist': 0 });
});

test('licenses list every plan once, newest first, and search by email or key', async () => {
  store.set('license:FAUX-AAAA-AAAA-AAAA', { key: 'FAUX-AAAA-AAAA-AAAA', email: 'old@example.com', plan: 'yearly', status: 'active', createdAt: 1 });
  store.set('license:FAUX-BBBB-BBBB-BBBB', { key: 'FAUX-BBBB-BBBB-BBBB', email: 'New@Example.com', plan: 'monthly', status: 'active', createdAt: 2 });
  store.set('email:new@example.com', 'FAUX-BBBB-BBBB-BBBB');
  // Switched from monthly to yearly: still in the monthly set
  sets.set('licenses:plan:monthly', new Set(['FAUX-AAAA-AAAA-AAAA', 'FAUX-BBBB-BBBB-BBBB']));
  sets.set('licenses:plan:yearly', new Set(['FAUX-AAAA-AAAA-AAAA']));
  const all = await call({ query: { resource: 'licenses' } });
  assert.equal(all.body.trialTokens, 50);
  assert.deepEqual(all.body.licenses.map(l => l.key), ['FAUX-BBBB-BBBB-BBBB', 'FAUX-AAAA-AAAA-AAAA']);
  const byEmail = await call({ query: { resource: 'licenses', q: ' NEW@example.com ' } });
  assert.deepEqual(byEmail.body.licenses.map(l => l.key), ['FAUX-BBBB-BBBB-BBBB']);
  const byKey = await call({ query: { resource: 'licenses', q: 'faux-aaaa-aaaa-aaaa' } });
  assert.deepEqual(byKey.body.licenses.map(l => l.key), ['FAUX-AAAA-AAAA-AAAA']);
  const none = await call({ query: { resource: 'licenses', q: 'nobody@example.com' } });
  assert.equal(none.body.total, 0);
});

test('phone-app poll returns numeric counts and the answers', async () => {
  hashes.set('app-interest:counts', { iphone: '4', android: '7' });
  lists.set('app-interest:responses', [JSON.stringify({ answer: 'android', page: '/check', touch: true, timestamp: '2026-12-03T00:00:00Z' })]);
  const res = await call({ query: { resource: 'app-interest' } });
  assert.deepEqual(res.body.counts, { iphone: 4, android: 7 });
  assert.equal(res.body.responses[0].answer, 'android');
});

test('revenue counts subscriptions by status and turns yearly prices into monthly revenue', async () => {
  const item = (amount, interval) => ({ items: { data: [{ quantity: 1, price: { unit_amount: amount, currency: 'usd', recurring: { interval, interval_count: 1 } } }] } });
  stripeData.subscriptions = [
    { status: 'active', ...item(499, 'month') },
    { status: 'active', ...item(3600, 'year') },
    { status: 'trialing', ...item(499, 'month') },
    { status: 'canceled', ...item(499, 'month'), trial_end: 1000, ended_at: 999999 },
    { status: 'canceled', ...item(499, 'month'), trial_end: 5000, ended_at: 5000 },
    { status: 'canceled', ...item(499, 'month'), trial_end: 5000, ended_at: 4000 },
  ];
  stripeData.invoices = [{ amount_paid: 499, currency: 'usd' }, { amount_paid: 0, currency: 'usd' }];
  const res = await call({ query: { resource: 'revenue' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.byStatus, { active: 2, trialing: 1, canceled: 3 });
  // A trial that ran out (or was cancelled during the trial) is not churn
  assert.equal(res.body.trialsEnded, 2);
  assert.equal(res.body.canceledAfterPaying, 1);
  assert.deepEqual(res.body.mrr, { usd: 799 });
  assert.deepEqual(res.body.paid30, { usd: 499 });
  assert.equal(res.body.paidCount, 1);
});
