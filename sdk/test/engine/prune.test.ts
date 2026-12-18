import { describe, expect, it } from "vitest";
import { prune } from "../../src/engine/prune.js";
import { put } from "../../src/engine/put.js";
import { restore } from "../../src/engine/restore.js";
import { download } from "../../src/engine/versions.js";
import { ConcurrencyConflictError, ConfigurationError, CorruptManifestError, InvalidKeyError, OperationIncompleteError } from "../../src/errors.js";
import { crashOn, KEY, MANIFEST_KEY, setup, text } from "../helpers.js";

async function putN(t: ReturnType<typeof setup>, n: number) {
  const results = [];
  for (let i = 1; i <= n; i++) results.push(await put(t.ctx, KEY, `v${i}`));
  return results;
}

const readManifest = (t: ReturnType<typeof setup>) => JSON.parse(new TextDecoder().decode(t.store.objects.get(MANIFEST_KEY)!.bytes));

/** Leave the key with an unsettled operation: the second manifest write (the commit) of this put fails. */
async function leavePending(t: ReturnType<typeof setup>) {
  crashOn(t.store, (op, key, phase) => op === "put" && key === MANIFEST_KEY && phase === "before", 2);
  await expect(put(t.ctx, KEY, "pending")).rejects.toBeInstanceOf(OperationIncompleteError);
  expect((await t.manifest())?.pending).not.toBeNull();
}

