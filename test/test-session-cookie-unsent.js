/**
 * Test: A sign-in whose session cookie cannot be sent says so in the log (#4286)
 *
 * With `SESSION_SECURE=true` express-session sends no session cookie on a request
 * that did not arrive as HTTPS. Sign-in still answers 200, so the log is the only
 * place that can name the reason. `TRUST_PROXY` stays the only authority on
 * `X-Forwarded-Proto`: from a sender it excludes, the header changes nothing.
 *
 * The real server runs as a child process, once per `TRUST_PROXY` value, because
 * the value is read at startup.
 *
 * Run: npm run test:session-cookie-unsent
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateCode } from '../server/utils/totp.js';
import { cookieHeader } from './server-ready.js';
import { tempDir } from './tmp-dir.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LINE = /The session cookie was not sent/g;
const PASSWORD = 'adminpass123';
const HTTPS = { 'X-Forwarded-Proto': 'https' };

/** @type {import('node:child_process').ChildProcess[]} */
const children = [];
after(async () => {
  await Promise.all(children.map((child) => {
    if (child.exitCode !== null || child.signalCode !== null) return undefined;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    return exited;
  }));
});

/** @param {string} trustProxy */
async function startServer(trustProxy) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    DB_PATH: join(tempDir('session-cookie-unsent'), 'test.db'),
    SESSION_SECRET: 'test-session-cookie-unsent-secret-32',
    SESSION_SECURE: 'true',
    TRUST_PROXY: trustProxy,
    PORT: '0',
    BIND_ADDRESS: '127.0.0.1',
    BACKUP_ENABLED: 'false',
    DB_ENCRYPTION_AUTO_KEY: 'false',
    LOG_LEVEL: 'info',
  };
  delete env.DB_ENCRYPTION_KEY;
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [join(ROOT, 'server', 'index.js')], { cwd: ROOT, env });
  children.push(child);
  let output = '';
  const port = await new Promise(/** @param {(port: number) => void} resolve */ (resolve, reject) => {
    const read = (/** @type {Buffer} */ chunk) => {
      output += chunk;
      const found = output.match(/Server running on port (\d+)/)?.[1];
      if (found) resolve(Number(found));
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('exit', (code) => reject(new Error(`Server ended before listening (${code}):\n${output}`)));
  });
  const base = `http://127.0.0.1:${port}/api/v1/auth`;
  /** @param {string} path @param {object} body @param {Record<string, string>} [headers] */
  const post = (path, body, headers = {}) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const setup = await post('/setup', { username: 'admin', display_name: 'Admin', password: PASSWORD });
  assert.equal(setup.status, 201, 'setup');
  return {
    post,
    signIn: (/** @type {Record<string, string>} */ headers = {}) => post('/login', { username: 'admin', password: PASSWORD }, headers),
    // The log line is written while the request runs; the pipe may deliver it after the answer.
    async warnings() {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return output.match(LINE)?.length ?? 0;
    },
    get output() { return output; },
  };
}

const sessionCookie = (/** @type {Response} */ res) => res.headers.getSetCookie().find((line) => line.startsWith('yuvomi.sid='));

test('a sender TRUST_PROXY excludes gets no session cookie, and the log says why once', async () => {
  const server = await startServer('10.0.0.0/8');

  const first = await server.signIn(HTTPS);
  assert.equal(first.status, 200);
  assert.equal(sessionCookie(first), undefined, 'X-Forwarded-Proto of an excluded sender counts for nothing');
  assert.equal(await server.warnings(), 1);

  const line = server.output.split('\n').find((entry) => entry.match(LINE)) ?? '';
  assert.match(line, /SESSION_SECURE/);
  assert.match(line, /TRUST_PROXY/);
  assert.doesNotMatch(line, /127\.0\.0\.1|admin|yuvomi\.sid|s%3A/, 'no address, account or cookie in the line');

  await server.signIn(HTTPS);
  await server.signIn();
  assert.equal(await server.warnings(), 1, 'not one line per request');
});

test('a trusted HTTPS proxy is quiet; a plain request waiting for the second factor is not', async () => {
  const server = await startServer('loopback');

  const trusted = await server.signIn(HTTPS);
  assert.equal(trusted.status, 200);
  assert.ok(sessionCookie(trusted), 'the session cookie goes out');
  assert.equal(await server.warnings(), 0);

  const cookie = cookieHeader(trusted.headers.get('set-cookie'));
  const headers = { ...HTTPS, Cookie: cookie, 'X-CSRF-Token': (await trusted.json()).csrfToken };
  const started = await server.post('/2fa/setup', {}, headers);
  assert.equal(started.status, 200, '2FA setup');
  const { secret } = (await started.json()).data;
  const enabled = await server.post('/2fa/enable', { code: generateCode(secret) }, headers);
  assert.equal(enabled.status, 200, '2FA enable');
  assert.equal(await server.warnings(), 0);

  const plain = await server.signIn();
  assert.equal((await plain.json()).twoFactorRequired, true);
  assert.equal(sessionCookie(plain), undefined);
  assert.equal(await server.warnings(), 1);
});
