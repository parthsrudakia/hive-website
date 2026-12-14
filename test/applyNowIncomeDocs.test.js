'use strict';

// Apply Now: the shared sign-in and Request Access form in front of it, then
// numbered sections, Apartment Details, and proof of income as four optional
// slots (two bank statements, two paystubs) stored with their kind.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ejs = require('ejs');

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'income-docs-test-secret';
process.env.SITE_URL = 'https://www.hiveny.com';
process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_fake';
process.env.APPLY_NOW_USERNAME = 'GuestTest';
process.env.APPLY_NOW_PASSWORD = 'test-only-pass';

function stub(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports, children: [], paths: [] };
}

const queries = [];
const sessions = new Map(); // a tiny stand-in for the session table
stub('../db/pool', {
  async query(sql, params = []) {
    queries.push({ sql, params });
    if (/SELECT sess FROM/.test(sql)) {
      return { rows: sessions.has(params[0]) ? [{ sess: JSON.parse(sessions.get(params[0])) }] : [] };
    }
    if (/\(sess, expire, sid\)/.test(sql)) {
      sessions.set(params[2], JSON.stringify(params[0]));
      return { rows: [{ sid: params[2] }] };
    }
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
const sentMail = [];
const realMailer = require('../utils/mailer');
stub('../utils/mailer', { ...realMailer, sendMail: async (msg) => { sentMail.push(msg); } });
const fakeStripe = () => ({
  checkout: { sessions: { create: async () => ({ id: 'cs_test_1', client_secret: 'cs_secret_1' }) } }
});
stub('stripe', fakeStripe);

const { groupIncomeDocs } = require('../utils/incomeDocs');
const app = require('../server');

let server;
let baseUrl;
let cookie = '';

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

test.after(() => new Promise((resolve) => server.close(resolve)));

async function signIn(username = 'GuestTest', password = 'test-only-pass') {
  const res = await fetch(`${baseUrl}/apply-now/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username, password })
  });
  const set = res.headers.getSetCookie().find((c) => c.startsWith('connect.sid='));
  return { res, cookie: set ? set.split(';')[0] : '' };
}

function page(pathname, withCookie = cookie) {
  return fetch(`${baseUrl}${pathname}`, { headers: withCookie ? { cookie: withCookie } : {} });
}

test('Apply Now shows the sign-in, not the form, until you sign in', async () => {
  const html = await (await page('/apply-now', '')).text();
  assert.match(html, /<h2>Sign <em>In\.<\/em><\/h2>/);
  assert.match(html, /name="username"[^>]*required/);
  assert.match(html, /name="password" id="apply-password" required/);
  assert.match(html, /href="\/apply-now\/request-access">Request Access</);
  assert.doesNotMatch(html, /<form class="apply-form" id="apply-form"|<input type="file"|<script src="https:\/\/js\.stripe\.com/);
});

test('a wrong password is refused', async () => {
  const { res, cookie: c } = await signIn('GuestTest', 'nope');
  assert.equal(res.status, 401);
  assert.match(await res.text(), /That username or password isn&#39;t right/);
  const html = await (await page('/apply-now', c)).text();
  assert.doesNotMatch(html, /<form class="apply-form" id="apply-form"/);
});

test('the shared login opens the form (username in any case)', async () => {
  const { res, cookie: c } = await signIn('guesttest', 'test-only-pass');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/apply-now');
  cookie = c;
  const html = await (await page('/apply-now')).text();
  assert.match(html, /<form class="apply-form" id="apply-form"/);
});

test('nobody can sign in when the login is not set on the server', async () => {
  const saved = process.env.APPLY_NOW_PASSWORD;
  delete process.env.APPLY_NOW_PASSWORD;
  try {
    const { res } = await signIn('GuestTest', '');
    assert.equal(res.status, 401);
  } finally {
    process.env.APPLY_NOW_PASSWORD = saved;
  }
});

test('the payment step refuses anyone not signed in', async () => {
  const res = await fetch(`${baseUrl}/apply-now/session`, { method: 'POST', body: filledForm() });
  assert.equal(res.status, 401);
  assert.match((await res.json()).error, /sign in again/);
});

test('Request Access asks for name, email, city, dates and budget', async () => {
  const html = await (await page('/apply-now/request-access', '')).text();
  for (const name of ['full_name', 'email', 'budget', 'start_date', 'end_date']) {
    assert.match(html, new RegExp(`name="${name}"[^>]*required`), name);
  }
  assert.match(html, /<select name="city" id="ra-city" required>/);
  for (const city of ['New York', 'Jersey City', 'Hoboken', 'Other']) assert.match(html, new RegExp(`<option value="${city}"`));
});

function requestBody(overrides = {}) {
  const { mintFormToken } = require('../utils/formGuard');
  const realNow = Date.now;
  Date.now = () => realNow() - 10000; // as if the page was opened 10s ago
  const form_ts = mintFormToken();
  Date.now = realNow;
  return new URLSearchParams({
    form_ts, company_website: '', full_name: 'Riya Shah', email: 'riya@example.com',
    city: 'Jersey City', start_date: '2027-02-01', end_date: '2027-07-31', budget: '$1,800',
    ...overrides
  });
}

test('a Request Access submission is saved for the team and both emails go out', async () => {
  queries.length = 0;
  sentMail.length = 0;
  const res = await fetch(`${baseUrl}/apply-now/request-access`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: requestBody()
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Thanks, Riya Shah\. We got your request/);
  const insert = queries.find((q) => /INSERT INTO applications/.test(q.sql));
  assert.match(insert.sql, /'access_request'/);
  assert.deepEqual(insert.params, ['Riya Shah', 'riya@example.com', 'Jersey City', '2027-02-01', '2027-07-31', 'Budget: $1,800 per month']);
  assert.equal(sentMail.length, 2);
  assert.match(sentMail[0].subject, /access request: Riya Shah/);
  assert.equal(sentMail[1].to, 'riya@example.com');
});

test('Request Access checks the dates and budget', async () => {
  for (const [overrides, message] of [
    [{ end_date: '2027-01-01' }, 'The end date must be after the start date.'],
    [{ budget: 'abc' }, 'Please enter your monthly budget in dollars.'],
    [{ city: 'Paris' }, 'Please choose a city.']
  ]) {
    const res = await fetch(`${baseUrl}/apply-now/request-access`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: requestBody(overrides)
    });
    assert.equal(res.status, 400, message);
    assert.match(await res.text(), new RegExp(message.replace(/[.$]/g, '\\$&')));
  }
});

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
  const res = await fetch(`${baseUrl}/apply-now/session`, { method: 'POST', body: fd, headers: { cookie } });
  if (!/json/.test(res.headers.get('content-type') || '')) throw new Error(res.status + ' ' + (await res.text()).replace(/\s+/g, ' ').slice(0, 400));
  return { status: res.status, body: await res.json() };
}

test('the form has the five numbered sections and none of the removed texts', async () => {
  const html = await (await page('/apply-now')).text();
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

test('proof of income has four optional slots under their two headings', async () => {
  const html = await (await page('/apply-now')).text();
  const section = html.slice(html.indexOf('<h3>Proof of Income'), html.indexOf('<h3>Emergency Contact'));
  const labels = [...section.matchAll(/<span class="upload-label">([^<]+)</g)].map((m) => m[1].trim());
  assert.deepEqual(labels, ['Bank Statement 1', 'Bank Statement 2', 'Paystub 1', 'Paystub 2']);
  for (const field of ['bank_statement_1', 'bank_statement_2', 'paystub_1', 'paystub_2']) {
    assert.match(section, new RegExp(`name="${field}" id="${field}" accept="image/\\*,application/pdf">`), field);
  }
  assert.doesNotMatch(section, /required|<span class="required">/);
  assert.match(section, /Bank Statements<\/div>\s*<p class="field-hint">2 recent bank statements<\/p>/);
  assert.match(section, /Paystubs<\/div>\s*<p class="field-hint">2 recent paystubs<\/p>/);
  assert.doesNotMatch(html, /name="income_docs"|name="paystubs"|name="bank_statements"/);
});

test('a student can pay without any bank statements or paystubs', async () => {
  queries.length = 0;
  const { status } = await submit(filledForm({ skip: ['bank_statement_1', 'bank_statement_2', 'paystub_1', 'paystub_2'] }));
  assert.equal(status, 200);
  const insert = queries.find((q) => /INSERT INTO tenant_applications/.test(q.sql));
  assert.deepEqual(insert.params[3].income_docs, []);
});

test('some documents and not others is fine too', async () => {
  queries.length = 0;
  const { status } = await submit(filledForm({ skip: ['bank_statement_2', 'paystub_1', 'paystub_2'] }));
  assert.equal(status, 200);
  const insert = queries.find((q) => /INSERT INTO tenant_applications/.test(q.sql));
  assert.deepEqual(insert.params[3].income_docs.map((d) => d.slot), ['Bank Statement 1']);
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
    [{ apartment_start: '2027-02-30' }, 'Please enter a valid move-in date and expected move-out date.'],
    [{ apartment_end: '2026-12-31' }, 'The expected move-out date must be after the move-in date.']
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
