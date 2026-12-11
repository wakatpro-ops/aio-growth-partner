import { setTimeout as wait } from "node:timers/promises";
import type { AirRegiAdapter } from "./contracts";
import { validateAirRegiPage } from "./normalize";

// A scheduled run may coalesce *empty* slices only. Never skip a receipt,
// history gap, or failed request. The single final commit covers all slices;
// a crash replays the empty prefix from the last committed cursor.
export async function readAirRegiBatch(
  adapter: AirRegiAdapter,
  input: Omit<Parameters<AirRegiAdapter["readPage"]>[0], "signal">,
  recheck?: () => Promise<void>,
  clock = { now: () => performance.now(), pause: () => wait(2000) }
) {
  const stopAt = clock.now() + 110_000; // leave room for IO and commit within the 3-minute lease
  let cursor = input.cursor;
  const seen = new Set<string>();
  if (cursor) seen.add(cursor);
  for (let pages = 1; ; pages++) {
    const raw = await adapter.readPage({ ...input, cursor, signal: AbortSignal.timeout(20_000) });
    const page = validateAirRegiPage(raw, input.externalStoreId, cursor, input.watermark);
    if (page.nextCursor && seen.has(page.nextCursor)) throw new Error("cursor_did_not_advance");
    if (!recheck || !page.nextCursor || page.transactions.length || page.historyGap ||
        pages >= 36 || clock.now() >= stopAt) return { page, pages };
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
    await clock.pause();
    await recheck();
    if (clock.now() >= stopAt) return { page, pages };
  }
}
