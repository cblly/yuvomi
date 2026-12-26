/**
 * Module: the first GET requests of a page, asked at the tap
 * Purpose: a page asks for its data only in render(), after its stylesheet and the view transition -
 *          on a slow phone most of a second after the tap. The router asks what the page is about
 *          to ask (its `firstRequests()`) at once, and api.ts hands the answer to that GET. The
 *          idea of boot-fetch.js, for a navigation.
 *
 * AN ANSWER BELONGS TO ONE RENDER. It can be taken only between `offerEarly()` and `dropEarly()`,
 * which the router puts around render(): that is by a GET that render() makes before its first
 * await, once, and whatever is left is dropped when it returns. No other page, refresh or
 * background job can reach it. Dropped earlier by: a newer tap, any writing request (also one still
 * in flight at the tap: then nothing is asked), an ended session, changed module rights, and age.
 *
 * The raw response is handed over, whatever its status; a network failure too. So api.ts treats a
 * 401, 403, 429 or 5xx exactly as if it had fetched itself, at the moment the page asks.
 */

const MAX_AGE_MS = 10000;

type Early = { response: Promise<Response>; controller: AbortController; asked: number };

const waiting = new Map<string, Early>();
let open = false;
let writes = 0;

/** Forgets every answer nobody has taken, cancels its request and ends the offer. */
export function dropEarly(): void {
  open = false;
  for (const { controller } of waiting.values()) controller.abort();
  waiting.clear();
}

/** api.ts: a writing request starts. The returned function marks its end. */
export function writeStarted(): () => void {
  writes += 1;
  dropEarly();
  return () => { writes -= 1; };
}

/** @param paths  as `api.get()` takes them */
export function askEarly(paths: string[]): void {
  dropEarly();
  if (writes > 0) return;
  for (const path of paths) {
    const url = `/api/v1${path}`;
    if (waiting.has(url)) continue;
    const controller = new AbortController();
    // The same request apiFetch() sends for a plain GET.
    const response = fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
    });
    // Nobody may take it: that is not an unhandled rejection.
    response.catch(() => {});
    waiting.set(url, { response, controller, asked: Date.now() });
  }
}

/**
 * The router, right before render(): its GETs may take the answers now. `dropEarly()` right after
 * it ends that.
 */
export function offerEarly(): void {
  open = true;
}

/** api.ts: the answer asked early for this GET, once. */
export function takeEarly(url: string): Promise<Response> | null {
  if (!open) return null;
  const early = waiting.get(url);
  if (!early || Date.now() - early.asked > MAX_AGE_MS) return null;
  waiting.delete(url);
  return early.response;
}
