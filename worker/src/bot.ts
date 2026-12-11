// The bot's turn (plan 4.2, steps 1 to 5; M6 design section 5), run from the room's alarm once `bot.at` is due. The
// module await is the only non-storage await: the try is counted and durable before it, and the game rechecked after.
import { chooseMove } from 'engine/bot/policy';
import { search } from 'engine/bot/search';
import { byId } from 'engine/games';
import { find, replay, seedFor } from 'engine/play';
import { errorFields, log } from './http.ts';
import type { GameRoom, Rec } from './room.ts';

export async function botTurn(room: GameRoom, now: number) {
  const r = room.rec;
  // A bot time exists only on the bot's turn (schedule(), the wake check), so no engine call is needed to know it.
  if (r?.status !== 'active' || r.bot.at === null || r.bot.at > now) return;
  const v = byId.get(r.variant);
  if (!v || !r.level) return;
  const seq = r.moves.length;
  const fields = { variant: r.variant, level: r.level };
  const live = () => room.rec === r && r.status === 'active' && r.moves.length === seq; // nothing moved meanwhile
  // A reply for this move (or none, after a failed try), played or retried by the next invocation at once.
  const store = async (reply: Rec['bot']['reply']) => {
    if (!live()) return;
    r.bot = { ...r.bot, at: Date.now(), reply };
    await room.save();
  };
  // Step 4: a failed try is logged and retried: step 2 again, or step 5 after two (P:144).
  const failed = (err: unknown) => {
    log('bot_try', { ...fields, tries: r.bot.tries, ...errorFields(err) });
    return store(null);
  };
  // Step 1: a reply stored for this move is played like a human move, at this invocation's time (P:141).
  const reply = r.bot.reply;
  if (reply?.seq === seq) {
    try {
      const m = find(room.pos, reply.move); // an engine call: its throw is a failed try too
      if (m === undefined) throw new RangeError('reply rejected');
      return await room.play(m, now, reply.fallback);
    } catch (err) {
      if (!live()) throw err; // the move went in and a later step threw: the alarm's catch retries that
      // A rejected or unplayable reply counts as a failed try, so a lasting fault ends in the fallback, then T19.
      return reply.fallback ? room.abort(null, now) : failed(err);
    }
  }
  if (r.bot.tries < 2) {
    // Step 2: count the try and leave a 30 s watchdog, durable before the module await (P:142).
    r.bot = { at: now + 30_000, tries: r.bot.tries + 1, reply: null };
    await room.save(true);
    try {
      const b = await v.bot();
      if (!live()) return;
      // Step 3: synchronous, on a fresh replay, with the same seed on every try (P:143, B-35).
      const pos = replay(v, r.opts, r.moves).pos;
      const c = chooseMove(v, b, pos, r.level, seedFor(r.id, seq));
      log('bot_move', { ...fields, nodes: c.nodes, exact: c.exact });
      if (r.level === 5 && v.ceiling(r.opts) === 'exact' && !c.exact)
        log('error', { source: 'bot', kind: 'inexact', ...fields });
      return store({ seq, move: pos.name(c.move), fallback: false });
    } catch (err) {
      return failed(err); // a rejected import included
    }
  }
  // Step 5: the fallback, no bot module, depth 2 and 50,000 nodes; its pick is deterministic (B-34).
  try {
    const pos = replay(v, r.opts, r.moves).pos;
    const move = pos.name(search(pos, { depth: 2, nodes: 50_000 }).best[0]);
    log('error', { source: 'bot', kind: 'fallback', ...fields });
    return store({ seq, move, fallback: true });
  } catch (err) {
    log('error', { source: 'bot', kind: 'fallback_failed', ...fields, ...errorFields(err) });
    return room.abort(null, now); // a bot failure never leaves a game hanging (T19)
  }
}
