'use strict';

// Proof of income on the paid application (/apply-now): four upload slots,
// two bank statements and two paystubs. Every file is stored in
// answers.income_docs as { path, name, kind, slot }, and its position in that
// array is what /admin/paid-applications/:id/doc/:index uses.

const INCOME_DOC_TYPES = [
  {
    kind: 'bank_statement', label: 'Bank Statements', hint: '2 recent bank statements',
    slots: [
      { field: 'bank_statement_1', label: 'Bank Statement 1' },
      { field: 'bank_statement_2', label: 'Bank Statement 2' }
    ]
  },
  {
    kind: 'paystub', label: 'Paystubs', hint: '2 recent paystubs',
    slots: [
      { field: 'paystub_1', label: 'Paystub 1' },
      { field: 'paystub_2', label: 'Paystub 2' }
    ]
  }
];

// Flat list of the four slots, in form order, each with its kind.
const INCOME_SLOTS = INCOME_DOC_TYPES.flatMap((t) => t.slots.map((s) => ({ ...s, kind: t.kind })));

// Optional (Vinny, 2 Dec): students often have no paystubs, so applicants can
// pay without any of the four. Every other section of the form is required.
const INCOME_DOCS_REQUIRED = false;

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
  INCOME_SLOTS,
  INCOME_DOCS_REQUIRED,
  LEGACY_LABEL,
  groupIncomeDocs
};
