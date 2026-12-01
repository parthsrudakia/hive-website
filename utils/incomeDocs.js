'use strict';

// Proof of income on the paid application (/apply-now): two labelled uploads.
// Every file is stored in answers.income_docs as { path, name, kind }, and its
// position in that array is what /admin/paid-applications/:id/doc/:index uses.

const INCOME_DOC_TYPES = [
  { field: 'bank_statements', kind: 'bank_statement', label: 'Bank Statements', hint: '2 recent bank statements', one: 'bank statement' },
  { field: 'paystubs', kind: 'paystub', label: 'Paystubs', hint: '2 recent paystubs', one: 'paystub' }
];

// Room for a statement photographed page by page, while staying inside the
// host's 4.5 MB request limit together with the two ID photos.
const MAX_DOCS_PER_TYPE = 3;

// Applicants must upload both before they can pay.
const INCOME_DOCS_REQUIRED = true;

// Files uploaded before the split have no kind.
const LEGACY_LABEL = 'Bank Statements / Pay Stubs';

// Groups stored docs by kind, keeping each file's position in the array.
// Returns only non-empty groups: bank statements, paystubs, then older files.
function groupIncomeDocs(docs) {
  const list = Array.isArray(docs) ? docs : [];
  const groups = INCOME_DOC_TYPES.map((t) => ({ kind: t.kind, label: t.label, items: [] }));
  const legacy = { kind: null, label: LEGACY_LABEL, items: [] };
  list.forEach((doc, index) => {
    if (!doc || !doc.path) return;
    const group = groups.find((g) => g.kind === doc.kind) || legacy;
    group.items.push({ doc, index });
  });
  return [...groups, legacy].filter((g) => g.items.length);
}

module.exports = {
  INCOME_DOC_TYPES,
  MAX_DOCS_PER_TYPE,
  INCOME_DOCS_REQUIRED,
  LEGACY_LABEL,
  groupIncomeDocs
};
