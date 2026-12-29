import { LOCALES } from 'engine/protocol';
import type { Context, Next } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { base64url, createRemoteJWKSet, jwtVerify } from 'jose';
import { JWT, verifyAccess } from './admin.ts';
import * as db from './db.ts';
import { generate, u32 } from './handles.ts';
import { fail, log, logged, readJson } from './http.ts';
import type { App } from './index.ts';
import { settings } from './settings.ts';

// Google sign-in, dev login and sessions (plan 4.2, M5 tasks 2 and 3). A session is 32 random bytes in a __Host-
// cookie; D1 holds only its SHA-256, so there is no signing key (4.5).
const LIFE = 30 * 86_400_000; // absolute from sign-in, never extended (ASVS 3.3.2)
const COOKIE = { prefix: 'host', httpOnly: true, sameSite: 'Lax' } as const; // Secure, Path=/, no Domain
const TEN_MINUTES = 600_000; // an OAuth flow's state cookie and flow record (D-26), and a handle offer (D-27)
const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const enc = new TextEncoder();

const random = () => base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
const sha256 = (text: string) => crypto.subtle.digest('SHA-256', enc.encode(text));
const hashOf = async (sid: string) =>
  Array.from(new Uint8Array(await sha256(sid)), (b) => b.toString(16).padStart(2, '0')).join('');
const timingSafe = (a: Uint8Array, b: Uint8Array) => a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
const isBanned = (u: db.User) => (u.banned_until ?? 0) > Date.now();
const banned = (c: Context<App>, u: db.User) => fail(c, 403, 'banned', 'Banned', { until: u.banned_until });
const callbackUrl = (c: Context<App>) => `${new URL(c.req.url).origin}/api/auth/google/callback`;

// The caller's own allow-listed fields and nothing else (S-05), its settings included.
export const me = (u: db.User) => {
  const [publicBoards, showOnline, messages] = [u.public_boards, u.show_online, u.messages].map(Boolean);
  return { id: u.id, handle: u.handle, createdAt: u.created_at, locale: u.locale, publicBoards, showOnline, messages };
};

// Routes that need a session: 401 when it is missing, expired or its user deleted.
export async function session(c: Context<App>, next: Next) {
  const sid = getCookie(c, 'sid', 'host');
  const s = sid ? await db.session(c.env.DB, await hashOf(sid)) : null;
  if (!sid || !s || s.expires_at <= Date.now() || s.deleted_at !== null) {
    deleteCookie(c, 'sid', COOKIE);
    return fail(c, 401, 'unauthorized', 'Sign in first');
  }
  c.set('user', s);
  return next();
}

// After the session: the ban (every session route but logout, A-29).
export const notBanned = async (c: Context<App>, next: Next) => (isBanned(c.var.user) ? banned(c, c.var.user) : next());

// A new session at every sign-in (ASVS 3.2.1): the one this browser presented is deleted in the same batch. Its
// expiry and the cookie's Max-Age are set here once, so the cookie lives exactly as long as the session.
async function signIn(c: Context<App>, uid: number) {
  const old = getCookie(c, 'sid', 'host');
  const sid = random();
  await db.swapSession(c.env.DB, old ? await hashOf(old) : '', await hashOf(sid), uid, Date.now(), Date.now() + LIFE);
  setCookie(c, 'sid', sid, { ...COOKIE, maxAge: LIFE / 1000 });
}

// A new user with a random id below 2^53 (4.3). A UNIQUE clash on the id or the handle retries with new values, at
// most five times; one on google_sub (two callbacks raced) returns the row the other wrote.
async function create(d1: D1Database, sub: string | null, handle: () => string) {
  for (let i = 0; i < 5; i++) {
    try {
      return await db.addUser(d1, (u32() & 0x1fffff) * 2 ** 32 + u32() || 1, sub, handle(), Date.now());
    } catch (err) {
      if (!db.isUnique(err)) throw err;
      if (sub && /google_sub/.test(String(err))) return db.userBySub(d1, sub);
    }
  }
  return null;
}

// Eligible when the month of the 13th birthday is before the current UTC month (D-26). Months count from year 0.
export const eligible = (month: number, year: number, now = new Date()) =>
  (year + 13) * 12 + month < now.getUTCFullYear() * 12 + now.getUTCMonth() + 1;

