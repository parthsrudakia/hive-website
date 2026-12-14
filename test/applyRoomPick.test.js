'use strict';

// Apartment Details with the NJ room dropdown: the room list from the portal,
// the checks on a picked room, and the application row that queues the
// automatic agreement. New York (or anything not listed) keeps the typed
// address and the manual agreement.

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'room-pick-test-secret';
process.env.SITE_URL = 'https://www.hiveny.com';
process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_fake';
process.env.APPLY_NOW_USERNAME = 'GuestTest';
process.env.APPLY_NOW_PASSWORD = 'test-only-pass';
process.env.PORTAL_URL = 'https://portal.test';
process.env.APPLICATIONS_API_KEY = 'test-key';

const ROOM_NOW = '33333333-3333-4333-8333-000000000001';
const ROOM_LATER = '33333333-3333-4333-8333-000000000002';
const ROOM_OTHER_BUILDING = '33333333-3333-4333-8333-000000000003';

// Fixed "today" for the pure checks below.
const TODAY = '2026-12-08';
const portalRooms = [
  {
    room_id: ROOM_NOW, property_id: 'p1', building_name: 'Singh Tower', street_address: '2 Journal Sq Plaza',
    unit_number: '1504', room_number: '1', neighborhood: 'JSQ',
    address: '2 Journal Sq Plaza, Apt 1504, Jersey City, NJ 07306',
    rent: { base: 1700, services: 125, total: 1825 }, available_from: null
  },
  {
    room_id: ROOM_LATER, property_id: 'p1', building_name: 'Singh Tower', street_address: '2 Journal Sq Plaza',
    unit_number: '1504', room_number: '2', neighborhood: 'JSQ',
    address: '2 Journal Sq Plaza, Apt 1504, Jersey City, NJ 07306',
    rent: { base: 1650, services: 125, total: 1775 }, available_from: '2099-01-15'
  },
  {
    room_id: ROOM_OTHER_BUILDING, property_id: 'p2', building_name: null, street_address: '505 Summit Ave',
    unit_number: '4B', room_number: '3', neighborhood: 'The Heights',
    address: '505 Summit Ave, Apt 4B, Jersey City, NJ',
    rent: { base: 1500, services: 125, total: 1625 }, available_from: null
  },
  // Missing what the form needs: dropped.
  { room_id: 'not-a-uuid', street_address: 'x', unit_number: '1', room_number: '1', address: 'x', rent: { total: 1 } },
  { room_id: '33333333-3333-4333-8333-000000000009', street_address: '1 A St', unit_number: '1', room_number: '1', address: '1 A St', rent: { total: null } }
];

// --- Fake portal and database ----------------------------------------------
let portalUp = true;
let portalCalls = 0;
// 'normal', 'null-body' (200 with a JSON null) or 'throws' (an answer that
// throws while it is read, standing in for anything unexpected).
let portalMode = 'normal';
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith('https://portal.test/')) return realFetch(url, init);
  portalCalls++;
  if (!portalUp) throw new TypeError('fetch failed');
  if (String(url).endsWith('/api/applications/rooms')) {
    assert.equal(init.headers.Authorization, 'Bearer test-key');
    if (portalMode === 'null-body') return { status: 200, json: async () => null };
    if (portalMode === 'throws') {
      return { status: 200, json: async () => ({ get rooms() { throw new TypeError('unexpected answer'); } }) };
    }
    return {
      status: 200,
      json: async () => ({ as_of: TODAY, first_month: { full_month_until_day: 1 }, rooms: portalRooms })
    };
  }
  throw new Error('unexpected portal call: ' + url);
};

