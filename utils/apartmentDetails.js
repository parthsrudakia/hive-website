'use strict';

// Apartment Details on the paid application (/apply-now): which home and room
// the applicant is applying for, and the dates. Stored as answers.apartment.

// Zip and dates get their own clearer checks below, so only their max applies here.
const APARTMENT_FIELDS = [
  { field: 'apartment_address', key: 'address', label: 'Address', min: 3, max: 200 },
  { field: 'apartment_unit', key: 'unit', label: 'Apt #', min: 1, max: 20 },
  { field: 'apartment_room', key: 'room', label: 'Room #', min: 1, max: 20 },
  { field: 'apartment_city', key: 'city', label: 'City', min: 2, max: 60 },
  { field: 'apartment_zip', key: 'zip', label: 'Zip Code', min: 1, max: 10 },
  { field: 'apartment_start', key: 'start_date', label: 'Start Date', min: 1, max: 10 },
  { field: 'apartment_end', key: 'end_date', label: 'End Date', min: 1, max: 10 }
];

const ZIP_RE = /^\d{5}(-\d{4})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(value) {
  if (!DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

// Reads and checks the fields from a form body.
// Returns { apartment } or { error } with a message for the applicant.
function readApartment(body) {
  const src = body || {};
  const apartment = {};
  for (const f of APARTMENT_FIELDS) {
    const value = String(src[f.field] || '').trim();
    if (!value) return { error: 'Please fill in all the apartment details.' };
    if (value.length < f.min || value.length > f.max) return { error: `Please check the ${f.label} in Apartment Details.` };
    apartment[f.key] = value;
  }
  if (!ZIP_RE.test(apartment.zip)) return { error: 'Please enter a valid 5-digit Zip Code.' };
  if (!isRealDate(apartment.start_date) || !isRealDate(apartment.end_date)) {
    return { error: 'Please enter valid start and end dates.' };
  }
  if (apartment.end_date <= apartment.start_date) return { error: 'The end date must be after the start date.' };
  return { apartment };
}

// "Journal Sq Ave, Apt 12B, Room 3, Jersey City 07306" style one-liner.
function apartmentSummary(apartment) {
  if (!apartment || typeof apartment !== 'object') return '';
  return [
    apartment.address,
    apartment.unit ? `Apt ${apartment.unit}` : null,
    apartment.room ? `Room ${apartment.room}` : null,
    [apartment.city, apartment.zip].filter(Boolean).join(' ')
  ].filter(Boolean).join(', ');
}

module.exports = { APARTMENT_FIELDS, readApartment, apartmentSummary };
