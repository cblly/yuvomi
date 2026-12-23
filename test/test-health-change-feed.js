/**
 * Module: Health change feed test (#1002)
 * Purpose: a bridge asks `?updated_since=` / `?cursor=` on the vitals and
 *          activities lists and learns every row that was written or removed
 *          since, and only what it may read. Runs on a real database file, so a
 *          restore is a real restore.
 * Run: node --test test/test-health-change-feed.js
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { createHealthApp } from './health-app.js';

const dir = mkdtempSync(path.join(tmpdir(), 'yuvomi-feed-'));
process.env.DB_PATH = path.join(dir, 'feed.db');
delete process.env.DB_ENCRYPTION_KEY;

const dbModule = await import('../server/db.js');
dbModule.init();
const db = () => dbModule.get();

const addUser = (name) => Number(db().prepare(`INSERT INTO users (username, display_name, password_hash, role)
  VALUES (?, ?, '$2b$12$x', 'member')`).run(name, name).lastInsertRowid);
const alice = addUser('alice');
const bob = addUser('bob');
const carol = addUser('carol');

let viewer = alice;
const app = await createHealthApp({
  auth: (req, _res, next) => {
    req.authUserId = viewer;
    req.authRole = 'member';
    req.session = { userId: viewer, role: 'member' };
    next();
  },
});
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/api/v1/health`;
after(() => {
  server.close();
  dbModule.closeForShutdown();
  rmSync(dir, { recursive: true, force: true });
});

async function call(as, method, url, body) {
  viewer = as;
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const LONG_AGO = '2000-01-01T00:00:00Z';

async function weight(as, extra = {}) {
  const res = await call(as, 'POST', '/vitals', { type: 'weight', value_num: 70, unit: 'kg', measured_at: '2026-01-01T08:00', ...extra });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
}

/** Follow the feed to its end. */
async function drain(as, list, start, extra = '') {
  const data = [];
  const deleted = [];
  let query = start.cursor ? `cursor=${start.cursor}` : `updated_since=${start.since ?? LONG_AGO}`;
  for (let page = 0; page < 1000; page += 1) {
    const res = await call(as, 'GET', `/${list}?${query}${extra}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    data.push(...res.body.data);
    deleted.push(...res.body.deleted);
    query = `cursor=${res.body.next_cursor}`;
    if (!res.body.has_more) return { data, deleted, cursor: res.body.next_cursor };
  }
  throw new Error('the feed did not end');
}
const ids = (rows) => rows.map((row) => row.id).sort((a, b) => a - b);
const head = async (as, list = 'vitals', extra = '') => (await drain(as, list, {}, extra)).cursor;

function wipe() {
  db().exec('DELETE FROM health_vitals; DELETE FROM health_activities; DELETE FROM health_care_grants;');
}

test('the lists without the new parameters answer as before', async () => {
  wipe();
  const older = await weight(alice, { measured_at: '2026-01-01T08:00' });
  const newer = await weight(alice, { measured_at: '2026-02-01T08:00' });
  const res = await call(alice, 'GET', '/vitals');
  assert.deepEqual(res.body, { data: [newer, older] });
  // limit belongs to the feed; without it, it is ignored as any unknown parameter.
  for (const query of ['limit=abc', 'limit=1&limit=2', 'limit=1']) {
    const ignored = await call(alice, 'GET', `/vitals?${query}`);
    assert.deepEqual(ignored.body, { data: [newer, older] }, query);
  }
});

test('the feed carries the rows as the list does, then nothing until something changes', async () => {
  wipe();
  const row = await weight(alice);
  const first = await drain(alice, 'vitals', {});
  assert.deepEqual(first.data, [row]);
  const second = await drain(alice, 'vitals', { cursor: first.cursor });
  assert.deepEqual([second.data, second.deleted], [[], []]);
});

test('rows sharing one timestamp page through without a loss or a repeat', async () => {
  wipe();
  const made = [];
  for (let i = 0; i < 23; i += 1) made.push(await weight(alice));
  db().exec("UPDATE health_vitals SET note = 'x'");
  db().exec("UPDATE health_changes SET changed_at = '2026-03-01T00:00:00Z'");
  const got = await drain(alice, 'vitals', { since: '2026-03-01T00:00:00Z' }, '&limit=5');
  assert.deepEqual(got.data.map((r) => r.id).sort((a, b) => a - b), ids(made));
});

test('an edit during paging is delivered, even within the same second', async () => {
  wipe();
  const made = [];
  for (let i = 0; i < 4; i += 1) made.push(await weight(alice));
  const page = (await call(alice, 'GET', `/vitals?updated_since=${LONG_AGO}&limit=2`)).body;
  assert.equal(page.has_more, true);
  const seen = page.data[0].id;
  await call(alice, 'PATCH', `/vitals/${seen}`, { value_num: 71 });
  const rest = await drain(alice, 'vitals', { cursor: page.next_cursor }, '&limit=2');
  assert.equal(rest.data.find((r) => r.id === seen)?.value_num, 71);
  assert.deepEqual([...new Set([...page.data, ...rest.data].map((r) => r.id))].sort((a, b) => a - b), ids(made));
});

test('an edit to an old measurement shows up', async () => {
  wipe();
  const old = await weight(alice, { measured_at: '2020-01-01T08:00' });
  const cursor = await head(alice);
  await call(alice, 'PATCH', `/vitals/${old.id}`, { note: 'corrected' });
  const got = await drain(alice, 'vitals', { cursor });
  assert.deepEqual(got.data.map((r) => [r.id, r.note]), [[old.id, 'corrected']]);
});

test('updated_since reads an offset and filters by record time', async () => {
  wipe();
  const a = await weight(alice);
  db().exec("UPDATE health_changes SET changed_at = '2026-03-01T10:00:00Z' WHERE removed = 0");
  const b = await weight(alice);
  db().prepare("UPDATE health_changes SET changed_at = '2026-03-01T12:00:00Z' WHERE kind = 'vital' AND row_id = ?").run(b.id);
  const got = await drain(alice, 'vitals', { since: encodeURIComponent('2026-03-01T13:00:00+02:00') });
  assert.deepEqual(ids(got.data), [b.id]);
  assert.ok(a.id !== b.id);
});

test('a deletion is a tombstone with an id and a time, no health values', async () => {
  for (const [list, make] of [
    ['vitals', () => weight(alice, { note: 'secret' })],
    ['activities', async () => (await call(alice, 'POST', '/activities', { type: 'run', performed_at: '2026-01-01T08:00', note: 'secret' })).body.data],
  ]) {
    wipe();
    const row = await make();
    const cursor = await head(alice, list);
    assert.equal((await call(alice, 'DELETE', `/${list}/${row.id}`)).status, 204);
    const got = await drain(alice, list, { cursor });
    assert.deepEqual(got.data, [], list);
    assert.deepEqual(got.deleted.map((d) => Object.keys(d)), [['id', 'deleted_at']], list);
    assert.equal(got.deleted[0].id, row.id, list);
  }
});

test('a private row and its deletion stay with the owner and a caregiver', async () => {
  wipe();
  db().prepare('INSERT INTO health_care_grants (subject_id, caregiver_id) VALUES (?, ?)').run(alice, carol);
  const bobStart = await head(bob);
  const carolStart = await head(carol);
  const row = await weight(alice);
  const bobSaw = await drain(bob, 'vitals', { cursor: bobStart });
  const carolSaw = await drain(carol, 'vitals', { cursor: carolStart });
  assert.deepEqual(ids(bobSaw.data), []);
  assert.deepEqual(ids(carolSaw.data), [row.id]);
  await call(alice, 'DELETE', `/vitals/${row.id}`);
  assert.deepEqual(ids((await drain(bob, 'vitals', { cursor: bobSaw.cursor })).deleted), []);
  assert.deepEqual(ids((await drain(carol, 'vitals', { cursor: carolSaw.cursor })).deleted), [row.id]);
  assert.deepEqual(ids((await drain(bob, 'vitals', {})).deleted).includes(row.id), false);
});

test('a row taken out of sharing is reported gone to those who lose it, and only to them', async () => {
  wipe();
  const row = await weight(alice, { visibility: 'family' });
  const bobStart = await head(bob);
  const aliceStart = await head(alice);
  await call(alice, 'PATCH', `/vitals/${row.id}`, { visibility: 'private' });
  await call(alice, 'PATCH', `/vitals/${row.id}`, { note: 'while private' });
  const bobGot = await drain(bob, 'vitals', { cursor: bobStart });
  assert.deepEqual([ids(bobGot.data), ids(bobGot.deleted)], [[], [row.id]]);
  const aliceGot = await drain(alice, 'vitals', { cursor: aliceStart });
  assert.deepEqual([ids(aliceGot.data), ids(aliceGot.deleted)], [[row.id], []]);

  await call(alice, 'PATCH', `/vitals/${row.id}`, { visibility: 'family' });
  const again = await drain(bob, 'vitals', { cursor: bobStart });
  assert.deepEqual([ids(again.data), ids(again.deleted)], [[row.id], []]);
});

test('unshared and then deleted: the others still learn it is gone', async () => {
  wipe();
  const row = await weight(alice, { visibility: 'family' });
  const bobStart = await head(bob);
  await call(alice, 'PATCH', `/vitals/${row.id}`, { visibility: 'private' });
  await call(alice, 'DELETE', `/vitals/${row.id}`);
  assert.deepEqual(ids((await drain(bob, 'vitals', { cursor: bobStart })).deleted), [row.id]);
});

test('the bulk visibility change reports its rows', async () => {
  wipe();
  const row = await weight(alice, { visibility: 'family' });
  const bobStart = await head(bob);
  const res = await call(alice, 'PATCH', '/visibility-defaults/apply', { scope: 'vital:weight', visibility: 'private' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(ids((await drain(bob, 'vitals', { cursor: bobStart })).deleted), [row.id]);
});

test('removing an account leaves tombstones for what others could read', async () => {
  wipe();
  const dave = addUser('dave');
  const shared = await weight(dave, { visibility: 'family' });
  await weight(dave);
  const activity = (await call(dave, 'POST', '/activities', { type: 'run', performed_at: '2026-01-01T08:00', visibility: 'family' })).body.data;
  const vitals = await head(bob);
  const activities = await head(bob, 'activities');
  const { removeUser } = await import('../server/services/user-removal.js');
  removeUser(db(), dave);
  assert.equal(db().prepare('SELECT COUNT(*) AS n FROM users WHERE id = ?').get(dave).n, 0);
  assert.deepEqual(ids((await drain(bob, 'vitals', { cursor: vitals })).deleted), [shared.id]);
  assert.deepEqual(ids((await drain(bob, 'activities', { cursor: activities })).deleted), [activity.id]);
});

test('a changed care grant asks for a full sweep and hands out the cursor to go on from', async () => {
  for (const change of [
    () => db().prepare('INSERT INTO health_care_grants (subject_id, caregiver_id) VALUES (?, ?)').run(alice, carol),
    () => db().exec('DELETE FROM health_care_grants'),
  ]) {
    const cursor = await head(carol);
    change();
    const res = await call(carol, 'GET', `/vitals?cursor=${cursor}`);
    assert.equal(res.status, 410);
    assert.equal(res.body.reason, 'health_sync_sweep_required');
    const on = await call(carol, 'GET', `/vitals?cursor=${res.body.next_cursor}`);
    assert.equal(on.status, 200);
  }
});

test('a cursor of another member asks for a full sweep', async () => {
  const cursor = await head(alice);
  assert.equal((await call(bob, 'GET', `/vitals?cursor=${cursor}`)).status, 410);
});

test('?user_id= narrows rows and deletions, and the cursor belongs to that filter', async () => {
  wipe();
  const mine = await weight(bob, { visibility: 'family' });
  const theirs = await weight(alice, { visibility: 'family' });
  const got = await drain(bob, 'vitals', {}, `&user_id=${alice}`);
  assert.deepEqual(ids(got.data), [theirs.id]);
  await call(bob, 'DELETE', `/vitals/${mine.id}`);
  await call(alice, 'DELETE', `/vitals/${theirs.id}`);
  const next = await drain(bob, 'vitals', { cursor: got.cursor }, `&user_id=${alice}`);
  assert.deepEqual(ids(next.deleted), [theirs.id]);
  assert.equal((await call(bob, 'GET', `/vitals?cursor=${got.cursor}`)).status, 400);
  assert.equal((await call(bob, 'GET', `/activities?cursor=${got.cursor}&user_id=${alice}`)).status, 400);
});

test('a malformed request for the feed is 400', async () => {
  const cursor = await head(alice);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const bad = [
    'cursor=', 'cursor=nonsense', 'cursor=%00', `cursor=${encode(null)}`, `cursor=${encode([1])}`,
    `cursor=${encode({ s: 1 })}`, `cursor=${cursor}&cursor=${cursor}`, `cursor=${cursor}x!`,
    'updated_since=', 'updated_since=yesterday', 'updated_since=2026-01-01', 'updated_since=2026-01-01T00:00:00',
    'updated_since=2026-13-40T00:00:00Z', `updated_since=${LONG_AGO}&cursor=${cursor}`,
    `cursor=${cursor}&limit=0`, `cursor=${cursor}&limit=1001`, `cursor=${cursor}&limit=abc`, `cursor=${cursor}&limit=1.5`,
    `cursor=${cursor}&type=weight`, `cursor=${cursor}&from=2026-01-01`, `updated_since=${LONG_AGO}&to=2026-01-01`,
  ];
  for (const query of bad) {
    const res = await call(alice, 'GET', `/vitals?${query}`);
    assert.equal(res.status, 400, `${query}: ${JSON.stringify(res.body)}`);
  }
});

test('deletions are kept 90 days; after that an older position asks for a full sweep', async () => {
  wipe();
  const row = await weight(alice);
  const stale = await head(alice);
  await call(alice, 'DELETE', `/vitals/${row.id}`);
  const fresh = (await drain(alice, 'vitals', { cursor: stale })).cursor;
  const days = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 19) + 'Z';

  db().prepare('UPDATE health_changes SET changed_at = ? WHERE removed = 1').run(days(89));
  assert.deepEqual(ids((await drain(alice, 'vitals', { cursor: stale })).deleted), [row.id]);

  db().prepare('UPDATE health_changes SET changed_at = ? WHERE removed = 1').run(days(91));
  const gone = await call(alice, 'GET', `/vitals?cursor=${stale}`);
  assert.equal(gone.status, 410);
  assert.equal(gone.body.reason, 'health_sync_sweep_required');
  assert.equal(db().prepare('SELECT COUNT(*) AS n FROM health_changes WHERE removed = 1').get().n, 0);
  assert.equal((await call(alice, 'GET', `/vitals?updated_since=${days(100)}`)).status, 410);
  assert.equal((await call(alice, 'GET', `/vitals?updated_since=${days(1)}`)).status, 200);
  assert.equal((await call(alice, 'GET', `/vitals?cursor=${fresh}`)).status, 200);
  assert.equal((await call(alice, 'GET', `/vitals?cursor=${gone.body.next_cursor}`)).status, 200);
});

test('a restored backup asks every bridge for a full sweep', async () => {
  wipe();
  await weight(alice);
  const backup = path.join(dir, 'backup.db');
  await dbModule.backupToFile(backup);
  await weight(alice);
  const cursor = await head(alice);
  await dbModule.restoreFromFile(backup);
  // Writes after the restore move the sequence past the old position again.
  for (let i = 0; i < 3; i += 1) await weight(alice);
  const res = await call(alice, 'GET', `/vitals?cursor=${cursor}`);
  assert.equal(res.status, 410);
  assert.equal((await call(alice, 'GET', `/vitals?updated_since=${LONG_AGO}`)).status, 410);
  assert.equal((await call(alice, 'GET', `/vitals?cursor=${res.body.next_cursor}`)).status, 200);
});

test('rows from before the upgrade are in the feed, oldest change first', async () => {
  const { default: Database } = await import('better-sqlite3-multiple-ciphers');
  const old = new Database(':memory:');
  const run = (m) => { if (typeof m.up === 'function') m.up(old); else old.exec(m.up); m.afterUp?.(old); };
  const feed = dbModule.MIGRATIONS.find((m) => m.description.includes('#1002'));
  for (const m of dbModule.MIGRATIONS) if (m.version < feed.version) run(m);
  old.prepare("INSERT INTO users (id, username, display_name, password_hash, role) VALUES (1, 'a', 'a', 'x', 'member')").run();
  const insert = old.prepare(`INSERT INTO health_vitals (id, user_id, type, value_num, measured_at, updated_at)
    VALUES (?, 1, 'weight', 70, '2026-01-01T08:00', ?)`);
  insert.run(1, '2026-03-02T00:00:00Z');
  insert.run(2, '2026-03-01T00:00:00Z');
  run(feed);
  assert.deepEqual(
    old.prepare('SELECT row_id, changed_at FROM health_changes ORDER BY seq').all(),
    [{ row_id: 2, changed_at: '2026-03-01T00:00:00Z' }, { row_id: 1, changed_at: '2026-03-02T00:00:00Z' }],
  );
  old.close();
});