function stub(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports, children: [], paths: [] };
}
const inserts = [];
const sessions = new Map();
stub('../db/pool', {
  async query(sql, params = []) {
    if (/SELECT sess FROM/.test(sql)) {
      return { rows: sessions.has(params[0]) ? [{ sess: JSON.parse(sessions.get(params[0])) }] : [] };
    }
    if (/\(sess, expire, sid\)/.test(sql)) {
      sessions.set(params[2], JSON.stringify(params[0]));
      return { rows: [{ sid: params[2] }] };
    }
    if (/INSERT INTO tenant_applications/.test(sql)) {
      inserts.push({ sql, params });
      return { rows: [{ id: 51 }] };
    }
    if (/RETURNING hits/.test(sql)) return { rows: [{ hits: 1, expires_at: new Date(Date.now() + 60000) }] };
    return { rows: [] };
  }
});
stub('../utils/googleReviews', { getGoogleReviews: async () => ({ reviews: [], rating: 0, totalReviews: 0 }) });
const realStorage = require('../utils/storage');
let stored = 0;
stub('../utils/storage', { ...realStorage, storePrivateFile: async (file, prefix) => `${prefix}/file-${++stored}.pdf` });
const realMailer = require('../utils/mailer');
stub('../utils/mailer', { ...realMailer, sendMail: async () => {} });
stub('stripe', () => ({ checkout: { sessions: { create: async () => ({ id: 'cs_test_9', client_secret: 'cs_secret_9' }) } } }));

const { readApartment, roomOptions, apartmentSummary, firstMonthRent } = require('../utils/apartmentDetails');
const { fetchApplicationRooms, clearRoomsCache, completeApplication } = require('../utils/portalApplications');
const app = require('../server');

// --- Pure checks -------------------------------------------------------------
const rooms = () => portalRooms.slice(0, 3).map((r) => ({
  room_id: r.room_id, building: r.building_name, street: r.street_address, unit: r.unit_number,
  room: r.room_number, neighborhood: r.neighborhood, address: r.address,
  rent_total: r.rent.total, rent_base: r.rent.base, rent_services: r.rent.services, available_from: r.available_from
}));
const dates = { apartment_start: '2026-12-15', apartment_end: '2027-06-14' };

test('a picked room takes its address and rent from the portal, not the form', () => {
  const { apartment, error } = readApartment(
    { apartment_choice: ROOM_NOW, ...dates, apartment_address: 'typed street', apartment_zip: '99999' },
    { rooms: rooms(), today: TODAY }
  );
  assert.equal(error, undefined);
  assert.deepEqual(apartment, {
    portal_room_id: ROOM_NOW,
    address: '2 Journal Sq Plaza',
    unit: '1504',
    room: '1',
    full_address: '2 Journal Sq Plaza, Apt 1504, Jersey City, NJ 07306',
    neighborhood: 'JSQ',
    rent_total: 1825,
    deposit: 1825,
    start_date: '2026-12-15',
    end_date: '2027-06-14'
  });
  assert.equal(apartmentSummary(apartment), 'Room 1, 2 Journal Sq Plaza, Apt 1504, Jersey City, NJ 07306');
  // The portal's own deposit is kept when it differs from the rent.
  const withDeposit = rooms().map((r) => ({ ...r, deposit: 1000 }));
  assert.equal(readApartment({ apartment_choice: ROOM_NOW, ...dates }, { rooms: withDeposit, today: TODAY }).apartment.deposit, 1000);
});

test('a picked room is checked: still listed, real dates, not before it is free', () => {
  const read = (body) => readApartment(body, { rooms: rooms(), today: TODAY }).error;
  assert.match(read({ apartment_choice: '33333333-3333-4333-8333-00000000dead', ...dates }), /no longer available/);
  assert.equal(read({ apartment_choice: ROOM_NOW, apartment_start: '2026-12-01', apartment_end: '2027-01-01' }), 'The move-in date must be today or later.');
  assert.equal(read({ apartment_choice: ROOM_NOW, apartment_start: '2027-01-01', apartment_end: '2027-01-01' }), 'The expected move-out date must be after the move-in date.');
  assert.equal(read({ apartment_choice: ROOM_LATER, ...dates }), 'This room is available from Jan 15, 2099, so please pick a move-in date on or after that.');
  assert.equal(read({ apartment_choice: ROOM_LATER, apartment_start: '2099-01-15', apartment_end: '2099-07-14' }), undefined);
  // No pick is only refused when the page showed the dropdown.
  assert.equal(read({ ...dates, apartment_dropdown: '1' }), 'Please choose your room in Apartment Details.');
  assert.equal(read({ ...dates }), 'Please fill in all the apartment details.');
});

