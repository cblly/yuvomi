export default {
  version: 297,
  description: 'Budget: bank file import keeps a fingerprint per entry and its saved column mappings (#1000)',
  // The fingerprint sits beside the entry, not on it: budget_entries is read
  // with `SELECT b.*` into responses, and a hash of date, amount and title would
  // hand out the title of an entry whose details are hidden (#659) to anyone
  // willing to guess it.
  up: `
    CREATE TABLE budget_import_fingerprints (
      entry_id    INTEGER PRIMARY KEY REFERENCES budget_entries(id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL
    );
    CREATE INDEX idx_budget_import_fingerprint ON budget_import_fingerprints(fingerprint);

    CREATE TABLE budget_import_mappings (
      id         INTEGER PRIMARY KEY,
      header_key TEXT NOT NULL UNIQUE,
      mapping    TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
  `,
};
