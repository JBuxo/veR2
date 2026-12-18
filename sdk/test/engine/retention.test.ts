import { describe, expect, it } from "vitest";
import { deleteUnreferenced, planPrune, trim, validatePolicy } from "../../src/engine/retention.js";
import { ConfigurationError } from "../../src/errors.js";
import { emptyManifest, type Manifest, type VersionRecord } from "../../src/meta/types.js";
import { KEY, setup } from "../helpers.js";

const put = (id: string, objectKey = `obj/${id}`, source: VersionRecord["source"] = "ver2"): VersionRecord => ({
  versionId: id,
  kind: "put",
  objectKey,
  sha256: "a".repeat(64),
  size: 1,
  etag: '"e"',
  source,
  createdAt: "2026-01-01T00:00:00.000Z",
});
const marker = (id: string): VersionRecord => ({ versionId: id, kind: "delete", source: "ver2", createdAt: "2026-01-01T00:00:00.000Z" });

function manifest(versions: VersionRecord[], extra: Partial<Manifest> = {}): Manifest {
  const last = [...versions].reverse().find((v) => v.kind === "put");
  return { ...emptyManifest("k"), versions, current: versions.at(-1)?.kind === "put" ? (last?.versionId ?? null) : null, ...extra };
}

describe("validatePolicy", () => {
  it("accepts a positive integer", () => {
    expect(validatePolicy({ keepLast: 1 })).toEqual({ keepLast: 1 });
    expect(validatePolicy({ keepLast: 100 })).toEqual({ keepLast: 100 });
  });

  it("rejects zero, negatives, fractions, NaN and infinity", () => {
    for (const keepLast of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validatePolicy({ keepLast }), String(keepLast)).toThrow(ConfigurationError);
    }
  });
});

describe("planPrune", () => {
  it("keeps the newest N records and drops the rest, preserving order", () => {
    const m = manifest([put("1"), put("2"), put("3"), put("4"), put("5")]);
    const plan = planPrune(m, { keepLast: 2 });
    expect(plan.kept.map((v) => v.versionId)).toEqual(["4", "5"]);
    expect(plan.dropped.map((v) => v.versionId)).toEqual(["1", "2", "3"]);
    expect(plan.orphans).toEqual(["obj/1", "obj/2", "obj/3"]);
  });

  it("drops nothing when history is not longer than N", () => {
    const m = manifest([put("1"), put("2")]);
    for (const keepLast of [2, 3, 100]) {
      const plan = planPrune(m, { keepLast });
      expect(plan.dropped).toEqual([]);
      expect(plan.orphans).toEqual([]);
    }
  });

  it("counts delete markers and external records like any other record", () => {
    const m = manifest([put("1"), put("2", "obj/2", "external"), marker("3"), put("4")]);
    const plan = planPrune(m, { keepLast: 2 });
    expect(plan.kept.map((v) => v.versionId)).toEqual(["3", "4"]);
    expect(plan.orphans).toEqual(["obj/1", "obj/2"]);
  });

  it("always keeps the current version even when it is old", () => {
    const m = manifest([put("1"), put("2"), put("3")], { current: "1" });
    const plan = planPrune(m, { keepLast: 1 });
    expect(plan.kept.map((v) => v.versionId)).toEqual(["1", "3"]);
    expect(plan.dropped.map((v) => v.versionId)).toEqual(["2"]);
  });

  it("does not orphan an object a kept record still shares (restore reuses the restored version's object)", () => {
    const restoredFromOne: VersionRecord = { ...put("4", "obj/1"), source: "restore", restoredFrom: "1" };
    const m = manifest([put("1"), put("2"), put("3"), restoredFromOne]);
    const plan = planPrune(m, { keepLast: 2 });
    expect(plan.dropped.map((v) => v.versionId)).toEqual(["1", "2"]);
    expect(plan.orphans).toEqual(["obj/2"]); // obj/1 is still the bytes of version 4
  });

  it("does not orphan the object of a pending operation", () => {
    const m = manifest([put("1"), put("2"), put("3")], {
      pending: { opId: "op", type: "restore", record: put("9", "obj/1"), expectedLiveEtag: null, startedAt: "2026-01-01T00:00:00.000Z" },
    });
    expect(planPrune(m, { keepLast: 1 }).orphans).toEqual(["obj/2"]);
  });

  it("lists each orphan once and skips delete markers (they own no object)", () => {
    const m = manifest([marker("1"), put("2", "obj/x"), put("3", "obj/x"), put("4")]);
    const plan = planPrune(m, { keepLast: 1 });
    expect(plan.orphans).toEqual(["obj/x"]);
  });
});

