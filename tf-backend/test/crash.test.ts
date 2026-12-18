import { createVer2 } from "@ver2/sdk";
import { describe, expect, it } from "vitest";
import { makeBackend } from "./helpers.js";

const STATE = "/states/prod";
const KEY = "tfstate/prod";
const v1 = JSON.stringify({ serial: 1 });
const v2 = JSON.stringify({ serial: 2 });
const text = (store: { objects: Map<string, { bytes: Uint8Array }> }, key: string) => {
  const e = store.objects.get(key);
  return e ? new TextDecoder().decode(e.bytes) : null;
};

describe("crash paths", () => {
  it("crash before the storage work: nothing changes and a retry succeeds", async () => {
    const { call, store, ver2 } = makeBackend();
    await call("POST", STATE, { body: v1 });
    let armed = true;
    store.fault = (op, key, phase) => {
      if (armed && op === "put" && key.startsWith(".ver2/o/") && phase === "before") {
        armed = false;
        throw new Error("simulated crash before upload");
      }
    };
    expect((await call("POST", STATE, { body: v2 })).status).toBe(500);
    expect(text(store, KEY)).toBe(v1);
    expect((await call("POST", STATE, { body: v2 })).status).toBe(200);
    expect(text(store, KEY)).toBe(v2);
    expect(await ver2.versions.list(KEY)).toHaveLength(2);
  });

  it("crash after the promote but before commit: busy within the lease, rolled forward after it", async () => {
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    const { call, store, ver2 } = makeBackend({ leaseMs: 60_000, now: () => new Date(now) });
    await call("POST", STATE, { body: v1 });
    let armed = true;
    store.fault = (op, key, phase) => {
      // The copy onto the live key landed but its response was lost.
      if (armed && op === "copy" && key === KEY && phase === "after") {
        armed = false;
        throw new Error("simulated lost response");
      }
    };
    expect((await call("POST", STATE, { body: v2 })).status).toBe(500);
    expect(text(store, KEY)).toBe(v2); // the promote did land

    // Within the lease the op may still be running: busy, retryable.
    const busy = await call("POST", STATE, { body: v2 });
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("2");

    // After the lease, recovery proves the outcome from storage and rolls the op forward.
    now += 61_000;
    expect((await call("POST", STATE, { body: v2 })).status).toBe(200);
    expect(text(store, KEY)).toBe(v2);
    const versions = await ver2.versions.list(KEY);
    expect(versions.map((v) => v.kind)).toEqual(expect.arrayContaining(["put"]));
    expect(await (await call("GET", STATE)).text()).toBe(v2);
  });

  it("a direct write racing the push: answers 503, then the retry adopts the foreign write and pushes", async () => {
    const { call, store, ver2 } = makeBackend();
    await call("POST", STATE, { body: v1 });
    let armed = true;
    store.fault = (op, key, phase) => {
      // Someone writes the live key directly between our inspection and our promote.
      if (armed && op === "copy" && key === KEY && phase === "before") {
        armed = false;
        store.putDirect(KEY, "foreign");
      }
    };
    const raced = await call("POST", STATE, { body: v2 });
    expect(raced.status).toBe(503);
    expect(text(store, KEY)).toBe("foreign"); // never clobbered

    expect((await call("POST", STATE, { body: v2 })).status).toBe(200);
    expect(text(store, KEY)).toBe(v2);
    const sources = (await ver2.versions.list(KEY)).map((v) => v.source);
    expect(sources).toContain("external"); // the foreign write is preserved in history
  });

  it("a delete whose response was lost: busy within the lease, settled from evidence after it", async () => {
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    const { call, store } = makeBackend({ leaseMs: 60_000, now: () => new Date(now) });
    await call("POST", STATE, { body: v1 });
    let armed = true;
    store.fault = (op, key, phase) => {
      if (armed && op === "delete" && key === KEY && phase === "after") {
        armed = false;
        throw new Error("simulated lost response");
      }
    };
    expect((await call("DELETE", STATE)).status).toBe(500);
    expect(store.objects.has(KEY)).toBe(false); // the delete landed
    expect((await call("GET", STATE)).status).toBe(404);

    // Never retried blindly: while the op may still be in flight the next write is told to wait.
    expect((await call("POST", STATE, { body: v2 })).status).toBe(503);

    // After the lease the live object's absence proves the delete landed, so recovery rolls it forward.
    now += 61_000;
    expect((await call("POST", STATE, { body: v2 })).status).toBe(200);
    expect(text(store, KEY)).toBe(v2);
  });

  it("a plain Ver2 client sees the same history the backend wrote", async () => {
    const { call, store } = makeBackend();
    await call("POST", STATE, { body: v1 });
    const other = createVer2({ store });
    const [latest] = await other.versions.list(KEY);
    expect(latest?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
