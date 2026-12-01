'use strict';

// Apply Now: proof of income is two labelled uploads (bank statements and
// paystubs), both required, stored with their kind.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ejs = require('ejs');

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'income-docs-test-secret';
process.env.SITE_URL = 'https://www.hiveny.com';
process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_fake';

function stub(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports, children: [], paths: [] };
}

const queries = [];
stub('../db/pool', {
  async query(sql, params = []) {
    queries.push({ sql, params });
    if (/INSERT INTO tenant_applications/.test(sql)) return { rows: [{ id: 41 }] };
    if (/RETURNING hits/.test(sql)) return { rows: [{ hits: 1, expires_at: new Date(Date.now() + 60000) }] };
    return { rows: [] };
  }
});
stub('../utils/googleReviews', { getGoogleReviews: async () => ({ reviews: [], rating: 0, totalReviews: 0 }) });
let stored = 0;
const realStorage = require('../utils/storage');
stub('../utils/storage', {
  ...realStorage,
  storePrivateFile: async (file, prefix) => `${prefix}/file-${++stored}${path.extname(file.originalname)}`
});
const fakeStripe = () => ({
  checkout: { sessions: { create: async () => ({ id: 'cs_test_1', client_secret: 'cs_secret_1' }) } }
});
stub('stripe', fakeStripe);

const { groupIncomeDocs } = require('../utils/incomeDocs');
const app = require('../server');

let server;
let baseUrl;

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

test.after(() => new Promise((resolve) => server.close(resolve)));

function filledForm({ bank = 2, paystubs = 2 } = {}) {
  const fd = new FormData();
  const fields = {
    first_name: 'Dana', last_name: 'Smith', email: 'dana@example.com', phone: '555-123-4567',
    birthdate: '1995-04-02', ssn_last4: '1234', social_profile: 'https://linkedin.com/in/dana',
    emergency_contact_name: 'Sam Smith', emergency_contact_phone: '555-987-6543',
    emergency_contact_email: 'sam@example.com', emergency_contact_relationship: 'Parent'
  };
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const pdf = (name) => new File([Buffer.from('%PDF-1.4 test')], name, { type: 'application/pdf' });
  fd.append('id_front', pdf('front.pdf'));
  fd.append('id_back', pdf('back.pdf'));
  for (let i = 1; i <= bank; i++) fd.append('bank_statements', pdf(`statement-${i}.pdf`));
  for (let i = 1; i <= paystubs; i++) fd.append('paystubs', pdf(`paystub-${i}.pdf`));
  return fd;
}

async function submit(fd) {
  const res = await fetch(`${baseUrl}/apply-now/session`, { method: 'POST', body: fd });
  if (!/json/.test(res.headers.get('content-type') || '')) throw new Error(res.status + ' ' + (await res.text()).replace(/\s+/g, ' ').slice(0, 400));
  return { status: res.status, body: await res.json() };
}

test('the form shows two required uploads with their hints and no "Optional" wording', async () => {
  const html = await (await fetch(`${baseUrl}/apply-now`)).text();
  const section = html.slice(html.indexOf('Proof of Income'), html.indexOf('Emergency Contact'));
  assert.match(section, /<label for="bank_statements">Bank Statements <span class="required">\*<\/span><\/label>/);
  assert.match(section, /<label for="paystubs">Paystubs <span class="required">\*<\/span><\/label>/);
  assert.match(section, /name="bank_statements"[^>]*multiple required>/);
  assert.match(section, /name="paystubs"[^>]*multiple required>/);
  assert.match(section, />2 recent bank statements</);
  assert.match(section, />2 recent paystubs</);
  assert.doesNotMatch(section, /Optional/);
  assert.doesNotMatch(section, /under 4&nbsp;MB in total/);
  assert.doesNotMatch(html, /name="income_docs"/);
});

test('refuses an application without paystubs', async () => {
  const { status, body } = await submit(filledForm({ paystubs: 0 }));
  assert.equal(status, 400);
  assert.equal(body.error, 'Please upload your 2 recent paystubs.');
});

test('refuses an application without bank statements', async () => {
  const { status, body } = await submit(filledForm({ bank: 0 }));
  assert.equal(status, 400);
  assert.equal(body.error, 'Please upload your 2 recent bank statements.');
});

test('refuses more than 3 files of one type', async () => {
  const { status, body } = await submit(filledForm({ bank: 4 }));
  assert.equal(status, 400);
  assert.equal(body.error, 'Please upload at most 3 bank statement files.');
});

test('stores each file with its kind, bank statements first', async () => {
  queries.length = 0;
  const { status, body } = await submit(filledForm({ bank: 2, paystubs: 1 }));
  assert.equal(status, 200);
  assert.equal(body.clientSecret, 'cs_secret_1');
  const insert = queries.find((q) => /INSERT INTO tenant_applications/.test(q.sql));
  const docs = insert.params[3].income_docs;
  assert.deepEqual(docs.map((d) => [d.name, d.kind]), [
    ['statement-1.pdf', 'bank_statement'],
    ['statement-2.pdf', 'bank_statement'],
    ['paystub-1.pdf', 'paystub']
  ]);
  assert.ok(docs.every((d) => d.path.startsWith('pending/')));
});

test('groups stored files by type and keeps each file position', () => {
  const groups = groupIncomeDocs([
    { path: 'a.pdf', name: 'old.pdf' },
    { path: 'b.pdf', name: 'stub.pdf', kind: 'paystub' },
    { path: 'c.pdf', name: 'bank.pdf', kind: 'bank_statement' },
    null
  ]);
  assert.deepEqual(groups.map((g) => [g.label, g.items.map((i) => i.index)]), [
    ['Bank Statements', [2]],
    ['Paystubs', [1]],
    ['Bank Statements / Pay Stubs', [0]]
  ]);
  assert.deepEqual(groupIncomeDocs(undefined), []);
});

test('the admin list labels files as statements and paystubs, linking the right file', async () => {
  const html = await ejs.renderFile(path.join(__dirname, '..', 'views', 'admin', 'paid-applications.ejs'), {
    adminName: 'Admin',
    applications: [{
      id: 9, full_name: 'Dana Smith', email: 'dana@example.com', phone: '555-123-4567',
      amount_cents: 2000, paid_at: new Date('2026-12-01T15:00:00Z'), identity_status: 'not_started',
      answers: { income_docs: [
        { path: 'p/1.pdf', name: 'march.pdf', kind: 'bank_statement' },
        { path: 'p/2.pdf', name: 'stub.pdf', kind: 'paystub' },
        { path: 'p/3.jpg', name: 'april.jpg', kind: 'bank_statement' }
      ] }
    }]
  });
  assert.match(html, /Bank statements<\/div>/);
  assert.match(html, /Paystubs<\/div>/);
  assert.match(html, /doc\/0', true, this\.dataset\.label\)">Statement 1</);
  assert.match(html, /doc\/2', false, this\.dataset\.label\)">Statement 2</);
  assert.match(html, /doc\/1', true, this\.dataset\.label\)">Paystub 1</);
});
