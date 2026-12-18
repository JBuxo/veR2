import { describe, expect, it } from "vitest";
import { ConfigurationError, createVer2 } from "../src/index.js";
import { MemoryObjectStore } from "../src/storage/memory.js";

describe("Ver2 retention", () => {
  it("prunes with an explicit policy", async () => {
    const ver2 = createVer2({ store: new MemoryObjectStore() });
    for (let i = 1; i <= 4; i++) await ver2.put("a.txt", `v${i}`);
    const r = await ver2.prune("a.txt", { keepLast: 2 });
    expect(r.droppedVersionIds).toHaveLength(2);
    expect(await ver2.versions.list("a.txt")).toHaveLength(2);
  });

  it("falls back to the retention option", async () => {
    const store = new MemoryObjectStore();
    const loose = createVer2({ store });
    for (let i = 1; i <= 4; i++) await loose.put("a.txt", `v${i}`);
    const ver2 = createVer2({ store, retention: { keepLast: 1 } });
    expect((await ver2.prune("a.txt")).droppedVersionIds).toHaveLength(3);
  });

  it("asks for a policy when none is given or configured", async () => {
    const ver2 = createVer2({ store: new MemoryObjectStore() });
    await expect(ver2.prune("a.txt")).rejects.toBeInstanceOf(ConfigurationError);
  });

  it("rejects an invalid retention option when the client is created", () => {
    expect(() => createVer2({ store: new MemoryObjectStore(), retention: { keepLast: 0 } })).toThrow(ConfigurationError);
  });

  it("keeps history at the limit when retention is configured", async () => {
    const ver2 = createVer2({ store: new MemoryObjectStore(), retention: { keepLast: 2 } });
    for (let i = 1; i <= 5; i++) await ver2.put("a.txt", `v${i}`);
    expect(await ver2.versions.list("a.txt")).toHaveLength(2);
  });

  it("pruneAll visits every key and yields only those that changed", async () => {
    const ver2 = createVer2({ store: new MemoryObjectStore() });
    for (let i = 1; i <= 3; i++) await ver2.put("long.txt", `v${i}`);
    await ver2.put("short.txt", "x");
    const results = [];
    for await (const r of ver2.pruneAll({ keepLast: 1 })) results.push(r);
    expect(results.map((r) => r.key)).toEqual(["long.txt"]);
    expect(results[0]!.droppedVersionIds).toHaveLength(2);
  });

  it("pruneAll on a dry run reports without changing anything", async () => {
    const ver2 = createVer2({ store: new MemoryObjectStore() });
    for (let i = 1; i <= 3; i++) await ver2.put("long.txt", `v${i}`);
    const results = [];
    for await (const r of ver2.pruneAll({ keepLast: 1 }, { dryRun: true })) results.push(r);
    expect(results).toHaveLength(1);
    expect(await ver2.versions.list("long.txt")).toHaveLength(3);
  });

  it("maps storage failures to public errors like every other method", async () => {
    const store = new MemoryObjectStore();
    const ver2 = createVer2({ store });
    for (let i = 1; i <= 3; i++) await ver2.put("a.txt", `v${i}`);
    store.fault = (op, key, phase) => {
      if (op === "put" && key.startsWith(".ver2/m/") && phase === "before") throw new Error("boom");
    };
    await expect(ver2.prune("a.txt", { keepLast: 1 })).rejects.toMatchObject({ code: "STORAGE_ERROR" });
  });
});