describe("prune", () => {
  it("drops all but the newest N records and deletes their objects", async () => {
    const t = setup();
    const v = await putN(t, 5);
    const r = await prune(t.ctx, KEY, { keepLast: 2 });
    expect(r.droppedVersionIds).toEqual([v[0]!.versionId, v[1]!.versionId, v[2]!.versionId]);
    expect(r.deletedObjects).toHaveLength(3);
    expect(r.failedObjects).toEqual([]);
    expect(r.dryRun).toBe(false);
    const m = await t.manifest();
    expect(m?.versions.map((x) => x.versionId)).toEqual([v[3]!.versionId, v[4]!.versionId]);
    expect(t.versionObjects()).toHaveLength(2);
    expect(t.live()).toBe("v5");
    expect(m?.current).toBe(v[4]!.versionId);
  });

  it("leaves the kept versions downloadable and the dropped ones gone", async () => {
    const t = setup();
    const v = await putN(t, 3);
    await prune(t.ctx, KEY, { keepLast: 1 });
    expect(await text((await download(t.ctx, KEY, v[2]!.versionId)).body)).toBe("v3");
    await expect(download(t.ctx, KEY, v[0]!.versionId)).rejects.toMatchObject({ code: "VERSION_NOT_FOUND" });
  });

  it("does nothing when history is already short enough", async () => {
    const t = setup();
    await putN(t, 2);
    const before = JSON.stringify(await t.manifest());
    const r = await prune(t.ctx, KEY, { keepLast: 5 });
    expect(r.droppedVersionIds).toEqual([]);
    expect(JSON.stringify(await t.manifest())).toBe(before);
  });

  it("does nothing for a key with no history", async () => {
    const t = setup();
    expect(await prune(t.ctx, KEY, { keepLast: 1 })).toMatchObject({ droppedVersionIds: [], deletedObjects: [], failedObjects: [] });
    expect(t.store.objects.size).toBe(0);
  });

  it("keeps the object a restore shares with an older version", async () => {
    const t = setup();
    const v = await putN(t, 3);
    const r1 = await restore(t.ctx, KEY, v[0]!.versionId); // record 4 reuses version 1's object
    const r = await prune(t.ctx, KEY, { keepLast: 2 });
    expect(r.droppedVersionIds).toEqual([v[0]!.versionId, v[1]!.versionId]);
    expect(r.deletedObjects).toHaveLength(1); // only version 2's object
    const m = await t.manifest();
    expect(m?.versions.map((x) => x.versionId)).toEqual([v[2]!.versionId, r1.versionId]);
    expect(t.store.objects.has(m!.versions[1]!.objectKey!)).toBe(true);
    expect(await text((await download(t.ctx, KEY, r1.versionId)).body)).toBe("v1");
  });

  it("reports what it would do on a dry run and changes nothing", async () => {
    const t = setup();
    const v = await putN(t, 4);
    const before = JSON.stringify(await t.manifest());
    const objectsBefore = t.versionObjects().length;
    const r = await prune(t.ctx, KEY, { keepLast: 1 }, { dryRun: true });
    expect(r.dryRun).toBe(true);
    expect(r.droppedVersionIds).toEqual([v[0]!.versionId, v[1]!.versionId, v[2]!.versionId]);
    expect(r.orphanObjects).toHaveLength(3);
    expect(r.deletedObjects).toEqual([]);
    expect(JSON.stringify(await t.manifest())).toBe(before);
    expect(t.versionObjects()).toHaveLength(objectsBefore);
  });

  it("a dry run never writes, even when an expired operation is pending (a real prune would recover it first)", async () => {
    const t = setup();
    await putN(t, 3);
    await leavePending(t);
    t.advance(120_000); // the lease has expired
    let writes = 0;
    t.store.fault = (op, _key, phase) => {
      if (phase === "before" && (op === "put" || op === "copy" || op === "delete")) writes++;
    };
    await prune(t.ctx, KEY, { keepLast: 1 }, { dryRun: true });
    expect(writes).toBe(0);
    expect((await t.manifest())?.pending).not.toBeNull();
  });

  it("refuses while another operation holds the key, and prunes after the lease expires", async () => {
    const t = setup();
    await putN(t, 3);
    await leavePending(t);
    await expect(prune(t.ctx, KEY, { keepLast: 1 })).rejects.toBeInstanceOf(ConcurrencyConflictError);
    t.advance(120_000);
    const r = await prune(t.ctx, KEY, { keepLast: 1 });
    expect(r.droppedVersionIds.length).toBeGreaterThan(0);
    expect((await t.manifest())?.pending).toBeNull();
  });

  it("crash before the manifest commit: nothing changes, and a retry succeeds", async () => {
    const t = setup();
    await putN(t, 4);
    const before = JSON.stringify(await t.manifest());
    const objectsBefore = t.versionObjects().length;
    crashOn(t.store, (op, key, phase) => op === "put" && key === MANIFEST_KEY && phase === "before");
    await expect(prune(t.ctx, KEY, { keepLast: 1 })).rejects.toThrow("simulated crash");
    expect(JSON.stringify(await t.manifest())).toBe(before);
    expect(t.versionObjects()).toHaveLength(objectsBefore);
    expect((await prune(t.ctx, KEY, { keepLast: 1 })).droppedVersionIds).toHaveLength(3);
  });

  it("crash after the manifest commit, before the deletes: history is correct and the orphans are reported", async () => {
    const t = setup();
    await putN(t, 4);
    t.store.fault = (op, key, phase) => {
      if (op === "delete" && key.startsWith(".ver2/o/") && phase === "before") throw new Error("simulated outage");
    };
    const r = await prune(t.ctx, KEY, { keepLast: 1 });
    expect(r.droppedVersionIds).toHaveLength(3);
    expect(r.deletedObjects).toEqual([]);
    expect(r.failedObjects).toHaveLength(3);
    expect(r.failedObjects[0]!.reason).toBe("simulated outage");
    expect((await t.manifest())?.versions).toHaveLength(1); // the commit stands
    expect(t.versionObjects()).toHaveLength(4); // the orphans remain, unreferenced
    expect(t.live()).toBe("v4");
  });

  it("a write landing between our read and our commit makes us start over on the fresh manifest", async () => {
    const t = setup();
    const v = await putN(t, 4);
    let injected = false;
    t.store.fault = (op, key, phase) => {
      if (injected || op !== "put" || key !== MANIFEST_KEY || phase !== "before") return;
      injected = true;
      // Another writer commits a fifth record first.
      const current = readManifest(t);
      const last = current.versions.at(-1);
      current.versions.push({ ...last, versionId: "late0001", objectKey: t.ctx.paths.versionKey(KEY, "late0001") });
      current.current = "late0001";
      t.store.putDirect(MANIFEST_KEY, JSON.stringify(current));
    };
    const r = await prune(t.ctx, KEY, { keepLast: 2 });
    expect(injected).toBe(true);
    // The second attempt saw five records: it dropped three, not two.
    expect(r.droppedVersionIds).toEqual([v[0]!.versionId, v[1]!.versionId, v[2]!.versionId]);
    expect((await t.manifest())?.versions.map((x) => x.versionId)).toEqual([v[3]!.versionId, "late0001"]);
  });

  it("gives up with a conflict if the manifest keeps changing", async () => {
    const t = setup();
    await putN(t, 4);
    let n = 0;
    t.store.fault = (op, key, phase) => {
      if (op !== "put" || key !== MANIFEST_KEY || phase !== "before") return;
      const current = readManifest(t);
      current.versions.push({ ...current.versions.at(-1), versionId: `x${++n}` });
      t.store.putDirect(MANIFEST_KEY, JSON.stringify(current));
    };
    await expect(prune(t.ctx, KEY, { keepLast: 1 })).rejects.toBeInstanceOf(ConcurrencyConflictError);
    expect(n).toBe(3); // bounded: three attempts, not forever
  });

  it("refuses a manifest that points a dropped record outside this key's history, and deletes nothing", async () => {
    const t = setup();
    await putN(t, 3);
    t.store.putDirect("victim.txt", "precious");
    const m = readManifest(t);
    m.versions[0].objectKey = "victim.txt";
    const hostile = JSON.stringify(m);
    t.store.putDirect(MANIFEST_KEY, hostile);
    await expect(prune(t.ctx, KEY, { keepLast: 1 })).rejects.toBeInstanceOf(CorruptManifestError);
    expect(t.store.objects.has("victim.txt")).toBe(true);
    expect(new TextDecoder().decode(t.store.objects.get(MANIFEST_KEY)!.bytes)).toBe(hostile); // untouched
  });

  it("validates the key and the policy before any I/O", async () => {
    const t = setup();
    let calls = 0;
    t.store.fault = () => void calls++;
    await expect(prune(t.ctx, ".ver2/m/x", { keepLast: 1 })).rejects.toBeInstanceOf(InvalidKeyError);
    await expect(prune(t.ctx, "a/../b", { keepLast: 1 })).rejects.toBeInstanceOf(InvalidKeyError);
    await expect(prune(t.ctx, KEY, { keepLast: 0 })).rejects.toBeInstanceOf(ConfigurationError);
    expect(calls).toBe(0);
  });
});
