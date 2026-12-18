import { MemoryObjectStore } from "@ver2/sdk/memory";
import { describe, expect, it } from "vitest";
import { LockStore, lockId } from "../src/lock.js";

const info = (id: string) => JSON.stringify({ ID: id, Operation: "OperationTypeApply", Who: "ci@host", Version: "1.9.0" });
const KEY = "tfstate/prod";

function setup() {
  const store = new MemoryObjectStore();
  return { store, locks: new LockStore(store, ".ver2") };
}

describe("lockId", () => {
  it("extracts a non-empty string ID", () => {
    expect(lockId(info("abc"))).toBe("abc");
  });

  it("returns null for bad JSON, missing, empty or non-string IDs", () => {
    expect(lockId("not json")).toBeNull();
    expect(lockId("{}")).toBeNull();
    expect(lockId('{"ID":""}')).toBeNull();
    expect(lockId('{"ID":7}')).toBeNull();
    expect(lockId("null")).toBeNull();
  });
});

describe("LockStore", () => {
  it("acquires a free lock and stores the info verbatim under the namespace", async () => {
    const { store, locks } = setup();
    expect(await locks.acquire(KEY, info("a"))).toEqual({ acquired: true });
    expect(await locks.read(KEY)).toBe(info("a"));
    const keys = [...store.objects.keys()];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^\.ver2\/locks\/[0-9a-f]{64}$/);
  });

  it("refuses a second acquire and returns the holder's info", async () => {
    const { locks } = setup();
    await locks.acquire(KEY, info("a"));
    expect(await locks.acquire(KEY, info("b"))).toEqual({ acquired: false, held: info("a") });
  });

  it("locks different states independently", async () => {
    const { locks } = setup();
    expect((await locks.acquire("tfstate/prod", info("a"))).acquired).toBe(true);
    expect((await locks.acquire("tfstate/staging", info("b"))).acquired).toBe(true);
  });

  it("lets exactly one of 8 racers win", async () => {
    const { locks } = setup();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => locks.acquire(KEY, info(`id${i}`))));
    expect(results.filter((r) => r.acquired)).toHaveLength(1);
    const winner = lockId((await locks.read(KEY)) as string);
    for (const r of results) if (!r.acquired) expect(lockId(r.held)).toBe(winner);
  });

  it("releases with a matching ID and allows re-acquiring", async () => {
    const { locks } = setup();
    await locks.acquire(KEY, info("a"));
    expect(await locks.release(KEY, "a")).toEqual({ released: true });
    expect(await locks.read(KEY)).toBeNull();
    expect((await locks.acquire(KEY, info("b"))).acquired).toBe(true);
  });

  it("refuses to release with the wrong ID", async () => {
    const { locks } = setup();
    await locks.acquire(KEY, info("a"));
    expect(await locks.release(KEY, "b")).toEqual({ released: false, held: info("a") });
    expect(await locks.read(KEY)).toBe(info("a"));
  });

  it("releases unconditionally when no ID is given (what `terraform force-unlock` sends)", async () => {
    const { locks } = setup();
    await locks.acquire(KEY, info("a"));
    expect(await locks.release(KEY, null)).toEqual({ released: true });
    expect(await locks.read(KEY)).toBeNull();
  });

  it("treats releasing a free lock as success", async () => {
    const { locks } = setup();
    expect(await locks.release(KEY, "a")).toEqual({ released: true });
  });

  it("retries when the holder releases between our failed create and our read", async () => {
    const store = new MemoryObjectStore();
    const locks = new LockStore(store, ".ver2");
    await locks.acquire(KEY, info("a"));
    let released = false;
    store.fault = (op, _key, phase) => {
      // First get after the 412: simulate the holder releasing just before we read it.
      if (op === "get" && phase === "before" && !released) {
        released = true;
        for (const k of [...store.objects.keys()]) store.objects.delete(k);
      }
    };
    expect(await locks.acquire(KEY, info("b"))).toEqual({ acquired: true });
    expect(await locks.read(KEY)).toBe(info("b"));
  });
});