// POST /api/auth/google {month, year}: the age gate (D-26, M5.1 task 1). The answer is never logged or stored. An
// under-13 answer, or a browser blocked by one, gets the 24-hour block cookie and no flow. An eligible answer gets the
// state and PKCE verifier in a 10-minute cookie, its flow record, and Google's consent URL for the client to open.
export async function googleStart(c: Context<App>) {
  const { month, year } = ((await readJson(c)) ?? {}) as { month: number; year: number };
  if (!Number.isInteger(month) || !Number.isInteger(year) || month < 1 || month > 12)
    return fail(c, 400, 'bad_request', 'Expected a month and a year');
  const blocked = !!getCookie(c, 'agegate', 'host'); // one 24-hour block, never extended by a retry
  if (blocked || !eligible(month, year)) {
    if (!blocked) setCookie(c, 'agegate', '1', { ...COOKIE, maxAge: 86_400 });
    return fail(c, 403, 'under_13', 'Not available under 13');
  }
  const id = c.env.GOOGLE_CLIENT_ID;
  if (!id) return fail(c, 503, 'unavailable', 'Google sign-in is not configured');
  const [state, verifier] = [random(), random()];
  await db.addFlow(c.env.DB, await hashOf(state), Date.now() + TEN_MINUTES);
  setCookie(c, 'oauth', `${state}.${verifier}`, { ...COOKIE, maxAge: TEN_MINUTES / 1000 });
  const query = new URLSearchParams({ client_id: id, response_type: 'code', scope: 'openid', state });
  query.set('redirect_uri', callbackUrl(c));
  query.set('code_challenge', base64url.encode(new Uint8Array(await sha256(verifier))));
  query.set('code_challenge_method', 'S256');
  return c.json({ url: `https://accounts.google.com/o/oauth2/v2/auth?${query}` });
}

// Refusals go to fixed same-origin paths only (A-24, ASVS 5.1.5); a ban's reason never travels in a URL.
function refuse(c: Context<App>, reason: string, until?: number | null) {
  log('signin_refused', { reason });
  const code = reason === 'state' || reason === 'token' ? 'failed' : reason;
  return c.redirect(`/?auth=${code}${until ? `&until=${until}` : ''}`);
}

// The code exchange and the ID token's checks (signature, issuer, audience, RS256, exp, nbf); the access and refresh
// tokens are dropped unread (S-06). The caller turns any failure, the network's included, into a refusal.
async function googleClaims(c: Context<App>, code: string, verifier: string) {
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: secret } = c.env;
  if (!clientId || !secret) return;
  const body = new URLSearchParams({ code, client_id: clientId, client_secret: secret, code_verifier: verifier });
  body.set('redirect_uri', callbackUrl(c));
  body.set('grant_type', 'authorization_code');
  const res = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body });
  const token = res.ok ? (await res.json<{ id_token?: unknown }>()).id_token : undefined;
  if (typeof token !== 'string') return;
  const issuer = ['https://accounts.google.com', 'accounts.google.com'];
  const { payload: p } = await jwtVerify(token, googleKeys, { ...JWT, issuer, audience: clientId });
  return typeof p.sub === 'string' && p.sub ? p.sub : undefined; // the subject alone (D-27)
}

// GET /api/auth/google/callback. The state cookie is cleared on every outcome; state and code must each appear once.
export async function googleCallback(c: Context<App>) {
  const [state = '', verifier] = (deleteCookie(c, 'oauth', COOKIE) ?? '').split('.');
  const [given, code] = [c.req.queries('state') ?? [], c.req.queries('code') ?? []];
  const stateOk = verifier && given.length === 1 && timingSafe(enc.encode(state), enc.encode(given[0]));
  if (!stateOk || c.req.query('error') !== undefined) return refuse(c, 'state');
  // The flow record, consumed once before the exchange and any write: no record, no sign-in (D-26).
  // A browser that has since answered under 13 finishes no earlier flow.
  if (getCookie(c, 'agegate', 'host') || !(await db.takeFlow(c.env.DB, await hashOf(state), Date.now())))
    return refuse(c, 'age');
  const sub = code.length === 1 ? await googleClaims(c, code[0], verifier).catch(() => undefined) : undefined;
  if (!sub) return refuse(c, 'token');
  let user = await db.userBySub(c.env.DB, sub); // D-25: a deleted account counts as absent
  if (user && isBanned(user)) return refuse(c, 'banned', user.banned_until);
  if (!user && !(await settings(c.env.DB)).registrations) return refuse(c, 'closed'); // S-08
  const created = !user;
  user ??= await create(c.env.DB, sub, generate);
  if (!user) return refuse(c, 'failed');
  await signIn(c, user.id);
  log('signin', { uid: user.id, created });
  return c.redirect('/');
}

