import { ConcurrencyConflictError, type ObjectStore, StoreError } from "@ver2/sdk";
import { sha256Hex } from "./digest.js";

export type AcquireResult = { acquired: true } | { acquired: false; held: string };
export type ReleaseResult = { released: true } | { released: false; held: string };

const encoder = new TextEncoder();

/** The lock ID from Terraform's lock-info JSON, or null when it is missing or not a non-empty string. */
export function lockId(body: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  const id = (value as { ID?: unknown }).ID;
  return typeof id === "string" && id !== "" ? id : null;
}

/**
 * Terraform locks live beside veR2's manifests, not inside them: the manifest lease protects one `put` for
 * seconds, while a Terraform lock must outlive a whole plan/apply. There is deliberately no expiry; a crashed
 * run needs `terraform force-unlock`, because a silent timeout could let two applies run at once.
 */
export class LockStore {
  constructor(
    private readonly store: ObjectStore,
    private readonly namespace: string,
  ) {}

  // Hashed so the lock key has a fixed length however long the state key is.
  private async lockKey(stateKey: string): Promise<string> {
    return `${this.namespace}/locks/${await sha256Hex(stateKey)}`;
  }

  /** The held lock's JSON exactly as it was stored, or null when the state is not locked. */
  async read(stateKey: string): Promise<string | null> {
    const res = await this.store.get(await this.lockKey(stateKey));
    return res ? await new Response(res.body).text() : null;
  }

  async acquire(stateKey: string, info: string): Promise<AcquireResult> {
    const key = await this.lockKey(stateKey);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // `If-None-Match: *` is an exact create-only CAS on R2: of N racers exactly one wins.
        await this.store.put(key, encoder.encode(info), { ifNoneMatch: "*", headers: { contentType: "application/json" } });
        return { acquired: true };
      } catch (e) {
        if (!(e instanceof StoreError && e.kind === "precondition-failed")) throw e;
      }
      const held = await this.read(stateKey);
      if (held !== null) return { acquired: false, held };
      // The holder released between our failed create and our read: try to create again.
    }
    throw new ConcurrencyConflictError(stateKey, "the lock kept changing while acquiring it");
  }

  /**
   * With an `id` the held lock must match. Without one the lock is released unconditionally: that is what
   * `terraform force-unlock` sends (the client has no stored lock info in a fresh process).
   * R2 ignores conditions on DELETE, but nobody else can acquire while the object exists, so only the
   * holder or an operator reaches this point.
   */
  async release(stateKey: string, id: string | null): Promise<ReleaseResult> {
    const held = await this.read(stateKey);
    if (held === null) return { released: true };
    if (id !== null && lockId(held) !== id) return { released: false, held };
    await this.store.delete(await this.lockKey(stateKey));
    return { released: true };
  }
}
