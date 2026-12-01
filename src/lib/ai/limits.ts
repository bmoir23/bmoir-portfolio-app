/**
 * Small helpers persisted in Durable Object storage so limits and dedupe keys
 * survive isolate eviction and apply per chat session (the DO instance).
 */

type WindowEntry = { hits: number[] };

/**
 * Sliding-window limiter. Returns `true` when the call is allowed (and records
 * it) or `false` when `max` calls were already made inside `windowMs`.
 */
export async function takeRateLimit(
  storage: DurableObjectStorage,
  key: string,
  max: number,
  windowMs: number,
): Promise<boolean> {
  const now = Date.now();
  const storageKey = `rl:${key}`;
  const entry = (await storage.get<WindowEntry>(storageKey)) ?? { hits: [] };
  const hits = entry.hits.filter((t) => now - t < windowMs);
  if (hits.length >= max) {
    await storage.put(storageKey, { hits });
    return false;
  }
  hits.push(now);
  await storage.put(storageKey, { hits });
  return true;
}

export async function sha256Short(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input),
  );
  return Array.from(new Uint8Array(digest))
    .slice(0, 12)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Return the stored result for `key` when it was recorded within `ttlMs`;
 * otherwise run `fn`, store its result, and return it. Used to make
 * side-effecting tool calls idempotent across model retries.
 */
export async function dedupeResult<T>(
  storage: DurableObjectStorage,
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
  shouldCache: (value: T) => boolean = () => true,
): Promise<T> {
  const storageKey = `dd:${key}`;
  const cached = await storage.get<{ at: number; value: T }>(storageKey);
  if (cached && Date.now() - cached.at < ttlMs) {
    return cached.value;
  }
  const value = await fn();
  if (shouldCache(value)) {
    await storage.put(storageKey, { at: Date.now(), value });
  }
  return value;
}

const OFFERED_SLOTS_KEY = "offered-slots";

export async function rememberOfferedSlots(
  storage: DurableObjectStorage,
  slots: string[],
): Promise<void> {
  await storage.put(OFFERED_SLOTS_KEY, {
    at: Date.now(),
    slots: slots.map((s) => new Date(s).toISOString()),
  });
}

/** Whether `start` is one of the slots most recently offered in this session. */
export async function wasSlotOffered(
  storage: DurableObjectStorage,
  start: string,
  ttlMs = 60 * 60 * 1000,
): Promise<boolean> {
  const stored = await storage.get<{ at: number; slots: string[] }>(
    OFFERED_SLOTS_KEY,
  );
  if (!stored || Date.now() - stored.at > ttlMs) return false;
  const parsed = new Date(start);
  if (Number.isNaN(parsed.getTime())) return false;
  return stored.slots.includes(parsed.toISOString());
}
