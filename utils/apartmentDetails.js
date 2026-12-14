'use strict';

// Apartment Details on the paid application (/apply-now): which home and room
// the applicant is applying for, and the dates. Stored as answers.apartment.
//
// Two ways in:
// - A New Jersey room picked from the dropdown (apartment_choice = the
//   portal room id). The address and rent come from the portal, never from
//   the form, and the portal sends the agreement once the fee is paid.
// - "New York or not listed" (apartment_choice = 'other'), or no dropdown at
//   all when the portal couldn't be reached as the page loaded: the applicant
//   types the address and the team sends the agreement as before. The form
//   posts apartment_dropdown=1 only when it showed the dropdown.

const OTHER_CHOICE = 'other';

// Zip and dates get their own clearer checks below, so only their max applies here.
const APARTMENT_FIELDS = [
  { field: 'apartment_address', key: 'address', label: 'Address', min: 3, max: 200 },
  { field: 'apartment_unit', key: 'unit', label: 'Apt #', min: 1, max: 20 },
  { field: 'apartment_room', key: 'room', label: 'Room #', min: 1, max: 20 },
  { field: 'apartment_city', key: 'city', label: 'City', min: 2, max: 60 },
  { field: 'apartment_zip', key: 'zip', label: 'Zip Code', min: 1, max: 10 }
];

const ZIP_RE = /^\d{5}(-\d{4})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(value) {
  if (!DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

// Today's date in New York as YYYY-MM-DD.
function todayInNewYork(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
}

// "Dec 20, 2026"
function longDate(iso) {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', {
    timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric'
  });
}

// The day a room can be moved into: today, or its later available-from date.
function earliestStart(room, today) {
  return room && room.available_from && room.available_from > today ? room.available_from : today;
}

function readDates(src) {
  const start_date = String(src.apartment_start || '').trim().slice(0, 10);
  const end_date = String(src.apartment_end || '').trim().slice(0, 10);
  if (!start_date || !end_date) return { error: 'Please fill in all the apartment details.' };
  if (!isRealDate(start_date) || !isRealDate(end_date)) {
    return { error: 'Please enter a valid move-in date and expected move-out date.' };
  }
  if (end_date <= start_date) return { error: 'The expected move-out date must be after the move-in date.' };
  return { start_date, end_date };
}

function readTypedAddress(src) {
  const apartment = {};
  for (const f of APARTMENT_FIELDS) {
    const value = String(src[f.field] || '').trim();
    if (!value) return { error: 'Please fill in all the apartment details.' };
    if (value.length < f.min || value.length > f.max) return { error: `Please check the ${f.label} in Apartment Details.` };
    apartment[f.key] = value;
  }
  if (!ZIP_RE.test(apartment.zip)) return { error: 'Please enter a valid 5-digit Zip Code.' };
  return { apartment };
}

// Reads and checks the fields from a form body. `rooms` is the NJ room list
// from the portal (utils/portalApplications.js); a picked room must be in it.
// Returns { apartment } or { error } with a message for the applicant.
function readApartment(body, { rooms = [], today = todayInNewYork() } = {}) {
  const src = body || {};
  const choice = String(src.apartment_choice || '').trim().toLowerCase();

  if (choice && choice !== OTHER_CHOICE) {
    const room = rooms.find((r) => r.room_id === choice);
    if (!room) {
      return { error: 'That room is no longer available. Please choose another room, or "New York or not listed".' };
    }
    const dates = readDates(src);
    if (dates.error) return dates;
    const earliest = earliestStart(room, today);
    if (dates.start_date < earliest) {
      return {
        error: earliest === today
          ? 'The move-in date must be today or later.'
          : `This room is available from ${longDate(earliest)}, so please pick a move-in date on or after that.`
      };
    }
    return {
      apartment: {
        portal_room_id: room.room_id,
        address: room.street,
        unit: room.unit,
        room: room.room,
        full_address: room.address,
        neighborhood: room.neighborhood,
        rent_total: room.rent_total,
        // The deposit the form showed (the portal's, or one month's rent).
        deposit: room.deposit || room.rent_total,
        start_date: dates.start_date,
        end_date: dates.end_date
      }
    };
  }

  // No pick: only an error when the page showed the dropdown (the form posts
  // apartment_dropdown=1 with it). Without the dropdown (portal unreachable
  // when the page loaded) the typed address is what the applicant filled in,
  // even if the portal is back by the time they submit.
  if (!choice && String(src.apartment_dropdown || '') === '1') {
    return { error: 'Please choose your room in Apartment Details.' };
  }
  const typed = readTypedAddress(src);
  if (typed.error) return typed;
  const dates = readDates(src);
  if (dates.error) return dates;
  return { apartment: { ...typed.apartment, start_date: dates.start_date, end_date: dates.end_date } };
}