test('"New York or not listed" needs the typed address, as before', () => {
  const read = (body) => readApartment(body, { rooms: rooms(), today: TODAY });
  assert.equal(read({ apartment_choice: 'other', ...dates }).error, 'Please fill in all the apartment details.');
  const typed = {
    apartment_choice: 'other', apartment_address: '123 E 54th St', apartment_unit: '2', apartment_room: '1',
    apartment_city: 'New York', apartment_zip: '10022', ...dates
  };
  assert.deepEqual(read(typed).apartment, {
    address: '123 E 54th St', unit: '2', room: '1', city: 'New York', zip: '10022',
    start_date: '2026-12-15', end_date: '2027-06-14'
  });
  assert.equal(read({ ...typed, apartment_zip: '1002' }).error, 'Please enter a valid 5-digit Zip Code.');
  // No dropdown (portal down): typed fields with no choice at all.
  const { apartment_choice, ...noChoice } = typed;
  void apartment_choice;
  assert.equal(readApartment(noChoice, { rooms: [], today: TODAY }).apartment.address, '123 E 54th St');
});

test('the dropdown groups rooms by building and lists only the apartment and room', () => {
  // Same building, street stored with and without the city: one group.
  const withCity = { ...rooms()[0], room_id: '33333333-3333-4333-8333-000000000004', room: '3', street: '2 Journal Sq Plaza, Jersey City, NJ 07306' };
  assert.equal(roomOptions([...rooms(), withCity], TODAY)[0].options.length, 3);
  const groups = roomOptions(rooms(), TODAY);
  assert.deepEqual(groups.map((g) => g.label), ['Singh Tower, 2 Journal Sq Plaza', '505 Summit Ave']);
  assert.deepEqual(groups[0].options.map((o) => o.label), [
    'Apt 1504, Room 1',
    'Apt 1504, Room 2'
  ]);
  assert.deepEqual(groups[0].options[0], {
    value: ROOM_NOW,
    label: 'Apt 1504, Room 1',
    unit: 'Singh Tower, 2 Journal Sq Plaza, Jersey City, NJ 07306',
    apt: '1504',
    roomType: '1',
    rent: '$1,825',
    rentBreakdown: '$1,700 rent + $125 services',
    deposit: '$1,825',
    total: 1825,
    minStart: TODAY
  });
  // No price or date in the list; a later room still can't be moved into early.
  assert.equal(groups[0].options[1].minStart, '2099-01-15');
  assert.equal(groups[1].options[0].unit, '505 Summit Ave, Jersey City, NJ');
});

test('the unit drops the apartment from the address however it is written', () => {
  const unit = (address, extra = {}) => roomOptions([{ ...rooms()[2], address, ...extra }], TODAY)[0].options[0].unit;
  assert.equal(unit('505 Summit Ave Apt 4B, Jersey City, NJ'), '505 Summit Ave, Jersey City, NJ');
  assert.equal(unit('505 Summit Ave, Unit 4B, Jersey City, NJ 07306'), '505 Summit Ave, Jersey City, NJ 07306');
  assert.equal(unit('505 Summit Ave, #4B, Jersey City, NJ'), '505 Summit Ave, Jersey City, NJ');
  assert.equal(unit('Summit House, 505 Summit Ave, Jersey City', { building: 'Summit House' }), 'Summit House, 505 Summit Ave, Jersey City');
  // "Room 2" and "2" both show as 2, like Inventory.
  assert.equal(roomOptions([{ ...rooms()[2], room: 'Room 2' }], TODAY)[0].options[0].roomType, '2');
});

