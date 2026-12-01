'use strict';

// Apply Now: numbered sections, Apartment Details, and proof of income as
// four required slots (two bank statements, two paystubs) stored with their kind.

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

function filledForm({ skip = [], apartment = {} } = {}) {
  const fd = new FormData();
  const fields = {
    first_name: 'Dana', last_name: 'Smith', email: 'dana@example.com', phone: '555-123-4567',
    birthdate: '1995-04-02', ssn_last4: '1234', social_profile: 'https://linkedin.com/in/dana',
    emergency_contact_name: 'Sam Smith', emergency_contact_phone: '555-987-6543',
    emergency_contact_email: 'sam@example.com', emergency_contact_relationship: 'Parent',
    apartment_address: '628 Summit Ave', apartment_unit: '1504', apartment_room: '2',
    apartment_city: 'Jersey City', apartment_zip: '07306',
    apartment_start: '2027-01-01', apartment_end: '2027-12-31',
    ...apartment
  };
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const pdf = (name) => new File([Buffer.from('%PDF-1.4 test')], name, { type: 'application/pdf' });
  fd.append('id_front', pdf('front.pdf'));
  fd.append('id_back', pdf('back.pdf'));
  for (const field of ['bank_statement_1', 'bank_statement_2', 'paystub_1', 'paystub_2']) {
    if (!skip.includes(field)) fd.append(field, pdf(`${field}.pdf`));
  }
  return fd;
}

async function submit(fd) {
  const res = await fetch(`${baseUrl}/apply-now/session`, { method: 'POST', body: fd });
  if (!/json/.test(res.headers.get('content-type') || '')) throw new Error(res.status + ' ' + (await res.text()).replace(/\s+/g, ' ').slice(0, 400));
  return { status: res.status, body: await res.json() };
}

test('the form has the five numbered sections and none of the removed texts', async () => {
  const html = await (await fetch(`${baseUrl}/apply-now`)).text();
  const titles = [...html.matchAll(/<span class="step-num">(\d)<\/span><h3>([^<]+)<\/h3>/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(titles, ['1 Personal Info', '2 Apartment Details', '3 Identity Verification', '4 Proof of Income', '5 Emergency Contact']);
  for (const name of ['apartment_address', 'apartment_unit', 'apartment_room', 'apartment_city', 'apartment_zip', 'apartment_start', 'apartment_end']) {
    assert.match(html, new RegExp(`name="${name}"[^>]*required`), name);
  }
  assert.doesNotMatch(html, /Tell us about yourself below/);
  assert.doesNotMatch(html, /You must be 18 or older to apply/);
  assert.doesNotMatch(html, /Upload a clear photo of the front and back/);
  assert.doesNotMatch(html, /Select up to/);
  assert.doesNotMatch(html, /\(Optional\)/);
});

test('proof of income has four required slots under their two headings', async () => {
  const html = await (await fetch(`${baseUrl}/apply-now`)).text();
  const section = html.slice(html.indexOf('<h3>Proof of Income'), html.indexOf('<h3>Emergency Contact'));
  const labels = [...section.matchAll(/<span class="upload-label">([^<]+)</g)].map((m) => m[1].trim());
  assert.deepEqual(labels, ['Bank Statement 1', 'Bank Statement 2', 'Paystub 1', 'Paystub 2']);
  for (const field of ['bank_statement_1', 'bank_statement_2', 'paystub_1', 'paystub_2']) {
    assert.match(section, new RegExp(`name="${field}"[^>]*required>`), field);
  }
  assert.match(section, /Bank Statements<\/div>\s*<p class="field-hint">2 recent bank statements<\/p>/);
  assert.match(section, /Paystubs<\/div>\s*<p class="field-hint">2 recent paystubs<\/p>/);
  assert.doesNotMatch(html, /name="income_docs"|name="paystubs"|name="bank_statements"/);
});

test('refuses an application missing one slot', async () => {
  const { status, body } = await submit(filledForm({ skip: ['paystub_2'] }));
  assert.equal(status, 400);
  assert.equal(body.error, 'Please upload Paystub 2.');
});

test('refuses two files in one slot', async () => {
  const fd = filledForm();
  fd.append('bank_statement_1', new File([Buffer.from('%PDF-1.4 x')], 'extra.pdf', { type: 'application/pdf' }));
  const { status, body } = await submit(fd);
  assert.equal(status, 400);
  assert.equal(body.error, 'Please upload one file for Bank Statement 1.');
});

test('checks the apartment details', async () => {
  const cases = [
    [{ apartment_room: '' }, 'Please fill in all the apartment details.'],
    [{ apartment_zip: '7306' }, 'Please enter a valid 5-digit Zip Code.'],
    [{ apartment_start: '2027-02-30' }, 'Please enter valid start and end dates.'],
    [{ apartment_end: '2026-12-31' }, 'The end date must be after the start date.']
  ];
  for (const [apartment, message] of cases) {
    const { status, body } = await submit(filledForm({ apartment }));
    assert.equal(status, 400, message);
    assert.equal(body.error, message);
  }
});

test('stores the apartment details and each file with its kind and slot', async () => {
  queries.length = 0;
  const { status, body } = await submit(filledForm());
  assert.equal(status, 200);
  assert.equal(body.clientSecret, 'cs_secret_1');
  const insert = queries.find((q) => /INSERT INTO tenant_applications/.test(q.sql));
  const answers = insert.params[3];
  assert.deepEqual(answers.income_docs.map((d) => [d.name, d.kind, d.slot]), [
    ['bank_statement_1.pdf', 'bank_statement', 'Bank Statement 1'],
    ['bank_statement_2.pdf', 'bank_statement', 'Bank Statement 2'],
    ['paystub_1.pdf', 'paystub', 'Paystub 1'],
    ['paystub_2.pdf', 'paystub', 'Paystub 2']
  ]);
  assert.deepEqual(answers.apartment, {
    address: '628 Summit Ave', unit: '1504', room: '2', city: 'Jersey City', zip: '07306',
    start_date: '2027-01-01', end_date: '2027-12-31'
  });
  const docs = answers.income_docs;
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
      answers: { apartment: { address: '628 Summit Ave', unit: '1504', room: '2', city: 'Jersey City', zip: '07306', start_date: '2027-01-01', end_date: '2027-12-31' }, income_docs: [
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
  assert.match(html, /628 Summit Ave, Apt 1504/);
  assert.match(html, /Room 2 · Jersey City 07306/);
  assert.match(html, /01\/01\/27 to 12\/31\/27/);
});