// One-line address for emails and admin:
// "Room 3, 505 Summit Ave, Apt 4B, Jersey City, NJ" for a picked room,
// "Journal Sq Ave, Apt 12B, Room 3, Jersey City 07306" for a typed one.
function apartmentSummary(apartment) {
  if (!apartment || typeof apartment !== 'object') return '';
  if (apartment.portal_room_id && apartment.full_address) {
    return [apartment.room ? `Room ${apartment.room}` : null, apartment.full_address].filter(Boolean).join(', ');
  }
  return [
    apartment.address,
    apartment.unit ? `Apt ${apartment.unit}` : null,
    apartment.room ? `Room ${apartment.room}` : null,
    [apartment.city, apartment.zip].filter(Boolean).join(' ')
  ].filter(Boolean).join(', ');
}

// "$1,825"
function usd(n) {
  const v = Number(n);
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

// "Room 2" and "2" both read as "2" (Inventory shows the room the same way).
function roomType(room) {
  return String(room || '').replace(/^room\s+/i, '').trim();
}

// The building part of a room's address, without the apartment:
// "Singh Tower, 2 Journal Sq Plaza, Jersey City, NJ 07306".
function unitAddress(r) {
  const parts = String(r.address || r.street || '')
    .split(',')
    .map((p) => p.replace(/\s+(?:apt|apartment|unit)\.?\s*#?\s*[a-z0-9-]+$/i, '').trim())
    .filter((p) => p && !/^(?:apt|apartment|unit|suite|ste)\.?\s*#?\s*[a-z0-9-]+$/i.test(p) && !/^#\s*[a-z0-9-]+$/i.test(p));
  const building = r.building ? String(r.building).trim() : '';
  if (building && !parts.some((p) => p.toLowerCase() === building.toLowerCase())) parts.unshift(building);
  return parts.join(', ');
}

// Dropdown entries for the form, grouped by building. Each option carries
// what the page shows once it's picked: the unit, apartment and room, the
// rent and the deposit. The list itself shows only the apartment and room.
function roomOptions(rooms, today = todayInNewYork()) {
  const groups = [];
  const byKey = new Map();
  for (const r of rooms) {
    // Some units carry the city in the street ("628 Summit Ave, Jersey City,
    // NJ 07306") and some don't: group on the street part only.
    const street = r.street.split(',')[0].trim();
    const label = r.building ? `${r.building}, ${street}` : street;
    let group = byKey.get(label);
    if (!group) {
      group = { label, options: [] };
      byKey.set(label, group);
      groups.push(group);
    }
    const type = roomType(r.room);
    group.options.push({
      value: r.room_id,
      label: `Apt ${r.unit}, Room ${type}`,
      unit: unitAddress(r),
      apt: r.unit,
      roomType: type,
      rent: usd(r.rent_total),
      rentBreakdown: r.rent_base != null && r.rent_services
        ? `${usd(r.rent_base)} rent + ${usd(r.rent_services)} services`
        : null,
      deposit: usd(r.deposit || r.rent_total),
      total: r.rent_total,
      // A room that frees up later can't be moved into before then: the
      // move-in date picker starts here and the server checks it too.
      minStart: earliestStart(r, today)
    });
  }
  return groups;
}

// The first month's rent for a move-in on startDate: the full total up to
// fullMonthUntilDay, then total / days in the month x days from the move-in
// through month end, to the cent. Same rule the portal prints on the
// agreement; the page shows it next to the rent.
function firstMonthRent(total, startDate, fullMonthUntilDay = 1) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(startDate || ''));
  const rent = Number(total);
  if (!m || !(rent > 0)) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return null;
  if (day <= fullMonthUntilDay) return { amount: rent, prorated: false, days: daysInMonth, daysInMonth };
  const days = daysInMonth - day + 1;
  return { amount: Math.round((rent * days / daysInMonth) * 100) / 100, prorated: true, days, daysInMonth };
}

module.exports = {
  APARTMENT_FIELDS,
  OTHER_CHOICE,
  readApartment,
  apartmentSummary,
  roomOptions,
  firstMonthRent,
  todayInNewYork,
  usd
};