// POST /api/auth/dev (D-12): absent without DEV_LOGIN, answering as an unknown route does, before the body is read.
// Fail closed (A-10): with STAGING_AUD set the staging Access token is required whatever the host, a service token's
// included; without it only localhost passes.
export async function devOnly(c: Context<App>, next: Next) {
  if (c.env.DEV_LOGIN !== '1') return c.notFound();
  const aud = c.env.STAGING_AUD;
  const passed = aud
    ? await verifyAccess(c, c.req.header('cf-access-jwt-assertion'), aud, { service: true })
    : ['localhost', '127.0.0.1'].includes(new URL(c.req.url).hostname);
  return passed ? next() : fail(c, 403, 'forbidden', 'Forbidden');
}

// Dev users have no Google subject, a row that has one is never signed in here, and registrations do not apply (A-9).
export async function devLogin(c: Context<App>) {
  const name = (await readJson(c))?.name;
  if (typeof name !== 'string' || !/^[a-z0-9]{1,20}$/.test(name)) return fail(c, 400, 'bad_request', 'Bad name');
  const find = () => db.userByHandle(c.env.DB, `dev-${name}`);
  const user = (await find()) ?? (await create(c.env.DB, null, () => `dev-${name}`)) ?? (await find());
  if (!user || user.google_sub !== null || user.deleted_at !== null) return fail(c, 403, 'forbidden', 'Forbidden');
  if (isBanned(user)) return banned(c, user);
  await signIn(c, user.id);
  log('dev_login', { uid: user.id });
  return c.json(me(user));
}

// POST /api/auth/logout: the Hub deletes the session and closes the user's sockets, and repeats both until they are
// done (4.2 Revocation); until then the answer is 503 and the client may retry.
export async function logout(c: Context<App>) {
  const { id: uid, id_hash } = c.get('user');
  const done = await c.env.HUB.getByName('hub').logout(uid, id_hash).catch(logged('me', 'logout'));
  if (!done) return fail(c, 503, 'unavailable', 'Try again');
  deleteCookie(c, 'sid', COOKIE);
  log('logout', { uid });
  return c.body(null, 204);
}

// GET /api/handles: five distinct generated handles, this account's only offers for 10 minutes (D-27), under its own
// per-user limit (4.5).
export async function handles(c: Context<App>) {
  const offered = new Set<string>();
  while (offered.size < 5) offered.add(generate());
  await db.offerHandles(c.env.DB, c.get('user').id, [...offered], Date.now() + TEN_MINUTES);
  return c.json({ handles: [...offered] });
}

// PUT /api/me: the account's own settings, a partial map; every key known and every value valid, or nothing is
// written. A handle must be a live offer to this account (400 otherwise); a taken one is 409.
const PREFS = { publicBoards: 'public_boards', showOnline: 'show_online', messages: 'messages' } as const;
export async function putMe(c: Context<App>) {
  const body = (await readJson(c)) ?? {};
  const values: Record<string, unknown> = {};
  const devAccount = c.get('user').google_sub === null; // dev login finds its account by dev-<name> (4.3)
  for (const [key, v] of Object.entries(body)) {
    if (key === 'handle' && typeof v === 'string' && v && !devAccount) values.handle = v;
    else if (key === 'locale' && LOCALES.includes(v as never)) values.locale = v;
    else if (Object.hasOwn(PREFS, key) && typeof v === 'boolean') values[PREFS[key as keyof typeof PREFS]] = +v;
    else return fail(c, 400, 'bad_request', `Bad setting: ${key.slice(0, 40)}`);
  }
  if (!Object.keys(values).length) return fail(c, 400, 'bad_request', 'Expected settings');
  const user = await db
    .updateMe(c.env.DB, c.get('user').id, values, Date.now())
    .catch((err) => (db.isUnique(err) ? 0 : Promise.reject(err)));
  if (user === 0) return fail(c, 409, 'taken', 'Handle taken');
  // No row: the handle is no live offer to this account, or the account was deleted meanwhile.
  if (!user && values.handle) return fail(c, 400, 'not_offered', 'Pick an offered handle');
  if (!user) return fail(c, 401, 'unauthorized', 'Sign in first');
  // What the online list shows of the user changed: their Hub sockets reconnect and read it (4.2).
  if ('show_online' in values || values.handle)
    c.executionCtx.waitUntil(c.env.HUB.getByName('hub').refresh(user.id).catch(logged('me', 'refresh')));
  return c.json(me(user));
}
