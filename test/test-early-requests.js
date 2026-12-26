/**
 * The first requests of a page, asked at the tap (public/utils/early-requests.ts) and handed over
 * by api.ts: one request per GET, for the render it was made for, never after a write, and every
 * failure reaches the page as if it had asked itself.
 *
 * Run: node --loader ./test/test-browser-loader.mjs --test test/test-early-requests.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';

/** @typedef {(url: string, init: RequestInit) => Response | Promise<Response>} Answer */
/** @type {Array<{ url: string, init: any }>} */
const sent = [];
/** @type {Answer} */
let answer = () => json(200, { data: 'fresh' });
const json = (/** @type {number} */ status, /** @type {unknown} */ body, /** @type {Record<string, string>} */ headers = {}) => new Response(JSON.stringify(body), { status, headers });
globalThis.fetch = /** @type {typeof fetch} */ (async (url, init = {}) => {
  sent.push({ url: String(url), init });
  return answer(String(url), init);
});
/** @type {string[]} */
const events = [];
Object.assign(globalThis, {
  window: { dispatchEvent: (/** @type {Event} */ e) => events.push(e.type), yuvomi: {} },
  document: { cookie: '' },
});

const { api } = await import('../public/api.ts');
const { askEarly, dropEarly, offerEarly } = await import('../public/utils/early-requests.ts');
/** As the router calls render() (shell/router/render-page.ts). @template T @param {() => T} render @returns {T} */
function handToRender(render) {
  offerEarly();
  try {
    return render();
  } finally {
    dropEarly();
  }
}

const URL_TASKS = '/tasks?status=open';
/** @param {Answer} [next] */
function reset(next = () => json(200, { data: 'fresh' })) {
  dropEarly();
  sent.length = 0;
  events.length = 0;
  answer = next;
}

test('the render gets the answer asked at the tap: one request, same address and headers', async () => {
  reset();
  askEarly([URL_TASKS]);
  const data = await handToRender(() => api.get('/tasks?status=open'));
  assert.deepEqual(data, { data: 'fresh' });
  assert.equal(sent.length, 1);
  reset();
  await api.get('/tasks?status=open');
  const own = sent[0];
  reset();
  askEarly([URL_TASKS]);
  const { signal, ...early } = sent[0].init;
  assert.ok(signal);
  const { method, ...plain } = own.init;
  assert.equal(method, 'GET');
  assert.equal(sent[0].url, own.url);
  assert.deepEqual(early, plain);
});

test('used once: asking again fetches anew', async () => {
  reset();
  askEarly([URL_TASKS]);
  await handToRender(() => Promise.all([api.get('/tasks?status=open'), api.get('/tasks?status=open')]));
  assert.equal(sent.length, 2);
  await api.get('/tasks?status=open');
  assert.equal(sent.length, 3);
});

test('a GET outside render() never gets it, and after render() it is gone', async () => {
  reset();
  askEarly([URL_TASKS]);
  await api.get('/tasks?status=open');
  assert.equal(sent.length, 2, 'the old page asks itself');
  handToRender(() => {});
  await handToRender(() => api.get('/tasks?status=open'));
  assert.equal(sent.length, 3, 'left over from the render before');
});

test('a write drops it; while a write is in flight nothing is asked', async () => {
  reset();
  askEarly([URL_TASKS]);
  await api.post('/tasks', {});
  assert.ok(sent[0].init.signal.aborted);
  await handToRender(() => api.get('/tasks?status=open'));
  assert.equal(sent.length, 3);

  let release = () => {};
  reset(() => new Promise((resolve) => { release = () => resolve(json(200, {})); }));
  const write = api.patch('/tasks/1', {});
  await new Promise((r) => setImmediate(r));
  askEarly([URL_TASKS]);
  assert.equal(sent.length, 1);
  release();
  await write;
  askEarly([URL_TASKS]);
  assert.equal(sent.length, 2);
});

test('a newer tap drops and cancels what the tap before asked', () => {
  reset();
  askEarly([URL_TASKS]);
  askEarly(['/notes']);
  assert.ok(sent[0].init.signal.aborted);
  assert.ok(!sent[1].init.signal.aborted);
});

