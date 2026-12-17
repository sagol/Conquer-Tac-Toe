// The game routes (plan 4.2 Create and Join; M6 design 1.1, B-1): create and join only. M7 adds cancel, history, the
// lobby snapshot and notifications.
import type { Opts } from 'engine/game';
import { byId } from 'engine/games';
import { checkOpts } from 'engine/play';
import type { Context } from 'hono';
import * as db from './db.ts';
import { attempt, fail, log, logged, readJson } from './http.ts';
import type { App } from './index.ts';
import { type GameRoom, type Init, newGame, REFUSED } from './room.ts';
import { settings } from './settings.ts';

// POST /api/games (P:129): refused while creation is off; seats by D-23. A refusal drops the room, whose idle end
// remains if the drop fails (D:313).
export async function create(c: Context<App>) {
  if (!(await settings(c.env.DB)).creation) return fail(c, 403, 'forbidden', 'Game creation is off');
  const body = await readJson(c);
  if (!body) return fail(c, 400, 'bad_request', 'Expected a JSON object');
  const v = byId.get(body.variant as string);
  if (!v || v.status === 'retired') return fail(c, 400, 'bad_request', 'Unknown variant');
  const { clock } = body;
  const bot = body.mode === 'bot';
  const level = (body.level ?? null) as Init['level'];
  const levelOk = bot ? [1, 2, 3, 4, 5].includes(level as number) : level === null; // S-11
  if ((!bot && body.mode !== 'pvp') || !levelOk) return fail(c, 400, 'bad_request', 'Bad mode or level');
  if (clock !== 'live' && clock !== 'relaxed') return fail(c, 400, 'bad_request', 'Bad clock');
  let opts: Opts;
  try {
    opts = checkOpts(v, body.options);
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    return fail(c, 400, 'bad_options', err.message);
  }
  const uid = c.get('user').id;
  const seats: Init['seats'] = bot ? await db.botSeats(c.env.DB, uid, v.id) : [uid, null];
  const { id, refused, unknown } = await newGame(c.env, {
    variant: v.id,
    opts,
    mode: bot ? 'bot' : 'pvp',
    level,
    clock,
    seats,
    status: bot ? 'active' : 'open',
    createdAt: Date.now(),
  });
  const game = id.toString();
  const code = refused?.get(uid);
  const dropFailed = logged('games', 'drop', { game });
  if (refused) await c.env.ROOMS.get(id).drop().catch(dropFailed);
  log('game_create', { game, outcome: refused || unknown ? (code ?? 'unavailable') : 'created' });
  if (!refused && !unknown) return c.json({ id: game });
  return code ? fail(c, 409, code, REFUSED[code]) : fail(c, 503, 'unavailable', 'Try again later');
}

// POST /api/games/:id/join (P:131, D:52-61): the room's outcome as an answer.
const JOINED = {
  forbidden: [403, 'forbidden', 'Your own request'],
  refused: [403, 'forbidden', REFUSED.forbidden],
  limit: [409, 'limit', REFUSED.limit],
  closed: [409, 'not_open', 'The request is not open'],
  none: [404, 'not_found', 'No such game'],
} as const;
// The room a path's :id names, for join and the socket upgrade (index.ts); a malformed id or another namespace's
// throws (P:120), which both answer 404.
export const roomOf = (c: Context<App>): DurableObjectStub<GameRoom> | undefined =>
  attempt(() => c.env.ROOMS.get(c.env.ROOMS.idFromString(c.req.param('id') ?? '')));
export async function join(c: Context<App>) {
  const room = roomOf(c);
  if (!room) return c.notFound();
  const out = await room.join(c.get('user').id);
  if (out === 'active' || out === 'pending') return c.json({ status: out }, out === 'active' ? 200 : 202);
  const [status, error, message] = JOINED[out];
  return fail(c, status, error, message);
}