test('the room list keeps only complete rooms, is cached, and says when the portal is down', async () => {
  clearRoomsCache();
  const first = await fetchApplicationRooms();
  assert.equal(first.status, 'ok');
  assert.deepEqual(first.rooms.map((r) => r.room_id), [ROOM_NOW, ROOM_LATER, ROOM_OTHER_BUILDING]);
  const calls = portalCalls;
  await fetchApplicationRooms();
  assert.equal(portalCalls, calls, 'second read comes from the cache');

  portalUp = false;
  try {
    const down = await fetchApplicationRooms({ fresh: true });
    assert.equal(down.status, 'unavailable');
    assert.deepEqual(down.rooms, []);
  } finally {
    portalUp = true;
    clearRoomsCache();
  }
});

test('the agreement call sends the room id, and a refused room stops the retries', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return { status: 400, json: async () => ({ ok: false, status: 'room_unavailable', error: 'That room is no longer available.' }) };
  };
  const r = await completeApplication({
    room_id: ROOM_NOW, full_name: 'Dana Smith', email: 'dana@example.com', phone: '555',
    start_date: '2026-12-15', end_date: '2027-06-14', website_application_id: 51
  }, { fetchImpl });
  assert.deepEqual(calls[0], {
    room_id: ROOM_NOW, full_name: 'Dana Smith', email: 'dana@example.com', phone: '555',
    start_date: '2026-12-15', end_date: '2027-06-14', website_application_id: '51'
  });
  assert.deepEqual(r, { outcome: 'failed', status: 'room_unavailable', error: 'That room is no longer available.' });
});

