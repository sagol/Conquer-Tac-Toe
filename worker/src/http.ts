// Request helpers shared by the Worker's modules. index.ts is imported for its types only, so no runtime import
// points back at it.
import type { Context, Next } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { App, Limit } from './index.ts';

// One logger (plan 5): an event and its fields as one JSON line. Ids, route patterns, counts and reasons only; never
// emails, names, handles, tokens, cookies, IP addresses, rows or bodies (S-06).
export const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ event, ...fields }));

// An error as log fields: its name and the start of its message, never a stack or a body.
export const errorFields = (err: unknown) =>
  err instanceof Error ? { name: err.name, message: String(err.message).slice(0, 200) } : { name: 'unknown' };

// One error shape (plan 5): {error, message}, plus `until` for a ban (A-22).
export const fail = (c: Context, status: ContentfulStatusCode, error: string, message: string, extra = {}) =>
  c.json({ error, message, ...extra }, status);

// The same from an object's fetch.
export const refuse = (status: number, error: string, message: string) => Response.json({ error, message }, { status });

// A catch handler: logs the error with its source, kind and any other fields, and answers undefined.
export const logged =
  (source: string, kind: string, extra = {}) =>
  (err: unknown) =>
    log('error', { source, kind, ...extra, ...errorFields(err) });

// The promise's value, or undefined once `ms` have passed; what it waits for goes on. For calls between objects, so
// one that hangs does not hold the alarm that made it. The timer goes with the answer: one left keeps an object awake.
export const within = <T>(ms: number, p: Promise<T>) =>
  new Promise<T | undefined>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    p.then(resolve, reject).finally(() => clearTimeout(timer));
  });

// fn's value, or undefined when it throws.
export function attempt<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

// JSON.parse that answers undefined instead of throwing.
export const parse = (text: string): unknown => attempt(() => JSON.parse(text));

// Request bodies (spec 3): a JSON object, or undefined. The 4 KB cap applies to every route (index.ts, bodyLimit).
export async function readJson(c: Context<App>) {
  if (!/^application\/json\s*(;|$)/i.test(c.req.header('content-type') ?? '')) return;
  const body = parse(await c.req.text());
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
}

// Soft rate limits (4.5), keyed by IP or user: a refusal is 429 with Retry-After and a log line naming the limit, never
// the key.
export const limit = (name: Limit, key: (c: Context<App>) => string) => async (c: Context<App>, next: Next) => {
  if ((await c.env[name].limit({ key: key(c) })).success) return next();
  log('rate', { limit: name });
  c.header('Retry-After', '60');
  return fail(c, 429, 'rate', 'Too many requests');
};
