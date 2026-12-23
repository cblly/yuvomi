/**
 * Test: what the meal dialog writes for the reminder (#1702). A POST replaces the
 * row, so saving an unchanged reminder would send a delivered one a second time.
 * Run: npm run test:meal-reminders
 */
import test from 'node:test';
import assert from 'node:assert/strict';

/** @type {unknown[][]} */
const calls = [];
/** @type {any} */ (globalThis).__apiStub = {
  post: async (/** @type {string} */ path, /** @type {unknown} */ body) => { calls.push(['post', path, body]); return { data: null }; },
  delete: async (/** @type {string} */ path) => { calls.push(['delete', path]); return { data: null }; },
};

const { saveMealReminder } = await import('../public/pages/meals/dialogs/meal-reminder.ts');
const { state } = await import('../public/pages/meals/state.ts');

const stored = { id: 1, remind_at: '2026-12-24T08:00:00', note: 'Thaw the beef' };
const form = (over = {}) => ({ enabled: true, remindAt: '2026-12-24T08:00:00', note: 'Thaw the beef', ...over });
/** @param {typeof stored | null} initialReminder @param {any} value */
const save = async (initialReminder, value) => {
  calls.length = 0;
  state.modal = /** @type {any} */ ({ mode: 'edit', initialReminder });
  const has = await saveMealReminder(7, value);
  return { has, calls: calls.map(([method]) => method) };
};

test('an unchanged reminder is not written again', async () => {
  assert.deepEqual(await save(stored, form()), { has: true, calls: [] });
});

test('a changed time or note is written, switching off deletes, nothing stays nothing', async () => {
  assert.deepEqual((await save(stored, form({ remindAt: '2026-12-25T08:00:00' }))).calls, ['post']);
  assert.deepEqual((await save(stored, form({ note: null }))).calls, ['post']);
  assert.deepEqual((await save(null, form())).calls, ['post']);
  assert.deepEqual((await save(stored, form({ enabled: false, remindAt: null }))).calls, ['delete']);
  assert.deepEqual((await save(null, form({ enabled: false, remindAt: null }))).calls, []);
});

// The server moves the reminder with the meal and keeps what was delivered; a
// POST of the same shifted moment would replace that row and send it again.
test('a reminder the server moved along with its meal is not written again', async () => {
  state.modal = /** @type {any} */ ({ mode: 'edit', initialReminder: stored });
  calls.length = 0;
  await saveMealReminder(7, /** @type {any} */ (form({ remindAt: '2026-12-21T08:00:00' })), -3);
  assert.equal(calls.length, 0);
  await saveMealReminder(7, /** @type {any} */ (form({ remindAt: '2026-12-22T08:00:00' })), -3);
  assert.deepEqual(calls.map(([method]) => method), ['post']);
});
