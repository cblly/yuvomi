/**
 * Modul: Budget-Tracker - Bank file import (#1000)
 * Zweck: Takes the rows the client read from a CSV file and writes them as
 *        plain entries in one transaction: a row that fails or that is already
 *        there is left out and reported, the others are written. Also the saved
 *        column mappings, keyed on the header row.
 */

import { createHash } from 'node:crypto';
// @ts-expect-error express 5 ships no type declarations (TS7016)
import express from 'express';
import { validateRequest } from '../../api/validate-request.ts';
import * as db from '../../db.js';
import { withTx } from '../../db/tx.ts';
import { str, date as validateDate, MAX_TITLE } from '../../api/formats.ts';
import { normalizeBudgetVisibility } from '../../authorize/index.ts';
import {
  budgetFilter, getBudgetMode, cents, validCategoryKeys, validateAccountRef, refusal, refuse,
} from './helpers.js';

const router = express.Router();
const MAX_KEY_LENGTH = 2000;
const MAX_MAPPING_LENGTH = 4000;

/**
 * GET /api/v1/budget/import/mappings
 * Response: { data: [{ header_key, mapping }] }
 */
router.get('/import/mappings', validateRequest(), (/** @type {any} */ _req, /** @type {any} */ res) => {
  const rows = db.get().prepare('SELECT header_key, mapping FROM budget_import_mappings ORDER BY updated_at DESC').all();
  res.json({ data: rows.map((/** @type {{ header_key: string, mapping: string }} */ row) => ({ header_key: row.header_key, mapping: JSON.parse(row.mapping) })) });
});

/**
 * One row of the file as it would be stored, or the reason it cannot be.
 * @param {any} row
 * @param {Set<string>} categories
 * @returns {{ reason: string } | { title: string, amount: number, date: string, category: string, subcategory: string, pending: number, fingerprint: string }}
 */
function readRow(row, categories) {
  const vDate = validateDate(row.date, 'Date', true);
  if (vDate.error) return { reason: 'date' };
  const amount = typeof row.amount === 'number' && Number.isFinite(row.amount) && Math.abs(row.amount) < 1e12
    ? cents(row.amount) : null;
  if (amount === null) return { reason: 'amount' };
  const vTitle = str(row.title, 'Title', { max: MAX_TITLE });
  if (vTitle.error) return { reason: 'title' };
  // No category is a value of its own here: nothing is assigned on a guess.
  const category = row.category ? String(row.category) : '';
  if (category && !categories.has(category)) return { reason: 'category' };
  const subcategory = category && row.subcategory ? String(row.subcategory) : '';
  if (subcategory && !db.get().prepare('SELECT 1 FROM budget_subcategories WHERE category_key = ? AND key = ?')
    .get(category, subcategory)) return { reason: 'category' };
  if (typeof row.key !== 'string' || !row.key || row.key.length > MAX_KEY_LENGTH) return { reason: 'columns' };
  return {
    title: /** @type {string} */ (vTitle.value), amount, date: /** @type {string} */ (vDate.value), category, subcategory,
    pending: row.pending === true ? 1 : 0,
    fingerprint: createHash('sha256').update(row.key).digest('hex'),
  };
}

/** @param {unknown} headerKey @param {unknown} mapping */
function saveMapping(headerKey, mapping) {
  if (typeof headerKey !== 'string' || !headerKey || headerKey.length > MAX_MAPPING_LENGTH) return;
  if (!mapping || typeof mapping !== 'object') return;
  const json = JSON.stringify(mapping);
  if (json.length > MAX_MAPPING_LENGTH) return;
  db.get().prepare(`
    INSERT INTO budget_import_mappings (header_key, mapping) VALUES (?, ?)
    ON CONFLICT(header_key) DO UPDATE SET mapping = excluded.mapping, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  `).run(headerKey, json);
}

/**
 * POST /api/v1/budget/import
 * Body: { account_id?, header_key?, mapping?, rows: [{ line, date, amount, title, category?, subcategory?, pending?, key }] }
 * Response: { data: { imported, skipped: [{ line, title }], failed: [{ line, reason, title }] } }
 */
router.post('/import', validateRequest(), (/** @type {any} */ req, /** @type {any} */ res) => {
  const accountRef = validateAccountRef(req.body.account_id, budgetFilter(req, 'e', { scoped: false }));
  if ('error' in accountRef) return refuse(res, [refusal('entry_account_invalid', accountRef.error)]);
  const accountId = accountRef.value;

  const me = req.authUserId || req.session.userId;
  const visibility = normalizeBudgetVisibility(undefined, getBudgetMode() === 'personal' ? 'private' : 'shared');
  // Only among entries the importer can see, so a count never tells of somebody
  // else's private one; and within the account the file belongs to, if it has one.
  const visible = budgetFilter(req, 'b', { scoped: false });
  const accountClause = accountId ? ' AND b.account_id = ?' : '';
  const accountParams = accountId ? [accountId] : [];

  const result = withTx(db.get(), () => {
    const count = db.get().prepare(`
      SELECT COUNT(*) AS n FROM budget_import_fingerprints f
      JOIN budget_entries b ON b.id = f.entry_id
      WHERE f.fingerprint = ?${accountClause}${visible.clause}
    `);
    const insert = db.get().prepare(`
      INSERT INTO budget_entries
        (title, amount, category, subcategory, date, is_pending, account_id, created_by, owner_id, visibility)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const mark = db.get().prepare('INSERT INTO budget_import_fingerprints (entry_id, fingerprint) VALUES (?, ?)');
    const categories = new Set(validCategoryKeys());
    const skipped = [];
    const failed = [];
    /* Two equal rows in one file are two payments (two coffees on a day). So a
     * row is a duplicate only as often as it is already stored: the count is
     * taken before the first insert of its fingerprint and used up row by row. */
    const stored = new Map();
    let imported = 0;
    for (const raw of req.body.rows) {
      const line = Number.isInteger(raw.line) ? raw.line : 0;
      const row = readRow(raw, categories);
      if ('reason' in row) {
        failed.push({ line, reason: row.reason, title: String(raw.title ?? '').slice(0, MAX_TITLE) });
        continue;
      }
      if (!stored.has(row.fingerprint)) {
        stored.set(row.fingerprint, count.get(row.fingerprint, ...accountParams, ...visible.params).n);
      }
      const left = stored.get(row.fingerprint);
      if (left > 0) {
        stored.set(row.fingerprint, left - 1);
        skipped.push({ line, title: row.title });
        continue;
      }
      const { lastInsertRowid } = insert.run(
        row.title, row.amount, row.category, row.subcategory, row.date, row.pending, accountId, me, me, visibility
      );
      mark.run(lastInsertRowid, row.fingerprint);
      imported += 1;
    }
    if (imported || skipped.length) saveMapping(req.body.header_key, req.body.mapping);
    return { imported, skipped, failed };
  });

  res.json({ data: result });
});

export default router;
