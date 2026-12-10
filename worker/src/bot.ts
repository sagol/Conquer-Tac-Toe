// The bot's turn (plan 4.2, steps 1 to 5; M6 design section 5), run from the room's alarm once `bot.at` is due. The
// module await is the only non-storage await: the try is counted and durable before it, and the game rechecked after.
import { chooseMove } from 'engine/bot/policy';
import { search } from 'engine/bot/search';
import { byId } from 'engine/games';
import { find, replay, seedFor } from 'engine/play';
import { errorFields, log } from './http.ts';
import type { GameRoom } from './room.ts';

type Reply = { seq: number; move: string; fallback: boolean };

export async function botTurn(room: GameRoom, now: number) {
  const r = room.rec;
  const seat = r && room.botSeat();
  if (r?.status !== 'active' || seat == null || r.bot.at === null || r.bot.at > now || room.pos.turn() !== seat) return;
  const seq = r.moves.length;
  const v = byId.get(r.variant);
  if (!v || !r.level) return;
  // Step 1: a reply stored for this move is played like a human move, at this invocation's time (P:141).
  const reply = r.bot.reply;
  if (reply?.seq === seq) {
    const m = find(room.pos, reply.move);
    if (m !== undefined) {
      r.fallback ||= reply.fallback;
      r.bot = { at: null, tries: 0, reply: null };
      return room.play(seat, m, reply.move, now);
    }
    if (reply.fallback) return room.end('aborted', null, 'Aborted', null, now); // P:145
    return failed(room, new RangeError('reply rejected'));
  }
  const fields = { variant: r.variant, level: r.level };
  if (r.bot.tries < 2) {
    // Step 2: count the try and leave a 30 s watchdog, durable before the module await (P:142).
    r.bot = { at: now + 30_000, tries: r.bot.tries + 1, reply: null };
    await room.save(true);
    try {
      const b = await v.bot();
      if (room.rec !== r || r.status !== 'active' || r.moves.length !== seq) return; // the game moved on meanwhile
      // Step 3: synchronous, on a fresh replay, with the same seed on every try (P:143, B-35).
      const pos = replay(v, r.opts, r.moves).pos;
      const c = chooseMove(v, b, pos, r.level, seedFor(r.id, seq));
      log('bot_move', { ...fields, nodes: c.nodes, exact: c.exact });
      if (r.level === 5 && v.ceiling(r.opts) === 'exact' && !c.exact)
        log('error', { source: 'bot', kind: 'inexact', ...fields });
      return store(room, { seq, move: pos.name(c.move), fallback: false });
    } catch (err) {
      return failed(room, err); // step 4, a rejected import included
    }
  }
  // Step 5: the fallback, no bot module, depth 2 and 50,000 nodes; its pick is deterministic (B-34).
  try {
    const pos = replay(v, r.opts, r.moves).pos;
    const reply = { seq, move: pos.name(search(pos, { depth: 2, nodes: 50_000 }).best[0]), fallback: true };
    log('error', { source: 'bot', kind: 'fallback', ...fields });
    return store(room, reply);
  } catch (err) {
    log('error', { source: 'bot', kind: 'fallback_failed', ...fields, ...errorFields(err) });
    return room.end('aborted', null, 'Aborted', null, now); // a bot failure never leaves a game hanging (T19)
  }
}

// The reply for this move, played by the next invocation, which the alarm runs at once.
async function store(room: GameRoom, reply: Reply) {
  const r = room.rec;
  if (!r) return;
  r.bot = { ...r.bot, at: Date.now(), reply };
  await room.save();
}

// Step 4: a failed try is logged and retried at once: step 2 again, or step 5 after two (P:144).
async function failed(room: GameRoom, err: unknown) {
  const r = room.rec;
  if (!r) return;
  log('bot_try', { variant: r.variant, level: r.level, tries: r.bot.tries, ...errorFields(err) });
  r.bot = { ...r.bot, at: Date.now(), reply: null };
  await room.save();
}
