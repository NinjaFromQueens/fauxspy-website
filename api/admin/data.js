const { Redis } = require('@upstash/redis');
const kv = new Redis({
  url: process.env.UPSTASH_REST_URL,
  token: process.env.UPSTASH_REST_TOKEN,
});
const { Resend } = require('resend');

const crypto = require('crypto');

const LISTS = { waitlist: 'waitlist', newsletter: 'newsletter', 'app-waitlist': 'app-waitlist', 'video-waitlist': 'video-waitlist' };
const PLANS = ['monthly', 'yearly', 'video-monthly', 'video-yearly'];
// Same default as webhook.js: what a trial starts with, before the plan's allowance.
const TRIAL_TOKENS = parseInt(process.env.TRIAL_TOKENS) || 50;
const CONTACT_STATUSES = new Set(['unread', 'read', 'replied']);
const INBOX_STATUSES = new Set(['unread', 'read']);

module.exports = async (req, res) => {
  const adminToken = req.headers['x-admin-token'] || req.headers['authorization']?.replace('Bearer ', '') || req.query.token;
  const secret = process.env.ADMIN_TOKEN;
  const valid = adminToken && secret &&
    adminToken.length === secret.length &&
    crypto.timingSafeEqual(Buffer.from(adminToken), Buffer.from(secret));
  if (!valid) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // ── POST: mark-read, set statuses, reply ────────────────────────────────────
  if (req.method === 'POST') {
    const { action, id, contactId, to, subject, body, messageId, status } = req.body || {};

    if (action === 'mark-read' || action === 'inbox-status') {
      const next = action === 'mark-read' ? 'read' : status;
      if (!INBOX_STATUSES.has(next)) return res.status(400).json({ error: 'Invalid status' });
      try {
        const record = await kv.get(`inbox:${id}`);
        if (!record) return res.status(404).json({ error: 'Message not found' });
        if (record.status !== next && !(next === 'read' && record.status === 'replied')) {
          record.status = next;
          await kv.set(`inbox:${id}`, record);
        }
        return res.status(200).json({ success: true, status: record.status });
      } catch (err) {
        return res.status(500).json({ error: 'Failed to update message', message: err.message });
      }
    }

    if (action === 'contact-status') {
      if (!CONTACT_STATUSES.has(status)) return res.status(400).json({ error: 'Invalid status' });
      try {
        const record = await kv.get(`contact:${id}`);
        if (!record) return res.status(404).json({ error: 'Message not found' });
        record.status = status;
        await kv.set(`contact:${id}`, record);
        return res.status(200).json({ success: true, status });
      } catch (err) {
        return res.status(500).json({ error: 'Failed to update message', message: err.message });
      }
    }

    if (action === 'reply') {
      if (!to || !subject || !body) {
        return res.status(400).json({ error: 'to, subject, and body are required' });
      }
      if (!process.env.RESEND_API_KEY) {
        return res.status(500).json({ error: 'RESEND_API_KEY not configured' });
      }
      try {
        const resend = new Resend(process.env.RESEND_API_KEY);
        const from = process.env.RESEND_FROM_EMAIL || 'Faux Spy <hello@fauxspy.com>';

        const emailPayload = {
          from,
          to,
          subject,
          html: `<div style="font-family:-apple-system,BlinkMacSystemFont,sans-serif;color:#1a1f2e;max-width:600px;margin:0 auto;padding:20px;">
${escapeHtml(body).replace(/\n/g, '<br>')}
<hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0;">
<p style="color:#94a3b8;font-size:12px;">Faux Spy &middot; <a href="https://www.fauxspy.com" style="color:#d97706;">fauxspy.com</a></p>
</div>`,
          text: body,
        };

        if (messageId) {
          emailPayload.headers = {
            'In-Reply-To': messageId,
            'References': messageId,
          };
        }

        const { error } = (await resend.emails.send(emailPayload)) || {};
        if (error) return res.status(502).json({ error: 'Resend rejected the reply', message: error.message });

        const repliedAt = new Date().toISOString();
        const recordKey = contactId ? `contact:${contactId}` : id ? `inbox:${id}` : null;
        if (recordKey) {
          const record = await kv.get(recordKey);
          if (record) {
            record.status = 'replied';
            record.repliedAt = repliedAt;
            await kv.set(recordKey, record);
          }
        }

        return res.status(200).json({ success: true, repliedAt });
      } catch (err) {
        console.error('Reply send error:', err);
        return res.status(500).json({ error: 'Failed to send reply', message: err.message });
      }
    }

    if (action === 'inbox-debug') {
      const apiKey = process.env.RESEND_API_KEY;
      if (!apiKey) return res.status(500).json({ error: 'RESEND_API_KEY not configured' });
      const raw = await fetch('https://api.resend.com/emails/receiving?limit=100', {
        headers: { Authorization: `Bearer ${apiKey}` }
      });
      const body = await raw.json();
      return res.status(raw.status).json({ resendStatus: raw.status, body });
    }

    if (action === 'backfill') {
      const apiKey = process.env.RESEND_API_KEY;
      if (!apiKey) return res.status(500).json({ error: 'RESEND_API_KEY not configured' });
      try {
        const listResp = await fetch('https://api.resend.com/emails/receiving?limit=100', {
          headers: { Authorization: `Bearer ${apiKey}` }
        });
        if (!listResp.ok) {
          const errText = await listResp.text();
          return res.status(502).json({ error: 'Resend API error', message: errText });
        }
        const { data: emails = [] } = await listResp.json();
        let imported = 0, skipped = 0;
        for (const email of emails) {
          const emailId = email.id;
          if (!emailId) { skipped++; continue; }
          // Use Resend email.id as the record key — stable, no random ID collisions
          if (await kv.get(`inbox:${emailId}`)) { skipped++; continue; }
          // Clear any orphaned dedup key left by a previous timed-out backfill run
          await kv.del(`inbox:dedup:${emailId}`);
          const fromRaw = email.from || '';
          const m = fromRaw.match(/^(.+?)\s*<([^>]+)>$/);
          const fromName = m ? m[1].trim() : '';
          const fromEmail = m ? m[2].trim() : fromRaw.trim();
          if (!fromEmail) { skipped++; continue; }
          // Store list metadata only — no per-email detail fetch avoids Vercel timeout
          const record = {
            id: emailId,
            from: fromEmail, fromName,
            subject: email.subject || '(no subject)',
            text: '', html: '',
            messageId: email.message_id || '',
            inReplyTo: '',
            timestamp: email.created_at,
            status: 'unread'
          };
          await kv.set(`inbox:${emailId}`, record);
          await kv.sadd('inbox:all', emailId);
          imported++;
        }
        return res.status(200).json({ ok: true, imported, skipped, total: emails.length });
      } catch (err) {
        return res.status(500).json({ error: 'Backfill failed', message: err.message });
      }
    }

    return res.status(400).json({ error: 'Unknown action' });
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const resource = req.query.resource;

  // ── GET phone funnel (last 30 days of /api/funnel counts) ────────────────────
  if (resource === 'funnel') {
    try {
      const { readFunnel, STEPS } = require('../_lib/funnel');
      return res.status(200).json({ steps: STEPS, days: await readFunnel(30) });
    } catch (error) {
      console.error('Admin funnel error:', error);
      return res.status(500).json({ error: 'Failed to load funnel', message: error.message });
    }
  }

  // ── GET inbox ───────────────────────────────────────────────────────────────
  if (resource === 'inbox') {
    try {
      const valid = await loadRecords('inbox');
      // The stored counter drifted (it was never decremented for replies to
      // already-read mail), so the count comes from the records themselves and
      // the counter is corrected for anything else that reads it.
      const unread = await syncUnread('inbox:unread', valid);
      return res.status(200).json({ unread, total: valid.length, messages: valid });
    } catch (err) {
      console.error('Admin inbox error:', err);
      return res.status(500).json({ error: 'Failed to load inbox', message: err.message });
    }
  }

  // ── GET contact ─────────────────────────────────────────────────────────────
  if (resource === 'contact') {
    try {
      const valid = await loadRecords('contact');
      const unread = await syncUnread('contact:unread', valid);
      const count = valid.length;

      if (req.query.format === 'csv') {
        const csv = [
          'id,timestamp,name,email,topic,status,message',
          ...valid.map(s =>
            [s.id, s.timestamp, s.name, s.email, s.topic, s.status, s.message].map(escapeCSV).join(',')
          )
        ].join('\n');
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename="contacts.csv"');
        return res.status(200).send(csv);
      }

      return res.status(200).json({ count, unread, total: count, submissions: valid });
    } catch (error) {
      console.error('Admin contact error:', error);
      return res.status(500).json({ error: 'Failed to load submissions' });
    }
  }

  // ── GET waitlist / newsletter / app-waitlist / video-waitlist ─────────────────────────────────
  if (resource === 'waitlist') {
    const prefix = LISTS[req.query.list || 'waitlist'];
    if (!prefix) return res.status(400).json({ error: 'Unknown list' });
    try {
      const emails = await kv.smembers(`${prefix}:all`) || [];

      const records = await getMany(emails.map(email => `${prefix}:${email}`));
      const fullData = emails.map((email, i) => (records[i] && typeof records[i] === 'object' ? records[i] : { email }));

      fullData.sort((a, b) => {
        if (!a?.timestamp) return 1;
        if (!b?.timestamp) return -1;
        return new Date(b.timestamp) - new Date(a.timestamp);
      });

      if (req.query.format === 'csv') {
        const csv = [
          'email,source,timestamp',
          ...fullData.map(d => [d.email, d.source, d.timestamp].map(escapeCSV).join(','))
        ].join('\n');
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${prefix}.csv"`);
        return res.status(200).send(csv);
      }

      // IPs stay in Redis for abuse checks but aren't needed to read the list.
      const signups = fullData.map(({ ip, ...rest }) => rest);
      return res.status(200).json({ list: prefix, count: signups.length, total: signups.length, signups });
    } catch (error) {
      console.error('Admin waitlist error:', error);
      return res.status(500).json({ error: 'Failed to load waitlist', message: error.message });
    }
  }

  // ── GET list sizes, for the overview ─────────────────────────────────────────
  if (resource === 'list-counts') {
    try {
      const counts = {};
      await Promise.all(Object.keys(LISTS).map(async (name) => {
        counts[name] = await kv.scard(`${LISTS[name]}:all`) || 0;
      }));
      return res.status(200).json({ counts });
    } catch (error) {
      return res.status(500).json({ error: 'Failed to count lists', message: error.message });
    }
  }

  // ── GET uninstall feedback (from /goodbye) ───────────────────────────────────
  if (resource === 'feedback') {
    try {
      const raw = await kv.lrange('feedback:uninstall', 0, 999) || [];
      // @upstash/redis may already have parsed the JSON
      const entries = raw.map(e => (typeof e === 'string' ? JSON.parse(e) : e));
      const byReason = {};
      for (const e of entries) byReason[e.reason] = (byReason[e.reason] || 0) + 1;
      return res.status(200).json({ total: entries.length, byReason, entries });
    } catch (error) {
      console.error('Admin feedback error:', error);
      return res.status(500).json({ error: 'Failed to load feedback', message: error.message });
    }
  }

  // ── GET "would you use a phone app?" poll ────────────────────────────────────
  if (resource === 'app-interest') {
    try {
      const counts = await kv.hgetall('app-interest:counts') || {};
      const raw = await kv.lrange('app-interest:responses', 0, 499) || [];
      const responses = raw.map(e => (typeof e === 'string' ? JSON.parse(e) : e));
      for (const k of Object.keys(counts)) counts[k] = Number(counts[k]) || 0;
      return res.status(200).json({ counts, responses });
    } catch (error) {
      console.error('Admin app-interest error:', error);
      return res.status(500).json({ error: 'Failed to load poll', message: error.message });
    }
  }

  // ── GET licenses (customers) ─────────────────────────────────────────────────
  if (resource === 'licenses') {
    try {
      const q = String(req.query.q || '').trim();
      let keys;
      if (q) {
        const key = q.includes('@') ? await kv.get(`email:${q.toLowerCase()}`) : q.toUpperCase();
        keys = key ? [key] : [];
      } else {
        const sets = await Promise.all(PLANS.map(p => kv.smembers(`licenses:plan:${p}`)));
        // A plan switch updates license.plan but leaves the key in its first
        // plan's set, so keys are de-duplicated and the plan is read from the license.
        keys = [...new Set(sets.flat().filter(Boolean))];
      }
      const licenses = (await getMany(keys.map(k => `license:${k}`)))
        .filter(l => l && typeof l === 'object');
      licenses.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      return res.status(200).json({ total: licenses.length, trialTokens: TRIAL_TOKENS, licenses });
    } catch (error) {
      console.error('Admin licenses error:', error);
      return res.status(500).json({ error: 'Failed to load licenses', message: error.message });
    }
  }

  // ── GET revenue snapshot from Stripe ─────────────────────────────────────────
  if (resource === 'revenue') {
    if (!process.env.STRIPE_SECRET_KEY) return res.status(200).json({ configured: false });
    try {
      const { getStripe } = require('../_lib/stripe');
      const stripe = getStripe();
      const subs = await stripe.subscriptions.list({ status: 'all', limit: 100 });
      const byStatus = {};
      const mrr = {};
      // Stripe counts a card-free trial that ran out as "canceled", the same as
      // a subscriber who paid and left. Split them so trials don't read as churn.
      let trialsEnded = 0, canceledAfterPaying = 0;
      for (const sub of subs.data || []) {
        byStatus[sub.status] = (byStatus[sub.status] || 0) + 1;
        if (sub.status === 'canceled') {
          const endedInTrial = sub.trial_end && sub.ended_at && sub.ended_at <= sub.trial_end + 3600;
          if (endedInTrial) trialsEnded++; else canceledAfterPaying++;
        }
        if (sub.status !== 'active' && sub.status !== 'past_due') continue;
        for (const item of sub.items?.data || []) {
          const price = item.price || {};
          const monthly = monthlyAmount(price.unit_amount || 0, price.recurring) * (item.quantity || 1);
          const cur = price.currency || 'usd';
          mrr[cur] = (mrr[cur] || 0) + monthly;
        }
      }
      const since = Math.floor(Date.now() / 1000) - 30 * 86400;
      const invoices = await stripe.invoices.list({ status: 'paid', created: { gte: since }, limit: 100 });
      const paid30 = {};
      let paidCount = 0;
      for (const inv of invoices.data || []) {
        if (!inv.amount_paid) continue;
        paidCount++;
        paid30[inv.currency] = (paid30[inv.currency] || 0) + inv.amount_paid;
      }
      for (const cur of Object.keys(mrr)) mrr[cur] = Math.round(mrr[cur]);
      return res.status(200).json({
        configured: true,
        byStatus,
        trialsEnded,
        canceledAfterPaying,
        mrr,
        paid30,
        paidCount,
        truncated: Boolean(subs.has_more || invoices.has_more),
      });
    } catch (error) {
      console.error('Admin revenue error:', error);
      return res.status(500).json({ error: 'Failed to load revenue', message: error.message });
    }
  }

  return res.status(400).json({ error: 'Missing or unknown resource parameter' });
};

async function loadRecords(prefix) {
  const ids = await kv.smembers(`${prefix}:all`) || [];
  const records = await getMany(ids.map(id => `${prefix}:${id}`));
  const valid = records.filter(r => r && typeof r === 'object');
  valid.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  return valid;
}

// One MGET instead of a GET per record: the panel reads every message, signup
// and license on each refresh, and Upstash bills per command.
async function getMany(keys) {
  const out = [];
  for (let i = 0; i < keys.length; i += 200) {
    const chunk = keys.slice(i, i + 200);
    out.push(...(chunk.length ? await kv.mget(...chunk) : []));
  }
  return out;
}

async function syncUnread(counterKey, records) {
  const unread = records.filter(r => r.status === 'unread').length;
  try {
    if (Number(await kv.get(counterKey) || 0) !== unread) await kv.set(counterKey, unread);
  } catch { /* the count shown comes from the records either way */ }
  return unread;
}

function monthlyAmount(unitAmount, recurring) {
  if (!recurring) return 0;
  const every = recurring.interval_count || 1;
  const perMonth = { day: 30, week: 52 / 12, month: 1, year: 1 / 12 }[recurring.interval] || 0;
  return (unitAmount * perMonth) / every;
}

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function escapeCSV(value) {
  if (value === undefined || value === null) return '';
  let str = String(value);
  // A cell starting with = + - @ runs as a formula when the CSV is opened in
  // a spreadsheet, and these cells hold text typed by strangers.
  if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
  if (/[",\n\r]/.test(str)) return '"' + str.replace(/"/g, '""') + '"';
  return str;
}