test('401, 403 and 500 surface as when the page asked itself, with one request', async () => {
  for (const status of [401, 403, 429, 500]) {
    reset(() => json(status, { error: 'nope' }, { 'Retry-After': '3' }));
    const own = await api.get('/tasks').then(assert.fail, (e) => e);
    const ownEvents = [...events];
    reset(() => json(status, { error: 'nope' }, { 'Retry-After': '3' }));
    askEarly(['/tasks']);
    assert.deepEqual(events, [], 'nothing happens before the page asks');
    const early = await handToRender(() => api.get('/tasks')).then(assert.fail, (e) => e);
    assert.equal(sent.length, 1, `${status}`);
    assert.deepEqual([early.status, early.message, early.retryAfter], [own.status, own.message, own.retryAfter]);
    assert.deepEqual(events, ownEvents);
  }
});

test('offline surfaces the same network error, with one request', async () => {
  reset(() => Promise.reject(new TypeError('Failed to fetch')));
  askEarly(['/tasks']);
  await assert.rejects(handToRender(() => api.get('/tasks')), { name: 'TypeError', message: 'Failed to fetch' });
  assert.equal(sent.length, 1);
});

test('a session that ends drops it', async () => {
  reset((url) => (url.endsWith('/other') ? json(401, {}) : json(200, {})));
  askEarly([URL_TASKS]);
  await assert.rejects(api.get('/other'));
  await handToRender(() => api.get('/tasks?status=open'));
  assert.equal(sent.length, 3);
});

test('changed module rights drop it, unchanged ones do not', async () => {
  const { auth } = await import('../public/api.ts');
  let rights = { modules: { tasks: 'write' } };
  reset((url) => json(200, url.endsWith('/auth/me') ? { permissions: rights } : {}));
  await auth.me();
  sent.length = 0;
  askEarly([URL_TASKS]);
  await auth.me();
  await handToRender(() => api.get('/tasks?status=open'));
  assert.equal(sent.length, 2);
  sent.length = 0;
  askEarly([URL_TASKS]);
  rights = { modules: { tasks: 'none' } };
  await auth.me();
  await handToRender(() => api.get('/tasks?status=open'));
  assert.equal(sent.length, 3);
});

test('an answer older than ten seconds is not used', async (t) => {
  reset();
  t.mock.timers.enable({ apis: ['Date'] });
  askEarly([URL_TASKS]);
  t.mock.timers.tick(10001);
  await handToRender(() => api.get('/tasks?status=open'));
  assert.equal(sent.length, 2);
});

// Each page's firstRequests() and what its render() really asks before its first await. A GET
// named but not asked there would be one request more; so the two must be the same.
const { renderTasks, taskRow } = await import('./tasks-harness.js');
const { renderShopping, listRow } = await import('./shopping-harness.js');
const { renderRecipes } = await import('./recipes-harness.js');
const { renderPantry } = await import('./pantry-harness.js');
const { renderNotes } = await import('./notes-harness.js');

const PAGES = {
  tasks: [() => renderTasks(), () => renderTasks({ search: '?due=today&view=kanban', tasks: [taskRow()] }),
    () => renderTasks({ user: { id: 9, role: 'member', access_scope: 'display' } })],
  shopping: [() => renderShopping(), () => renderShopping({ search: '?list=2', lists: [listRow(), listRow({ id: 2 })] })],
  recipes: [() => renderRecipes(), () => renderRecipes({ disabled: ['shopping', 'meals'] })],
  pantry: [() => renderPantry()],
  notes: [() => renderNotes()],
};

for (const [name, cases] of Object.entries(PAGES)) {
  test(`${name}: firstRequests() is what render() asks before its first await`, async () => {
    for (const draw of cases) {
      const page = /** @type {{ first: string[], atOnce: string[], quiet?: () => Promise<void>, restore: () => unknown }} */ (await draw());
      try {
        assert.ok(page.first.length > 0);
        assert.deepEqual([...page.first].sort(), [...page.atOnce].sort());
      } finally {
        await page.quiet?.();
        await page.restore();
      }
    }
  });
}