// --- Through the website ------------------------------------------------------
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
  const res = await realFetch(`${baseUrl}/apply-now/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'GuestTest', password: 'test-only-pass' })
  });
  cookie = res.headers.getSetCookie().find((c) => c.startsWith('connect.sid=')).split(';')[0];
});

test.after(() => new Promise((resolve) => server.close(resolve)));

const formPage = async () => (await realFetch(`${baseUrl}/apply-now`, { headers: { cookie } })).text();

function form(apartment) {
  const fd = new FormData();
  const fields = {
    first_name: 'Dana', last_name: 'Smith', email: 'dana@example.com', phone: '555-123-4567',
    birthdate: '1995-04-02', ssn_last4: '1234', social_profile: 'https://linkedin.com/in/dana',
    emergency_contact_name: 'Sam Smith', emergency_contact_phone: '555-987-6543',
    emergency_contact_email: 'sam@example.com', emergency_contact_relationship: 'Parent',
    ...apartment
  };
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const pdf = (name) => new File([Buffer.from('%PDF-1.4 test')], name, { type: 'application/pdf' });
  fd.append('id_front', pdf('front.pdf'));
  fd.append('id_back', pdf('back.pdf'));
  return fd;
}

async function submit(fd) {
  const res = await realFetch(`${baseUrl}/apply-now/session`, { method: 'POST', body: fd, headers: { cookie } });
  return { status: res.status, body: await res.json() };
}

test('the form offers the NJ rooms and hides the typed address until "New York or not listed"', async () => {
  clearRoomsCache();
  const html = await formPage();
  assert.match(html, /<select name="apartment_choice" id="apartment-choice" required>/);
  assert.match(html, /<input type="hidden" name="apartment_dropdown" value="1">/);
  assert.match(html, /<optgroup label="Singh Tower, 2 Journal Sq Plaza">/);
  assert.match(html, new RegExp(`<option value="${ROOM_NOW}"[^>]*data-rent="\\$1,825"[^>]*data-deposit="\\$1,825"`));
  assert.match(html, new RegExp(`<option value="${ROOM_NOW}" data-unit="Singh Tower, 2 Journal Sq Plaza, Jersey City, NJ 07306" data-apt="1504" data-room-type="1"`));
  assert.match(html, />Apt 1504, Room 1<\/option>/);
  assert.doesNotMatch(html, /Available now|\/month ·/);
  assert.match(html, /<label for="room-unit">Unit<\/label>/);
  assert.match(html, /<label for="room-apt">Apt #<\/label>/);
  assert.match(html, /<label for="room-type">Room Type<\/label>/);
  assert.match(html, /<label for="apartment-start">Move-in Date <span class="required">\*<\/span><\/label>/);
  assert.match(html, /<label for="apartment-end">Expected Move-out Date <span class="required">\*<\/span><\/label>\s*<input type="date" name="apartment_end"[^>]*>\s*<span class="field-hint">30-day notice will be required\.<\/span>/);
  assert.match(html, /<option value="other">New York or not listed<\/option>/);
  assert.match(html, /<div class="typed-address" id="typed-address" hidden>/);
  assert.match(html, /name="apartment_address"[^>]*required[^>]* disabled>/);
});

test('with the portal down, the form falls back to the typed address', async () => {
  clearRoomsCache();
  portalUp = false;
  try {
    const html = await formPage();
    assert.doesNotMatch(html, /id="apartment-choice"/);
    assert.doesNotMatch(html, /name="apartment_dropdown"/);
    assert.match(html, /<div class="typed-address" id="typed-address">/);
    assert.doesNotMatch(html, /name="apartment_address"[^>]* disabled>/);
  } finally {
    portalUp = true;
    clearRoomsCache();
  }
});

test('a picked room is saved with the room id and dates that queue the agreement', async () => {
  inserts.length = 0;
  const start = '2099-02-01';
  const r = await submit(form({ apartment_choice: ROOM_LATER, apartment_start: start, apartment_end: '2099-08-01' }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [{ sql, params }] = inserts;
  assert.match(sql, /portal_room_id, lease_start, lease_end/);
  assert.equal(params[5], ROOM_LATER);
  assert.equal(params[6], start);
  assert.equal(params[7], '2099-08-01');
  assert.equal(params[3].apartment.full_address, '2 Journal Sq Plaza, Apt 1504, Jersey City, NJ 07306');
  assert.equal(params[3].apartment.rent_total, 1775);
});

test('"New York or not listed" is saved without a room, so the team sends the agreement', async () => {
  inserts.length = 0;
  const r = await submit(form({
    apartment_choice: 'other', apartment_address: '123 E 54th St', apartment_unit: '2', apartment_room: '1',
    apartment_city: 'New York', apartment_zip: '10022', apartment_start: '2099-02-01', apartment_end: '2099-08-01'
  }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [{ params }] = inserts;
  assert.equal(params[5], null);
  assert.equal(params[6], null);
  assert.equal(params[7], null);
  assert.equal(params[3].apartment.city, 'New York');
});

test('a room that left the list is refused before payment', async () => {
  inserts.length = 0;
  const r = await submit(form({ apartment_choice: '33333333-3333-4333-8333-00000000dead', apartment_start: '2099-02-01', apartment_end: '2099-08-01' }));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /no longer available/);
  assert.equal(inserts.length, 0);
});

test('a picked room is not accepted blind when the portal is down', async () => {
  clearRoomsCache();
  portalUp = false;
  inserts.length = 0;
  try {
    const r = await submit(form({ apartment_choice: ROOM_NOW, apartment_start: '2099-02-01', apartment_end: '2099-08-01' }));
    assert.equal(r.status, 503);
    assert.match(r.body.error, /couldn't check that room/);
    assert.equal(inserts.length, 0);
  } finally {
    portalUp = true;
    clearRoomsCache();
  }
});

test('the page still loads with the typed address when the room list answer is odd or throws', async () => {
  for (const mode of ['null-body', 'throws']) {
    clearRoomsCache();
    portalMode = mode;
    try {
      const res = await realFetch(`${baseUrl}/apply-now`, { headers: { cookie }, signal: AbortSignal.timeout(5000) });
      assert.equal(res.status, 200, mode);
      const html = await res.text();
      assert.doesNotMatch(html, /id="apartment-choice"/, mode);
      assert.match(html, /<div class="typed-address" id="typed-address">/, mode);
    } finally {
      portalMode = 'normal';
      clearRoomsCache();
    }
  }
});

test('a form loaded without the dropdown is accepted with the typed address, even once the portal is back', async () => {
  clearRoomsCache();
  inserts.length = 0;
  const callsBefore = portalCalls;
  // The page loaded while the portal was down, so no dropdown and no marker;
  // the portal is up again when the applicant submits.
  const r = await submit(form({
    apartment_address: '505 Summit Ave', apartment_unit: '4B', apartment_room: '3',
    apartment_city: 'Jersey City', apartment_zip: '07306', apartment_start: '2099-02-01', apartment_end: '2099-08-01'
  }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(portalCalls, callsBefore, 'no room list needed without a picked room');
  const [{ params }] = inserts;
  assert.equal(params[5], null);
  assert.equal(params[3].apartment.address, '505 Summit Ave');
});

test('a form that showed the dropdown still needs a room picked', async () => {
  inserts.length = 0;
  const r = await submit(form({ apartment_dropdown: '1', apartment_start: '2099-02-01', apartment_end: '2099-08-01' }));
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'Please choose your room in Apartment Details.');
  assert.equal(inserts.length, 0);
});

test('the first month is prorated for any move-in after the 1st, like the agreement', () => {
  assert.deepEqual(firstMonthRent(1825, '2027-01-01'), { amount: 1825, prorated: false, days: 31, daysInMonth: 31 });
  assert.deepEqual(firstMonthRent(1825, '2027-01-02'), { amount: 1766.13, prorated: true, days: 30, daysInMonth: 31 });
  assert.equal(firstMonthRent(1825, '2027-01-03').amount, 1707.26);
  assert.deepEqual(firstMonthRent(1825, '2027-01-04'), { amount: 1648.39, prorated: true, days: 28, daysInMonth: 31 });
  assert.equal(firstMonthRent(1825, '2026-12-15').amount, 1000.81);
  assert.equal(firstMonthRent(1825, '2027-02-15').amount, 912.5);
  assert.equal(firstMonthRent(1825, '2027-02-30'), null);
  assert.equal(firstMonthRent(null, '2027-01-04'), null);
  // The portal can move the cut-off day.
  assert.equal(firstMonthRent(1825, '2027-01-04', 5).prorated, false);
});

test('the room list carries the deposit and the first-month rule from the portal', async () => {
  clearRoomsCache();
  const list = await fetchApplicationRooms({ fresh: true });
  assert.equal(list.fullMonthUntilDay, 1);
  assert.equal(list.rooms[0].deposit, 1825);
  clearRoomsCache();
});

test('the form shows rent and deposit read-only, the first month, and a searchable picker', async () => {
  clearRoomsCache();
  const html = await formPage();
  assert.match(html, new RegExp(`<option value="${ROOM_NOW}"[^>]*data-total="1825"`));
  assert.match(html, /data-full-month-until="1"/);
  assert.match(html, /<input type="text" id="room-rent" readonly/);
  assert.match(html, /<input type="text" id="room-deposit" readonly/);
  assert.match(html, /id="room-first-month"/);
  assert.match(html, /Search by building, street, apt or room/);
  // Emergency contact: phone or email, not both required.
  assert.match(html, /name="emergency_contact_phone" id="ec-phone"(?![^>]*required)[^>]*>/);
  assert.match(html, /name="emergency_contact_email" id="ec-email"(?![^>]*required)[^>]*>/);
});

test('the emergency contact needs a phone number or an email, at least one', async () => {
  const picked = { apartment_choice: ROOM_LATER, apartment_start: '2099-02-01', apartment_end: '2099-08-01' };
  const without = (field) => {
    const fd = form(picked);
    fd.delete(field);
    return fd;
  };
  assert.equal((await submit(without('emergency_contact_email'))).status, 200);
  assert.equal((await submit(without('emergency_contact_phone'))).status, 200);

  const neither = form(picked);
  neither.delete('emergency_contact_phone');
  neither.delete('emergency_contact_email');
  const r = await submit(neither);
  assert.equal(r.status, 400);
  assert.match(r.body.error, /phone number or email/);

  const badPhone = form(picked);
  badPhone.set('emergency_contact_phone', '12');
  assert.equal((await submit(badPhone)).status, 400);
});
