/**
 * Module: the change feed of the vitals and activities lists (#1002)
 * Purpose: answer `?updated_since=` and `?cursor=`: the rows written and the
 *          ids removed since a position in `health_changes` (migration 301),
 *          as far as the caller may read them. Every access check happens at
 *          read time with the clause of the plain list; the cursor only names a
 *          position, so a forged one opens nothing.
 *
 *          "Full sweep needed" (410) means the feed cannot say what the caller
 *          missed: removals older than the retention were dropped, a backup was
 *          restored, or the caller's care grants changed (rows become readable
 *          or unreadable without being written).
 */

import { createHash, randomBytes } from 'node:crypto';
import * as db from '../../db.js';
import { withTx } from '../../db/tx.ts';
import { careAwareClause, caredForIds } from '../../authorize/index.ts';
import { FEED_DEFAULT_LIMIT, FEED_MAX_LIMIT, FEED_RETENTION_DAYS } from '../../services/health-fields.js';
import { viewerId } from './helpers.js';

const TABLES = { vital: 'health_vitals', activity: 'health_activities' };
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** An ISO 8601 instant in the form `changed_at` is stored in, or null. */
function storedInstant(value) {
  if (typeof value !== 'string' || !INSTANT.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

const encodeCursor = (cursor) => Buffer.from(JSON.stringify(cursor)).toString('base64url');

function decodeCursor(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  try {
    const c = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    const ok = c && typeof c.e === 'string' && typeof c.a === 'string' && typeof c.k === 'string'
      && Number.isSafeInteger(c.u) && Number.isSafeInteger(c.s) && c.s >= 0;
    return ok ? c : null;
  } catch {
    return null;
  }
}

/** Drop removals past the retention and remember how far that reaches. */
function prune(database) {
  const old = database.prepare(`
    SELECT MAX(seq) AS seq, MAX(changed_at) AS at FROM health_changes
    WHERE removed = 1 AND changed_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)
  `).get(`-${FEED_RETENTION_DAYS} days`);
  if (old.seq === null) return;
  withTx(database, () => {
    database.prepare(
      'UPDATE health_feed_state SET floor_seq = MAX(floor_seq, ?), floor_at = MAX(COALESCE(floor_at, \'\'), ?) WHERE id = 1'
    ).run(old.seq, old.at);
    database.prepare('DELETE FROM health_changes WHERE removed = 1 AND seq <= ? AND changed_at <= ?').run(old.seq, old.at);
  });
}

function feedState(database) {
  database.prepare('INSERT OR IGNORE INTO health_feed_state (id, epoch) VALUES (1, ?)')
    .run(randomBytes(8).toString('hex'));
  prune(database);
  return database.prepare('SELECT epoch, floor_seq, floor_at FROM health_feed_state WHERE id = 1').get();
}

/** The highest sequence number ever given out. */
const headSeq = (database) =>
  database.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'health_changes'").get()?.seq ?? 0;

const refuse = (res, status, reason, error, extra) =>
  res.status(status).json({ error, code: status, reason, ...extra });

/** Is this request one for the feed? Without these parameters the list answers as always. */
export const wantsFeed = (req) => req.query.cursor !== undefined || req.query.updated_since !== undefined;

/**
 * @param {any} req
 * @param {any} res
 * @param {'vital'|'activity'} kind
 */
export function answerFeed(req, res, kind) {
  const invalid = (error) => refuse(res, 400, 'health_sync_request_invalid', error);
  const { cursor, updated_since: since, limit: rawLimit } = req.query;
  if (cursor !== undefined && since !== undefined) return invalid('Send either cursor or updated_since.');
  // A row that left a type or date filter would never be reported as gone.
  if (['type', 'from', 'to'].some((name) => req.query[name] !== undefined)) {
    return invalid('type, from and to cannot be combined with cursor or updated_since.');
  }
  const limit = rawLimit === undefined ? FEED_DEFAULT_LIMIT : Number(/^\d+$/.test(rawLimit) ? rawLimit : NaN);
  if (!(limit >= 1 && limit <= FEED_MAX_LIMIT)) return invalid(`limit must be 1 to ${FEED_MAX_LIMIT}.`);

  const viewer = viewerId(req);
  const personId = req.query.user_id ? parseInt(req.query.user_id, 10) : 0;
  const database = db.get();
  const state = feedState(database);
  const head = headSeq(database);
  const access = createHash('sha256')
    .update(JSON.stringify([viewer, caredForIds(database, viewer).sort((a, b) => a - b)]))
    .digest('base64url').slice(0, 16);
  const here = (seq) => encodeCursor({ e: state.epoch, k: kind, u: personId, a: access, s: seq });
  const sweep = () => refuse(res, 410, 'health_sync_sweep_required',
    'The changes since this position are no longer complete. Load the whole list, then continue from next_cursor.',
    { next_cursor: here(head) });

  let position;
  if (cursor !== undefined) {
    const c = decodeCursor(cursor);
    if (!c) return invalid('Invalid cursor.');
    if (c.k !== kind || c.u !== personId) return invalid('This cursor belongs to another list or user_id.');
    console.error('DBG', c, state, access, head);
    if (c.e !== state.epoch || c.a !== access || c.s < state.floor_seq || c.s > head) return sweep();
    position = c.s;
  } else {
    const from = storedInstant(since);
    if (!from) return invalid('updated_since must be an ISO 8601 time with Z or an offset.');
    if (state.floor_at && from <= state.floor_at) return sweep();
    const first = database.prepare('SELECT MIN(seq) AS seq FROM health_changes WHERE kind = ? AND changed_at >= ?')
      .get(kind, from).seq;
    position = Math.max(first === null ? head : first - 1, state.floor_seq);
  }

  // A removal entry carries the owner and the visibility the row had, so the
  // same clause answers "could you read it then" (c) and "can you now" (v).
  const now = careAwareClause('v', viewer, personId || null);
  const then = careAwareClause('c', viewer, personId || null);
  const rows = database.prepare(`
    SELECT c.seq AS feed_seq, c.removed AS feed_removed, c.row_id AS feed_id, c.changed_at AS feed_at, v.*
    FROM health_changes c LEFT JOIN ${TABLES[kind]} v ON v.id = c.row_id
    WHERE c.kind = ? AND c.seq > ? AND (
      (c.removed = 0 AND v.id IS NOT NULL AND ${now.sql})
      OR (c.removed = 1 AND ${then.sql} AND (v.id IS NULL OR NOT (${now.sql})))
    )
    ORDER BY c.seq LIMIT ?
  `).all(kind, position, ...now.params, ...then.params, ...now.params, limit + 1);

  const hasMore = rows.length > limit;
  if (hasMore) rows.pop();
  const data = [];
  const deleted = [];
  for (const { feed_seq: _seq, feed_removed: removed, feed_id: id, feed_at: at, ...row } of rows) {
    if (removed) deleted.push({ id, deleted_at: at });
    else data.push(row);
  }
  // The last page moves to the head: a quiet caller's position never ages out.
  res.json({ data, deleted, next_cursor: here(hasMore ? rows.at(-1).feed_seq : head), has_more: hasMore });
}
