/**
 * Modul: Unsent session cookie
 * Zweck: The log line for a new session whose cookie express-session leaves out
 *        (#4286): it sends a `Secure` cookie only for a request that arrived as
 *        HTTPS, and says nothing when it does not.
 * Abhängigkeiten: server/logger.js
 */

import { createLogger } from '../logger.js';

const log = createLogger('Auth');

const LOG_EVERY_MS = 60 * 60_000;

/** What of a session being saved decides it. `express-session` keeps the request on the session. */
export type NewSession = {
  cookie?: { secure?: unknown },
  req?: { secure?: boolean, socket?: { encrypted?: boolean } },
};

/**
 * Returns the check for a new session, which writes at most one line an hour.
 * `req.secure` is what express-session asks itself, so `TRUST_PROXY` alone
 * decides whether `X-Forwarded-Proto` counts.
 */
export function createUnsentCookieWarning() {
  let loggedAt = -Infinity;
  return ({ cookie, req }: NewSession) => {
    if (!req || !cookie?.secure || req.secure || req.socket?.encrypted) return;
    const now = Date.now();
    if (now - loggedAt < LOG_EVERY_MS) return;
    loggedAt = now;
    log.warn('The session cookie was not sent, so this sign-in cannot succeed: SESSION_SECURE=true, but the '
      + 'request did not arrive as HTTPS. Behind an HTTPS reverse proxy, TRUST_PROXY has to cover that proxy '
      + 'and the proxy has to send X-Forwarded-Proto: https. Without HTTPS, set SESSION_SECURE=false.');
  };
}