describe("trim", () => {
  it("is a no-op without a retention policy", () => {
    const t = setup();
    const m = manifest([put("1"), put("2"), put("3")]);
    expect(trim(t.ctx, m)).toEqual({ manifest: m, orphans: [] });
  });

  it("drops surplus records and reports their orphans when a policy is set", () => {
    const t = setup({ retention: { keepLast: 2 } });
    const m = manifest([put("1"), put("2"), put("3")]);
    const r = trim(t.ctx, m);
    expect(r.manifest.versions.map((v) => v.versionId)).toEqual(["2", "3"]);
    expect(r.orphans).toEqual(["obj/1"]);
  });

  it("returns the same manifest when nothing is over the limit", () => {
    const t = setup({ retention: { keepLast: 5 } });
    const m = manifest([put("1"), put("2")]);
    expect(trim(t.ctx, m).manifest).toBe(m);
  });
});

describe("deleteUnreferenced", () => {
  const own = (t: ReturnType<typeof setup>, id: string) => t.ctx.paths.versionKey(KEY, id);
  const write = (t: ReturnType<typeof setup>, m: Partial<Manifest>) => t.ctx.meta.write(KEY, { ...emptyManifest(KEY), ...m }, null);

  it("deletes unreferenced version objects and leaves referenced ones", async () => {
    const t = setup();
    const keep = own(t, "keep00000001");
    const drop = own(t, "drop00000001");
    await write(t, { versions: [put("kept", keep)], current: "kept" });
    t.store.putDirect(keep, "k");
    t.store.putDirect(drop, "d");
    const r = await deleteUnreferenced(t.ctx, KEY, [keep, drop]);
    expect(r).toEqual({ deleted: [drop], failed: [] });
    expect(t.store.objects.has(keep)).toBe(true);
    expect(t.store.objects.has(drop)).toBe(false);
  });

  it("never deletes the object of a pending operation", async () => {
    const t = setup();
    const obj = own(t, "pend00000001");
    t.store.putDirect(obj, "x");
    await write(t, { pending: { opId: "op", type: "put", record: put("p", obj), expectedLiveEtag: null, startedAt: "2026-01-01T00:00:00.000Z" } });
    expect(await deleteUnreferenced(t.ctx, KEY, [obj])).toEqual({ deleted: [], failed: [] });
    expect(t.store.objects.has(obj)).toBe(true);
  });

  it("refuses to delete an object that is not one of this key's version objects", async () => {
    const t = setup();
    await write(t, { versions: [put("1", own(t, "real00000001"))], current: "1" });
    t.store.putDirect("victim.txt", "precious");
    const r = await deleteUnreferenced(t.ctx, KEY, ["victim.txt"]);
    expect(r.deleted).toEqual([]);
    expect(r.failed).toEqual([{ objectKey: "victim.txt", reason: "not one of this key's version objects" }]);
    expect(t.store.objects.has("victim.txt")).toBe(true);
  });

  it("deletes nothing when the manifest is gone (it cannot prove anything is unreferenced)", async () => {
    const t = setup();
    const obj = own(t, "orph00000001");
    t.store.putDirect(obj, "x");
    expect(await deleteUnreferenced(t.ctx, KEY, [obj])).toEqual({ deleted: [], failed: [] });
    expect(t.store.objects.has(obj)).toBe(true);
  });

  it("reports a failed delete instead of throwing", async () => {
    const t = setup();
    await write(t, { versions: [put("1", own(t, "real00000001"))], current: "1" });
    const obj = own(t, "fail00000001");
    t.store.putDirect(obj, "x");
    t.store.fault = (op, key, phase) => {
      if (op === "delete" && key === obj && phase === "before") throw new Error("simulated outage");
    };
    const r = await deleteUnreferenced(t.ctx, KEY, [obj]);
    expect(r.deleted).toEqual([]);
    expect(r.failed).toEqual([{ objectKey: obj, reason: "simulated outage" }]);
  });

  it("reports every candidate as failed when the manifest cannot be read, and deletes nothing", async () => {
    const t = setup();
    const obj = own(t, "read00000001");
    t.store.putDirect(obj, "x");
    t.store.fault = (op, key, phase) => {
      if (op === "get" && key.startsWith(".ver2/m/") && phase === "before") throw new Error("manifest unavailable");
    };
    const r = await deleteUnreferenced(t.ctx, KEY, [obj]);
    expect(r.deleted).toEqual([]);
    expect(r.failed).toEqual([{ objectKey: obj, reason: "manifest unavailable" }]);
    expect(t.store.objects.has(obj)).toBe(true);
  });

  it("does nothing for an empty candidate list without touching storage", async () => {
    const t = setup();
    let calls = 0;
    t.store.fault = () => void calls++;
    expect(await deleteUnreferenced(t.ctx, KEY, [])).toEqual({ deleted: [], failed: [] });
    expect(calls).toBe(0);
  });
});
