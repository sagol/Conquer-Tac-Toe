import { DurableObject } from 'cloudflare:workers';
import { accept } from './room.ts';

// A room's report (4.2): a viewer count, best-effort, or an acknowledged one: an open request, or an end with the time
// its result was applied, which the reconcile reads (P:684).
export type Report = { game: string } & (
  | { viewers: number }
  | { kind: 'open' | 'join' | 'end'; variant: string; seats: (number | null)[]; at: number }
);

// Hub (plan 4.1, 4.2), the one instance, env.HUB.getByName('hub'): M5's stub, whose body M7 replaces. revoke() has no
// sockets to close yet, so it acknowledges at once (spec A-4); logout already waits for it.
export class Hub extends DurableObject<Env> {
  async fetch(req: Request) {
    return accept(this.ctx, req);
  }

  async revoke(_uid: number): Promise<true> {
    return true;
  }

  // M7 keeps the lobby from these; until then every report is acknowledged.
  async report(_r: Report): Promise<true> {
    return true;
  }
}
