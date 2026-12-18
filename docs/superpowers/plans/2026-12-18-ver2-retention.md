# Retention (pruning) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bound the history of a key with a "keep the newest N records" rule: an explicit `prune`, a `retention` option that trims on every write for free, and `ver2 prune` in the CLI.

**Architecture:** Commit first, delete second. Pruning rewrites the manifest without the dropped records in one CAS write, then deletes the version objects that no remaining record references. A crash in between leaves unreferenced objects, never missing ones. Every object deletion re-reads the freshest manifest and refuses to delete anything still referenced. Spec: `docs/superpowers/specs/2026-12-18-ver2-retention.md` (issue #4).

**Tech Stack:** TypeScript (strict, ESM, `nodenext`), Vitest, `MemoryObjectStore` for unit tests, real R2 for one integration test. No new dependencies.

**Conventions (from `AGENTS.md`):** relative imports end in `.js`; TDD (failing test, watch it fail, implement, watch it pass); comments explain *why*; `sdk/src` imports no `node:*`; every new write path gets crash-path tests; Conventional Commits; `main` is protected, so work on a branch and open a PR.

---

## File Structure

```
sdk/src/engine/
  retention.ts     RetentionPolicy, validatePolicy, planPrune (pure), trim (for commits), deleteUnreferenced
  prune.ts         prune(ctx, key, policy, { dryRun }) and PruneResult
  context.ts       + optional `retention`
  put.ts           trim on commit, delete orphans after
  delete.ts        same
  restore.ts       same
sdk/src/client.ts  retention option; prune(), pruneAll()
sdk/src/index.ts   exports RetentionPolicy, PruneResult
sdk/test/
  helpers.ts       setup({ retention })
  engine/retention.test.ts   planPrune + deleteUnreferenced
  engine/prune.test.ts       prune: happy path, shared objects, dry run, crash paths, races, hostile manifest
  engine/auto-trim.test.ts   retention on put / delete / restore
  prune-client.test.ts       Ver2.prune / pruneAll / option validation
  integration/retention.test.ts   against real R2 (skips without credentials)
cli/src/           prune command, --keep / --all flags, usage text
cli/test/cli.test.ts
site/app/docs/     cli-reference (ver2 prune), configuration (retention), guarantees
```

**Safety rule used everywhere:** a version object is deleted only by `deleteUnreferenced`, which re-reads the manifest *at deletion time* and skips any object still referenced by a version record or by the pending operation. The earlier plan of "delete what we computed we orphaned" is not trusted, because a commit can be settled by recovery without the trim (`runClaimed`'s settled path), and then the computed orphans are still referenced.

---

### Task 1: The retention core (policy, plan, safe deletion)

**Files:**
- Create: `sdk/src/engine/retention.ts`
- Modify: `sdk/src/engine/context.ts`, `sdk/test/helpers.ts`
- Test: `sdk/test/engine/retention.test.ts`

- [x] **Step 0: Branch**

The spec and plans live on `docs/tf-backend-spec`, so branch from it:

```bash
git checkout docs/tf-backend-spec
git checkout -b feat/retention
```

- [x] **Step 1: Write the failing test**

`sdk/test/engine/retention.test.ts`:

```ts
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

  it("rejects zero, negatives, fractions and NaN", () => {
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
});

describe("deleteUnreferenced", () => {
  async function withManifest(versions: VersionRecord[]) {
    const t = setup();
    await t.ctx.meta.write(KEY, { ...emptyManifest(KEY), versions, current: versions.at(-1)?.versionId ?? null }, null);
    return t;
  }
  const own = (t: ReturnType<typeof setup>, id: string) => t.ctx.paths.versionKey(KEY, id);

  it("deletes unreferenced version objects and leaves referenced ones", async () => {
    const t = await withManifest([put("kept", "placeholder")]);
    const keep = own(t, "keep00000001");
    const drop = own(t, "drop00000001");
    // Re-point the manifest at the real object key so it is referenced.
    await t.ctx.meta.write(KEY, { ...emptyManifest(KEY), versions: [put("kept", keep)], current: "kept" }, (await t.ctx.meta.read(KEY))!.rev);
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
    await t.ctx.meta.write(
      KEY,
      { ...emptyManifest(KEY), pending: { opId: "op", type: "put", record: put("p", obj), expectedLiveEtag: null, startedAt: "2026-01-01T00:00:00.000Z" } },
      null,
    );
    expect(await deleteUnreferenced(t.ctx, KEY, [obj])).toEqual({ deleted: [], failed: [] });
    expect(t.store.objects.has(obj)).toBe(true);
  });

  it("refuses to delete an object that is not one of this key's version objects", async () => {
    const t = await withManifest([put("1", "placeholder")]);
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
    const t = await withManifest([put("1", "placeholder")]);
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
```

- [x] **Step 2: Add `retention` to the test helper**

In `sdk/test/helpers.ts`, change the imports and `setup`:

```ts
import type { RetentionPolicy } from "../src/engine/retention.js";
```

```ts
export function setup(options: { fault?: FaultHook; retention?: RetentionPolicy } = {}) {
  const store = new MemoryObjectStore({ fault: options.fault });
```

and add `retention: options.retention,` to the `ctx` object literal (after `newId`). (`MemoryObjectStore` takes `{ fault }` only, so pass that field, not the whole options object.)

- [x] **Step 3: Run it to see it fail**

Run: `npm test -w @ver2/sdk -- retention`
Expected: FAIL, `Failed to resolve import "../../src/engine/retention.js"`.

- [x] **Step 4: Add the context field**

In `sdk/src/engine/context.ts`, add the import and field:

```ts
import type { RetentionPolicy } from "./retention.js";
```

```ts
  /** When set, every commit also drops history beyond this policy. */
  retention?: RetentionPolicy;
```

- [x] **Step 5: Implement `retention.ts`**

`sdk/src/engine/retention.ts`:

```ts
import { ConfigurationError } from "../errors.js";
import type { Manifest, VersionRecord } from "../meta/types.js";
import type { EngineContext } from "./context.js";
import { isOwnVersionObject } from "./evidence.js";

export interface RetentionPolicy {
  /** Keep this many of the newest records (of any kind). An integer of at least 1. */
  keepLast: number;
}

export function validatePolicy(policy: RetentionPolicy): RetentionPolicy {
  if (!Number.isInteger(policy.keepLast) || policy.keepLast < 1) {
    throw new ConfigurationError(`retention.keepLast must be an integer of at least 1, got ${String(policy.keepLast)}`);
  }
  return policy;
}

export interface PrunePlan {
  kept: VersionRecord[];
  dropped: VersionRecord[];
  /** Version objects no kept record or pending operation references, each listed once. */
  orphans: string[];
}

/**
 * Decide what a policy drops. Pure: it only looks at the manifest.
 * Always kept: the `keepLast` newest records and the current version. An object is only an orphan when no kept
 * record and no pending operation uses it: a restore record shares the object of the version it restores.
 */
export function planPrune(manifest: Manifest, policy: RetentionPolicy): PrunePlan {
  const cutoff = manifest.versions.length - policy.keepLast;
  const kept: VersionRecord[] = [];
  const dropped: VersionRecord[] = [];
  manifest.versions.forEach((v, i) => (i >= cutoff || v.versionId === manifest.current ? kept : dropped).push(v));

  const referenced = new Set<string>();
  for (const v of kept) if (v.objectKey) referenced.add(v.objectKey);
  const pendingObject = manifest.pending?.record.objectKey;
  if (pendingObject) referenced.add(pendingObject);

  const orphans = [...new Set(dropped.flatMap((v) => (v.objectKey && !referenced.has(v.objectKey) ? [v.objectKey] : [])))];
  return { kept, dropped, orphans };
}

/** Apply the context's policy to a manifest about to be committed. A no-op when none is configured. */
export function trim(ctx: EngineContext, next: Manifest): { manifest: Manifest; orphans: string[] } {
  if (!ctx.retention) return { manifest: next, orphans: [] };
  const plan = planPrune(next, ctx.retention);
  if (plan.dropped.length === 0) return { manifest: next, orphans: [] };
  return { manifest: { ...next, versions: plan.kept }, orphans: plan.orphans };
}

export interface DeleteReport {
  deleted: string[];
  failed: { objectKey: string; reason: string }[];
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Delete version objects that the *current* manifest no longer references. It re-reads the manifest instead of
 * trusting the caller's plan: a commit can be settled by recovery without the trim, in which case a computed
 * orphan is still referenced. Never throws: pruning must not fail a write that already committed.
 * R2 ignores conditions on DELETE; that is safe here because these keys are fresh ULIDs nothing can reference again.
 */
export async function deleteUnreferenced(ctx: EngineContext, key: string, candidates: string[]): Promise<DeleteReport> {
  const report: DeleteReport = { deleted: [], failed: [] };
  if (candidates.length === 0) return report;

  let snap;
  try {
    snap = await ctx.meta.read(key);
  } catch (e) {
    report.failed = candidates.map((objectKey) => ({ objectKey, reason: message(e) }));
    return report;
  }
  if (!snap) return report; // no manifest, so nothing can be proven unreferenced

  const referenced = new Set<string>();
  for (const v of snap.manifest.versions) if (v.objectKey) referenced.add(v.objectKey);
  const pendingObject = snap.manifest.pending?.record.objectKey;
  if (pendingObject) referenced.add(pendingObject);

  for (const objectKey of candidates) {
    if (referenced.has(objectKey)) continue;
    // A corrupt or hostile manifest must not be able to make us delete arbitrary objects.
    if (!isOwnVersionObject(ctx, key, objectKey)) {
      report.failed.push({ objectKey, reason: "not one of this key's version objects" });
      continue;
    }
    try {
      await ctx.store.delete(objectKey);
      report.deleted.push(objectKey);
    } catch (e) {
      report.failed.push({ objectKey, reason: message(e) });
    }
  }
  return report;
}
```

- [x] **Step 6: Run it to see it pass**

Run: `npm test -w @ver2/sdk -- retention`
Expected: all tests in `retention.test.ts` pass.

Run: `npm run typecheck -w @ver2/sdk`
Expected: exit 0.

- [x] **Step 7: Commit**

```bash
git add sdk/src/engine/retention.ts sdk/src/engine/context.ts sdk/test/helpers.ts sdk/test/engine/retention.test.ts
git commit -m "feat(sdk): retention policy, prune planning and safe object deletion"
```

---

### Task 2: `prune`

**Files:**
- Create: `sdk/src/engine/prune.ts`
- Test: `sdk/test/engine/prune.test.ts`

- [x] **Step 1: Write the failing test**

`sdk/test/engine/prune.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { prune } from "../../src/engine/prune.js";
import { put } from "../../src/engine/put.js";
import { restore } from "../../src/engine/restore.js";
import { ConcurrencyConflictError, ConfigurationError, CorruptManifestError, InvalidKeyError, OperationIncompleteError } from "../../src/errors.js";
import { crashOn, KEY, MANIFEST_KEY, setup, text } from "../helpers.js";

async function putN(t: ReturnType<typeof setup>, n: number) {
  const results = [];
  for (let i = 1; i <= n; i++) results.push(await put(t.ctx, KEY, `v${i}`));
  return results;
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
    const { download } = await import("../../src/engine/versions.js");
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
    const shared = m!.versions[1]!.objectKey!;
    expect(t.store.objects.has(shared)).toBe(true);
    const { download } = await import("../../src/engine/versions.js");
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

  it("a dry run never writes, even when an expired operation is pending", async () => {
    const t = setup();
    await putN(t, 3);
    crashOn(t.store, (op, key, phase) => op === "put" && key === MANIFEST_KEY && phase === "before", 1);
    await expect(put(t.ctx, KEY, "v4")).rejects.toBeInstanceOf(OperationIncompleteError);
    t.advance(120_000); // the lease has expired: a real prune would recover first
    let writes = 0;
    t.store.fault = (op, _key, phase) => {
      if (phase === "before" && (op === "put" || op === "copy" || op === "delete")) writes++;
    };
    await prune(t.ctx, KEY, { keepLast: 1 }, { dryRun: true });
    expect(writes).toBe(0);
  });

  it("refuses while another operation holds the key, and prunes after the lease expires", async () => {
    const t = setup();
    await putN(t, 3);
    crashOn(t.store, (op, key, phase) => op === "put" && key === MANIFEST_KEY && phase === "before", 2);
    await expect(put(t.ctx, KEY, "v4")).rejects.toBeInstanceOf(OperationIncompleteError);
    await expect(prune(t.ctx, KEY, { keepLast: 1 })).rejects.toBeInstanceOf(ConcurrencyConflictError);
    t.advance(120_000);
    const r = await prune(t.ctx, KEY, { keepLast: 1 });
    expect(r.droppedVersionIds.length).toBeGreaterThan(0);
    expect((await t.manifest())?.pending).toBeNull();
  });

  it("crash before the manifest commit: nothing changes", async () => {
    const t = setup();
    await putN(t, 4);
    const before = JSON.stringify(await t.manifest());
    const objectsBefore = t.versionObjects().length;
    crashOn(t.store, (op, key, phase) => op === "put" && key === MANIFEST_KEY && phase === "before");
    await expect(prune(t.ctx, KEY, { keepLast: 1 })).rejects.toThrow("simulated crash");
    expect(JSON.stringify(await t.manifest())).toBe(before);
    expect(t.versionObjects()).toHaveLength(objectsBefore);
    // A retry succeeds.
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
      const current = JSON.parse(new TextDecoder().decode(t.store.objects.get(MANIFEST_KEY)!.bytes));
      const last = current.versions.at(-1);
      current.versions.push({ ...last, versionId: "late0001", objectKey: t.ctx.paths.versionKey(KEY, "late0001") });
      current.current = "late0001";
      t.store.putDirect(MANIFEST_KEY, JSON.stringify(current));
    };
    const r = await prune(t.ctx, KEY, { keepLast: 2 });
    expect(injected).toBe(true);
    // Second attempt saw five records: it dropped three, not two.
    expect(r.droppedVersionIds).toEqual([v[0]!.versionId, v[1]!.versionId, v[2]!.versionId]);
    expect((await t.manifest())?.versions.map((x) => x.versionId)).toEqual([v[3]!.versionId, "late0001"]);
  });

  it("gives up with a conflict if the manifest keeps changing", async () => {
    const t = setup();
    await putN(t, 4);
    t.store.fault = (op, key, phase) => {
      if (op !== "put" || key !== MANIFEST_KEY || phase !== "before") return;
      const current = JSON.parse(new TextDecoder().decode(t.store.objects.get(MANIFEST_KEY)!.bytes));
      current.versions.push({ ...current.versions.at(-1), versionId: `x${Math.random().toString(36).slice(2, 10)}` });
      t.store.putDirect(MANIFEST_KEY, JSON.stringify(current));
    };
    await expect(prune(t.ctx, KEY, { keepLast: 1 })).rejects.toBeInstanceOf(ConcurrencyConflictError);
  });

  it("refuses a manifest that points a dropped record outside this key's history, and deletes nothing", async () => {
    const t = setup();
    await putN(t, 3);
    t.store.putDirect("victim.txt", "precious");
    const m = JSON.parse(new TextDecoder().decode(t.store.objects.get(MANIFEST_KEY)!.bytes));
    m.versions[0].objectKey = "victim.txt";
    t.store.putDirect(MANIFEST_KEY, JSON.stringify(m));
    const before = JSON.stringify(m);
    await expect(prune(t.ctx, KEY, { keepLast: 1 })).rejects.toBeInstanceOf(CorruptManifestError);
    expect(t.store.objects.has("victim.txt")).toBe(true);
    expect(new TextDecoder().decode(t.store.objects.get(MANIFEST_KEY)!.bytes)).toBe(before);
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
```

The helpers `t.advance` and `t.versionObjects` already exist in `sdk/test/helpers.ts`.

- [x] **Step 2: Run it to see it fail**

Run: `npm test -w @ver2/sdk -- engine/prune`
Expected: FAIL, `Failed to resolve import "../../src/engine/prune.js"`.

- [x] **Step 3: Implement `prune.ts`**

`sdk/src/engine/prune.ts`:

```ts
import { ConcurrencyConflictError, CorruptManifestError } from "../errors.js";
import { canonicalKey } from "../keys.js";
import { loadForWrite } from "./claim.js";
import type { EngineContext } from "./context.js";
import { isOwnVersionObject } from "./evidence.js";
import { commit } from "./manifest.js";
import { deleteUnreferenced, planPrune, type RetentionPolicy, validatePolicy } from "./retention.js";

export interface PruneResult {
  key: string;
  dryRun: boolean;
  /** Records removed from the manifest (or that would be, on a dry run). */
  droppedVersionIds: string[];
  /** Version objects no remaining record uses: deleted after the commit, or just listed on a dry run. */
  orphanObjects: string[];
  deletedObjects: string[];
  /** Objects that are now unreferenced but could not be deleted; a later GC collects them. */
  failedObjects: { objectKey: string; reason: string }[];
}

const MAX_ATTEMPTS = 3;

/**
 * Drop history beyond `policy`. Commit first, delete second: the manifest write is the only step that changes
 * what veR2 believes, so a crash after it leaves unreferenced objects, never a record without its bytes.
 */
export async function prune(
  ctx: EngineContext,
  rawKey: string,
  policy: RetentionPolicy,
  options: { dryRun?: boolean } = {},
): Promise<PruneResult> {
  validatePolicy(policy);
  const key = canonicalKey(rawKey, ctx.policy);
  const dryRun = options.dryRun ?? false;

  if (dryRun) {
    // A real prune may recover an expired operation first; a dry run must not write anything.
    const snap = await ctx.meta.read(key);
    const plan = snap ? planPrune(snap.manifest, policy) : null;
    return {
      key,
      dryRun,
      droppedVersionIds: plan?.dropped.map((v) => v.versionId) ?? [],
      orphanObjects: plan?.orphans ?? [],
      deletedObjects: [],
      failedObjects: [],
    };
  }

  for (let attempt = 1; ; attempt++) {
    // Settles an expired pending op, and refuses (ConcurrencyConflict / OperationIncomplete) while one is live.
    const { manifest, rev } = await loadForWrite(ctx, key);
    const plan = planPrune(manifest, policy);
    const result: PruneResult = {
      key,
      dryRun,
      droppedVersionIds: plan.dropped.map((v) => v.versionId),
      orphanObjects: plan.orphans,
      deletedObjects: [],
      failedObjects: [],
    };
    if (plan.dropped.length === 0) return result;

    // A corrupt or hostile manifest must not be able to make us delete arbitrary objects: refuse before any change.
    for (const objectKey of plan.orphans) {
      if (!isOwnVersionObject(ctx, key, objectKey)) {
        throw new CorruptManifestError(key, `a version points outside this key's history: ${objectKey}`);
      }
    }

    try {
      await commit(ctx, key, { ...manifest, versions: plan.kept }, rev);
    } catch (e) {
      // Someone committed between our read and our write: plan again on what they left.
      if (e instanceof ConcurrencyConflictError && attempt < MAX_ATTEMPTS) continue;
      throw e;
    }
    const { deleted, failed } = await deleteUnreferenced(ctx, key, plan.orphans);
    return { ...result, deletedObjects: deleted, failedObjects: failed };
  }
}
```

- [x] **Step 4: Run it to see it pass**

Run: `npm test -w @ver2/sdk -- engine/prune`
Expected: all tests pass. If the "keeps changing" test fails because the loop retried fewer or more than expected, read `MAX_ATTEMPTS`: the third conflict is rethrown.

Note on the "dry run never writes" test: `crashOn(..., 1)` makes the first manifest write (the claim) throw, leaving no pending op, so that test cannot leave one. If it passes vacuously (no pending op, `writes` stays 0 for the wrong reason), change it to the working pattern from the "refuses while another operation holds the key" test (`nth = 2`, which fails the *commit* and leaves the claim pending) and keep the `advance(120_000)`. Verify by asserting `(await t.manifest())?.pending` is not null before the dry run.

- [x] **Step 5: Commit**

```bash
git add sdk/src/engine/prune.ts sdk/test/engine/prune.test.ts
git commit -m "feat(sdk): prune a key's history, committing the manifest before deleting objects"
```

---

### Task 3: Trim on commit (the `retention` option)

**Files:**
- Modify: `sdk/src/engine/put.ts`, `sdk/src/engine/delete.ts`, `sdk/src/engine/restore.ts`
- Test: `sdk/test/engine/auto-trim.test.ts`

- [x] **Step 1: Write the failing test**

`sdk/test/engine/auto-trim.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { remove } from "../../src/engine/delete.js";
import { put } from "../../src/engine/put.js";
import { restore } from "../../src/engine/restore.js";
import { download } from "../../src/engine/versions.js";
import { KEY, setup, text } from "../helpers.js";

describe("retention on commit", () => {
  it("keeps history at the limit as writes arrive, and deletes the dropped objects", async () => {
    const t = setup({ retention: { keepLast: 3 } });
    for (let i = 1; i <= 6; i++) await put(t.ctx, KEY, `v${i}`);
    const m = await t.manifest();
    expect(m?.versions).toHaveLength(3);
    expect(t.versionObjects()).toHaveLength(3);
    expect(t.live()).toBe("v6");
    expect(await text((await download(t.ctx, KEY)).body)).toBe("v6");
  });

  it("does not trim without a policy", async () => {
    const t = setup();
    for (let i = 1; i <= 6; i++) await put(t.ctx, KEY, `v${i}`);
    expect((await t.manifest())?.versions).toHaveLength(6);
  });

  it("trims in the same manifest write as the commit: no extra manifest writes", async () => {
    const withPolicy = setup({ retention: { keepLast: 2 } });
    const without = setup();
    const countManifestPuts = (t: ReturnType<typeof setup>) => {
      let n = 0;
      t.store.fault = (op, key, phase) => {
        if (op === "put" && key.startsWith(".ver2/m/") && phase === "before") n++;
      };
      return () => n;
    };
    const a = countManifestPuts(withPolicy);
    const b = countManifestPuts(without);
    for (let i = 1; i <= 5; i++) {
      await put(withPolicy.ctx, KEY, `v${i}`);
      await put(without.ctx, KEY, `v${i}`);
    }
    expect(a()).toBe(b());
  });

  it("counts delete markers toward the limit", async () => {
    const t = setup({ retention: { keepLast: 2 } });
    await put(t.ctx, KEY, "v1");
    await put(t.ctx, KEY, "v2");
    await remove(t.ctx, KEY);
    const m = await t.manifest();
    expect(m?.versions.map((v) => v.kind)).toEqual(["put", "delete"]);
    expect(t.versionObjects()).toHaveLength(1);
    expect(t.live()).toBeNull();
  });

  it("trims on restore and keeps the shared object of the restored version", async () => {
    const t = setup({ retention: { keepLast: 2 } });
    const v1 = await put(t.ctx, KEY, "v1");
    await put(t.ctx, KEY, "v2");
    // keepLast 2: v1 is still here. Restoring it adds a record that shares v1's object.
    await restore(t.ctx, KEY, v1.versionId);
    const m = await t.manifest();
    expect(m?.versions.map((v) => v.source)).toEqual(["ver2", "restore"]);
    expect(t.live()).toBe("v1");
    // v1's own record was dropped, but its bytes live on in the restore record.
    expect(await text((await download(t.ctx, KEY)).body)).toBe("v1");
    expect(t.versionObjects()).toHaveLength(2);
  });

  it("makes a dropped version impossible to restore", async () => {
    const t = setup({ retention: { keepLast: 2 } });
    const v1 = await put(t.ctx, KEY, "v1");
    await put(t.ctx, KEY, "v2");
    await put(t.ctx, KEY, "v3");
    await expect(restore(t.ctx, KEY, v1.versionId)).rejects.toMatchObject({ code: "VERSION_NOT_FOUND" });
  });

  it("a failing orphan delete never fails the write that triggered it", async () => {
    const t = setup({ retention: { keepLast: 1 } });
    await put(t.ctx, KEY, "v1");
    t.store.fault = (op, key, phase) => {
      if (op === "delete" && key.startsWith(".ver2/o/") && phase === "before") throw new Error("simulated outage");
    };
    const r = await put(t.ctx, KEY, "v2");
    expect(r.size).toBe(2);
    expect((await t.manifest())?.versions).toHaveLength(1); // trimmed in the commit
    expect(t.versionObjects()).toHaveLength(2); // the orphan stays until GC
    expect(t.live()).toBe("v2");
  });

  it("never deletes an object the committed manifest still references (recovery settled the commit without the trim)", async () => {
    // Crash after the promote but before the commit; recovery later rolls the op forward with the *untrimmed*
    // record list. Whatever the trim computed in the dead call must not delete objects that manifest still uses.
    const t = setup({ retention: { keepLast: 1 } });
    await put(t.ctx, KEY, "v1");
    let armed = true;
    t.store.fault = (op, key, phase) => {
      if (armed && op === "put" && key.startsWith(".ver2/m/") && phase === "before") {
        // The second manifest write of the next put is its commit; fail it with an answered error.
        armed = false;
      } else if (!armed && op === "put" && key.startsWith(".ver2/m/") && phase === "before") {
        armed = true;
        throw new Error("simulated lost commit");
      }
    };
    await put(t.ctx, KEY, "v2").catch(() => undefined);
    t.store.fault = undefined;
    t.advance(120_000);
    const m = await t.manifest();
    // Whatever state we are in, every record in the manifest must still have its object.
    for (const v of m?.versions ?? []) if (v.objectKey) expect(t.store.objects.has(v.objectKey), v.versionId).toBe(true);
  });
});
```

- [x] **Step 2: Run it to see it fail**

Run: `npm test -w @ver2/sdk -- auto-trim`
Expected: FAIL. `retention` has no effect yet (the first test sees 6 versions, not 3).

- [x] **Step 3: Wire it into `put.ts`**

In `sdk/src/engine/put.ts`, add the import:

```ts
import { deleteUnreferenced, trim } from "./retention.js";
```

Replace the `runClaimed` call's commit callback and add the cleanup. The block currently reads:

```ts
  const { liveEtag } = await runClaimed(
    ctx,
    key,
    { manifest, rev, op },
    async () => {
      assertLeaseHeld(ctx, key, op);
      return { liveEtag: await promote(ctx, key, objectKey, objectEtag, op.expectedLiveEtag) };
    },
    (r) => ({
      ...manifest,
      versions: [...manifest.versions, { ...record, etag: objectEtag }],
      current: versionId,
      liveEtag: r.liveEtag,
      pending: null,
    }),
    // Recovery verified the live object holds this version (same content), so it has an ETag.
    (s) => ({ liveEtag: s.liveEtag ?? objectEtag }),
  );
  return { key, versionId, sha256, size: bytes.byteLength, etag: liveEtag };
```

Change it to:

```ts
  let orphans: string[] = [];
  const { liveEtag } = await runClaimed(
    ctx,
    key,
    { manifest, rev, op },
    async () => {
      assertLeaseHeld(ctx, key, op);
      return { liveEtag: await promote(ctx, key, objectKey, objectEtag, op.expectedLiveEtag) };
    },
    (r) => {
      const trimmed = trim(ctx, {
        ...manifest,
        versions: [...manifest.versions, { ...record, etag: objectEtag }],
        current: versionId,
        liveEtag: r.liveEtag,
        pending: null,
      });
      orphans = trimmed.orphans;
      return trimmed.manifest;
    },
    // Recovery verified the live object holds this version (same content), so it has an ETag.
    (s) => ({ liveEtag: s.liveEtag ?? objectEtag }),
  );
  // Best-effort and re-verified against the committed manifest: it never fails a write that already committed.
  await deleteUnreferenced(ctx, key, orphans);
  return { key, versionId, sha256, size: bytes.byteLength, etag: liveEtag };
```

- [x] **Step 4: Wire it into `delete.ts`**

In `sdk/src/engine/delete.ts`, add `import { deleteUnreferenced, trim } from "./retention.js";` and change the `runClaimed` call at the end. It currently ends:

```ts
    () => ({ ...manifest, versions: [...manifest.versions, record], current: null, liveEtag: null, pending: null }),
    () => undefined,
  );
  return { key, versionId: record.versionId };
```

Change to:

```ts
    () => {
      const trimmed = trim(ctx, { ...manifest, versions: [...manifest.versions, record], current: null, liveEtag: null, pending: null });
      orphans = trimmed.orphans;
      return trimmed.manifest;
    },
    () => undefined,
  );
  await deleteUnreferenced(ctx, key, orphans);
  return { key, versionId: record.versionId };
```

and declare `let orphans: string[] = [];` immediately before that `await runClaimed(` call.

- [x] **Step 5: Wire it into `restore.ts`**

In `sdk/src/engine/restore.ts`, add `import { deleteUnreferenced, trim } from "./retention.js";`, declare `let orphans: string[] = [];` before the `runClaimed` call, and change its commit callback and the lines after it:

```ts
    (etag) => {
      const trimmed = trim(ctx, { ...manifest, versions: [...manifest.versions, record], current: record.versionId, liveEtag: etag, pending: null });
      orphans = trimmed.orphans;
      return trimmed.manifest;
    },
    (s) => s.liveEtag ?? objectEtag,
  );
  await deleteUnreferenced(ctx, key, orphans);
  return { key, versionId: record.versionId, sha256, size, etag: liveEtag };
```

(The `const liveEtag = await runClaimed(` line above is unchanged.)

- [x] **Step 6: Run the whole SDK suite**

Run: `npm test -w @ver2/sdk`
Expected: all tests pass, including the existing put/delete/restore/recover tests (no policy means `trim` is a no-op) and the integration tests if credentials are present.

Run: `npm run typecheck -w @ver2/sdk`
Expected: exit 0.

If the last auto-trim test ("never deletes an object the committed manifest still references") passes only vacuously, tighten it: assert at least one `.ver2/m/` write was actually failed by counting it. The invariant it guards is the one in `deleteUnreferenced`; Task 1's "never deletes the object of a pending operation" and the re-read behavior are the primary evidence.

- [x] **Step 7: Commit**

```bash
git add sdk/src/engine sdk/test/engine/auto-trim.test.ts
git commit -m "feat(sdk): trim history in the same manifest write that commits a put, delete or restore"
```

---

### Task 4: Public API (`prune`, `pruneAll`, `retention` option)

**Files:**
- Modify: `sdk/src/client.ts`, `sdk/src/index.ts`
- Test: `sdk/test/prune-client.test.ts`

- [x] **Step 1: Write the failing test**

`sdk/test/prune-client.test.ts`:

```ts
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
```

- [x] **Step 2: Run it to see it fail**

Run: `npm test -w @ver2/sdk -- prune-client`
Expected: FAIL (`ver2.prune is not a function`, and the `retention` option is ignored).

- [x] **Step 3: Extend the client**

In `sdk/src/client.ts`:

Add imports:

```ts
import { prune, type PruneResult } from "./engine/prune.js";
import { type RetentionPolicy, validatePolicy } from "./engine/retention.js";
```

(`ConfigurationError` is already importable from `./errors.js`; add it to the existing `./errors.js` import line: `import { ConcurrencyConflictError, ConfigurationError, StorageError, Ver2Error } from "./errors.js";`.)

Add to `Ver2Options`:

```ts
  /** Keep only the newest N history records per key, trimmed in the same write that commits. Off by default. */
  retention?: RetentionPolicy;
```

In the constructor, add to the `ctx` literal after `newId`:

```ts
      retention: options.retention ? validatePolicy(options.retention) : undefined,
```

Add the methods to the `Ver2` class, after `recoverAll`:

```ts
  /**
   * Drop history beyond `policy` (default: the client's `retention`). Pruned versions cannot be restored.
   * Use `{ dryRun: true }` to see what would go.
   */
  async prune(key: string, policy?: RetentionPolicy, options?: { dryRun?: boolean }): Promise<PruneResult> {
    const effective = policy ?? this.ctx.retention;
    if (!effective) throw new ConfigurationError("prune needs a policy: pass one, or set `retention` when creating the client");
    return guard(() => prune(this.ctx, key, effective, options));
  }

  /** Prune every versioned key; yields only the keys that had something to drop. */
  async *pruneAll(policy?: RetentionPolicy, options?: { dryRun?: boolean }): AsyncGenerator<PruneResult> {
    let cursor: string | undefined;
    do {
      const page = await this.list("", { cursor });
      for (const key of page.keys) {
        const result = await this.prune(key, policy, options);
        if (result.droppedVersionIds.length > 0) yield result;
      }
      cursor = page.cursor;
    } while (cursor);
  }
```

In `sdk/src/index.ts`, add:

```ts
export type { PruneResult } from "./engine/prune.js";
export type { RetentionPolicy } from "./engine/retention.js";
```

- [x] **Step 4: Run it to see it pass**

Run: `npm test -w @ver2/sdk`
Expected: all pass.

Run: `npm run typecheck -w @ver2/sdk` and `npm run build -w @ver2/sdk`
Expected: both exit 0.

- [x] **Step 5: Commit**

```bash
git add sdk/src sdk/test/prune-client.test.ts
git commit -m "feat(sdk): prune, pruneAll and a retention option on createVer2"
```

---

### Task 5: `ver2 prune` in the CLI

**Files:**
- Modify: `cli/src/main.ts`, `cli/src/commands.ts`, `cli/src/types.ts`
- Test: `cli/test/cli.test.ts`

- [x] **Step 1: Write the failing tests**

Append inside the `describe("ver2 CLI", ...)` block of `cli/test/cli.test.ts` (before its closing `});`):

```ts
  describe("prune", () => {
    async function threeVersions(h: ReturnType<typeof harness>) {
      for (const f of ["a.txt", "b.txt", "a.txt"]) expect(await h.run("put", "doc.txt", f)).toBe(EXIT.ok);
    }

    it("drops all but the newest N versions", async () => {
      const h = harness();
      await threeVersions(h);
      h.out.length = 0;
      expect(await h.run("prune", "doc.txt", "--keep", "1")).toBe(EXIT.ok);
      expect(h.out.join("\n")).toContain("doc.txt: dropped 2 version(s), deleted 2 object(s)");
      h.out.length = 0;
      await h.run("versions", "doc.txt");
      expect(h.out.join("\n").trim().split("\n")).toHaveLength(1);
    });

    it("reports a dry run without changing anything", async () => {
      const h = harness();
      await threeVersions(h);
      h.out.length = 0;
      expect(await h.run("prune", "doc.txt", "--keep", "1", "--dry-run")).toBe(EXIT.ok);
      expect(h.out.join("\n")).toContain("would drop 2 version(s), delete 2 object(s)");
      h.out.length = 0;
      await h.run("versions", "doc.txt");
      expect(h.out.join("\n").trim().split("\n")).toHaveLength(3);
    });

    it("prunes every key with --all", async () => {
      const h = harness();
      await threeVersions(h);
      await h.run("put", "other.txt", "a.txt");
      h.out.length = 0;
      expect(await h.run("prune", "--all", "--keep", "1")).toBe(EXIT.ok);
      expect(h.out.join("\n")).toContain("doc.txt: dropped 2");
      expect(h.out.join("\n")).not.toContain("other.txt");
    });

    it("says so when there is nothing to prune", async () => {
      const h = harness();
      await h.run("put", "doc.txt", "a.txt");
      h.out.length = 0;
      expect(await h.run("prune", "doc.txt", "--keep", "5")).toBe(EXIT.ok);
      expect(h.out.join("\n")).toBe("nothing to prune");
    });

    it("prints JSON with --json", async () => {
      const h = harness();
      await threeVersions(h);
      h.out.length = 0;
      expect(await h.run("prune", "doc.txt", "--keep", "2", "--json")).toBe(EXIT.ok);
      const parsed = JSON.parse(h.out.join(""));
      expect(parsed.results[0]).toMatchObject({ key: "doc.txt", dryRun: false });
      expect(parsed.results[0].droppedVersionIds).toHaveLength(1);
    });

    it("is a usage error without --keep, with a bad --keep, or with both a key and --all", async () => {
      const h = harness();
      await h.run("put", "doc.txt", "a.txt");
      expect(await h.run("prune", "doc.txt")).toBe(EXIT.usage);
      for (const keep of ["0", "-1", "1.5", "abc"]) expect(await h.run("prune", "doc.txt", "--keep", keep), keep).toBe(EXIT.usage);
      expect(await h.run("prune", "doc.txt", "--all", "--keep", "1")).toBe(EXIT.usage);
      expect(await h.run("prune", "--keep", "1")).toBe(EXIT.usage);
    });

    it("exits 1 and lists the objects when some deletes fail", async () => {
      const h = harness();
      await threeVersions(h);
      h.store.fault = (op, key, phase) => {
        if (op === "delete" && key.startsWith(".ver2/o/") && phase === "before") throw new Error("simulated outage");
      };
      h.out.length = 0;
      expect(await h.run("prune", "doc.txt", "--keep", "1")).toBe(EXIT.error);
      expect(h.out.join("\n")).toContain("could not delete");
    });
  });
```

- [x] **Step 2: Run them to see them fail**

Run: `npm test -w @ver2/cli -- cli`
Expected: the new tests FAIL (`Unknown command "prune"`; `--keep` is an unknown option).

- [x] **Step 3: Add the flags and usage text**

In `cli/src/types.ts`, add to `Flags`:

```ts
  keep?: string;
  all?: boolean;
```

In `cli/src/main.ts`:

Add to the `USAGE` command list, after the `reconcile` line:

```
  prune <key>                 Drop all but the newest --keep <n> versions (--all: every key)
```

and to the options list, after `--accept-live`:

```
  --keep <n>                  prune: how many of the newest versions to keep
  --all                       prune: every versioned key instead of one
```

and change the `--dry-run` line to `--dry-run                   reconcile, prune: report without changing anything`.

Add to the `parseArgs` `options`:

```ts
        keep: { type: "string" },
        all: { type: "boolean" },
```

- [x] **Step 4: Add the command**

In `cli/src/commands.ts`, change the first import to `import type { PruneResult, RecoveryResult, Ver2, VersionRecord } from "@ver2/sdk";`, add after `formatRecovery`:

```ts
const PRUNE_USAGE = "prune <key> --keep <n> [--dry-run]  |  prune --all --keep <n> [--dry-run]";

function formatPrune(r: PruneResult): string {
  const lines = [
    r.dryRun
      ? `${r.key}: would drop ${r.droppedVersionIds.length} version(s), delete ${r.orphanObjects.length} object(s)`
      : `${r.key}: dropped ${r.droppedVersionIds.length} version(s), deleted ${r.deletedObjects.length} object(s)`,
  ];
  for (const f of r.failedObjects) lines.push(`  could not delete ${f.objectKey}: ${f.reason}`);
  return lines.join("\n");
}
```

and add this handler to `COMMANDS` after `reconcile`:

```ts
  async prune({ args, flags, client, out }) {
    const keep = Number(flags.keep);
    if (flags.keep === undefined || !Number.isInteger(keep) || keep < 1) throw new UsageError(`usage: ver2 ${PRUNE_USAGE} (--keep is an integer of at least 1)`);
    // Exactly one of: a key, or --all.
    if (Boolean(flags.all) === args.length > 0) throw new UsageError(`usage: ver2 ${PRUNE_USAGE}`);
    const policy = { keepLast: keep };
    const options = { dryRun: flags["dry-run"] ?? false };
    const results: PruneResult[] = [];
    if (flags.all) {
      for await (const r of client.pruneAll(policy, options)) results.push(r);
    } else {
      const r = await client.prune(args[0] as string, policy, options);
      if (r.droppedVersionIds.length > 0) results.push(r);
    }
    out.result({ results }, results.length ? results.map(formatPrune).join("\n") : "nothing to prune");
    return results.some((r) => r.failedObjects.length > 0) ? EXIT.error : EXIT.ok;
  },
```

- [x] **Step 5: Run it to see it pass**

Run: `npm test -w @ver2/cli`
Expected: all pass.

Run: `npm run typecheck -w @ver2/cli` and `npm run build -w @ver2/cli`
Expected: both exit 0.

- [x] **Step 6: Commit**

```bash
git add cli
git commit -m "feat(cli): ver2 prune keeps only the newest N versions"
```

---

### Task 6: Documentation

The site has drift tests: the CLI reference must mention every command, so the docs change is required, not optional.

**Files:**
- Modify: `site/app/docs/cli-reference/page.mdx`, `site/app/docs/configuration/page.mdx`, `site/app/docs/guarantees/page.mdx`, `README.md`, `docs/superpowers/specs/2026-12-18-ver2-retention.md`

- [x] **Step 1: CLI reference**

In `site/app/docs/cli-reference/page.mdx`, add before `## Global options`:

````mdx
## prune

```bash
ver2 prune <key> --keep <n> [--dry-run]
ver2 prune --all --keep <n> [--dry-run]
```

Drops history beyond the newest `<n>` records of `<key>` (or of every versioned key with `--all`). The current version is always kept, and so is any object a kept record still uses (a restore shares the object of the version it restores). Pruned versions can no longer be listed, downloaded or restored, so try `--dry-run` first: it reports what would go and changes nothing.

The manifest is rewritten first and the unreferenced version objects are deleted afterwards. If a delete fails, the history is already correct; the object is listed in the output and `prune` exits with code 1. Prints `nothing to prune` when no key has more than `<n>` records.
````

and add to the Global options table nothing new, but add these rows to whichever options table exists for command flags (the page currently documents `--dry-run` for `reconcile` inline); append to the `reconcile` paragraph no change. Add a short options table under `## prune`:

```mdx
| Option | Effect |
|---|---|
| `--keep <n>` | Required. An integer of at least 1 |
| `--all` | Prune every versioned key instead of one |
| `--dry-run` | Report without changing anything |
```

- [x] **Step 2: Configuration**

In `site/app/docs/configuration/page.mdx`, add a row after the `leaseMs` row of the options table:

```mdx
| `retention` | off | `{ keepLast: n }`: keep only the newest `n` history records per key, trimmed in the same write that commits (no extra requests). See [`ver2 prune`](/docs/cli-reference/#prune) to apply a limit to existing history |
```

- [x] **Step 3: Guarantees**

In `site/app/docs/guarantees/page.mdx`, replace the sentence `Retention and pruning are planned.` (end of the "History lives in one manifest per key" bullet) with:

```
Set `retention: { keepLast: n }` (or run `ver2 prune`) to cap it. Pruned versions are gone for good, and a history cut short by `keepLast` cannot be restored from.
```

- [x] **Step 4: README and spec**

In `README.md`, in the line listing planned features, change `(retention, audit, policies)` to `(audit, policies)` and add `ver2 prune` / `retention` to the CLI feature mention only if a features list for the CLI exists; if none does, leave the rest unchanged.

In `docs/superpowers/specs/2026-12-18-ver2-retention.md`, under "Surface", add `ver2.pruneAll(policy?, { dryRun })` to the SDK row, and add this paragraph after "Algorithm":

```
**Orphan deletion re-reads the manifest.** Step 6 does not trust the plan from step 4: it re-reads the manifest and skips every object a record or the pending operation still references. Without this, a commit that recovery settled without the trim would leave the plan's "orphans" referenced, and deleting them would lose data.
```

- [x] **Step 5: Run the site tests**

Run: `npm test -w @ver2/site`
Expected: all pass (the drift test finds `ver2 prune` in the CLI reference).

Run: `npm run typecheck -w @ver2/site`
Expected: exit 0.

- [x] **Step 6: Commit**

```bash
git add site README.md docs
git commit -m "docs: document retention and ver2 prune"
```

---

### Task 7: Real R2

**Files:**
- Test: `sdk/test/integration/retention.test.ts`

- [x] **Step 1: Write the test**

`sdk/test/integration/retention.test.ts`:

```ts
import { afterAll, describe, expect, it } from "vitest";
import { createVer2, type Ver2 } from "../../src/index.js";
import type { S3ObjectStore } from "../../src/storage/s3.js";
import { cleanup, hasR2, makeS3Store, runPrefix } from "./env.js";

const text = (s: ReadableStream<Uint8Array>) => new Response(s).text();

describe.skipIf(!hasR2)("retention against R2", () => {
  const store = hasR2 ? makeS3Store() : (undefined as unknown as S3ObjectStore);
  // Namespace inside the run prefix so cleanup removes everything this run wrote.
  const ver2 = hasR2 ? createVer2({ store, namespace: `${runPrefix}.ver2` }) : (undefined as unknown as Ver2);
  afterAll(() => cleanup(store, runPrefix), 120_000);

  it("prunes history and deletes the dropped version objects", async () => {
    const key = `${runPrefix}retention/doc.txt`;
    const versions = [];
    for (const body of ["one", "two", "three", "four"]) versions.push(await ver2.put(key, body));

    const before = await ver2.versions.list(key);
    const droppedObjects = before.slice(2).map((v) => v.objectKey!); // newest first: the two oldest

    const r = await ver2.prune(key, { keepLast: 2 });
    expect(r.droppedVersionIds).toHaveLength(2);
    expect(r.deletedObjects.sort()).toEqual(droppedObjects.sort());
    expect(r.failedObjects).toEqual([]);

    for (const objectKey of droppedObjects) expect(await store.head(objectKey)).toBeNull();
    const after = await ver2.versions.list(key);
    expect(after.map((v) => v.versionId)).toEqual([versions[3]!.versionId, versions[2]!.versionId]);
    expect(await text((await ver2.versions.download(key, versions[2]!.versionId)).body)).toBe("three");
    expect(await text((await store.get(key))!.body)).toBe("four");
  });

  it("keeps the object a restore shares with an older version", async () => {
    const key = `${runPrefix}retention/shared.txt`;
    const v1 = await ver2.put(key, "first");
    await ver2.put(key, "second");
    await ver2.put(key, "third");
    const restored = await ver2.versions.restore(key, v1.versionId); // shares version 1's object
    const r = await ver2.prune(key, { keepLast: 2 });
    expect(r.droppedVersionIds).toHaveLength(2);
    expect(await text((await ver2.versions.download(key, restored.versionId)).body)).toBe("first");
    expect(await text((await store.get(key))!.body)).toBe("first");
  });

  it("trims on commit when the client has a retention policy", async () => {
    const limited = createVer2({ store, namespace: `${runPrefix}.ver2`, retention: { keepLast: 2 } });
    const key = `${runPrefix}retention/auto.txt`;
    for (const body of ["a", "b", "c", "d"]) await limited.put(key, body);
    expect(await limited.versions.list(key)).toHaveLength(2);
    expect(await text((await store.get(key))!.body)).toBe("d");
  });
});
```

- [x] **Step 2: Run it against R2**

Run: `npm test -w @ver2/sdk -- integration`
Expected: all integration tests pass, including the three new ones. Without credentials they skip; in that case say so in the PR description instead of claiming they passed.

- [x] **Step 3: Commit**

```bash
git add sdk/test/integration/retention.test.ts
git commit -m "test(sdk): retention against real R2"
```

---

### Task 8: Final verification

- [x] **Step 1: Everything**

Run: `npm test`, then `npm run typecheck`, then `npm run build -w @ver2/sdk -w @ver2/cli`.
Expected: all green. (The site's own `next build` currently stops on a Next.js security advisory unrelated to this work; do not count it as a retention failure, and say so.)

- [x] **Step 2: A real end-to-end with the built CLI against R2**

Using a dedicated prefix and the built CLI (`node --env-file=.env.local cli/dist/index.js`):

```bash
for f in one two three four; do echo $f > /tmp/$f.txt; node --env-file=.env.local cli/dist/index.js put ver2-it/retention-e2e/doc.txt /tmp/$f.txt; done
node --env-file=.env.local cli/dist/index.js prune ver2-it/retention-e2e/doc.txt --keep 2 --dry-run
node --env-file=.env.local cli/dist/index.js prune ver2-it/retention-e2e/doc.txt --keep 2
node --env-file=.env.local cli/dist/index.js versions ver2-it/retention-e2e/doc.txt
```

Expected: the dry run reports 2 versions and 2 objects and changes nothing; the real run reports the same as dropped/deleted; `versions` lists 2. Then delete everything under `ver2-it/retention-e2e/` and the matching `.ver2/` entries from the test bucket.

- [x] **Step 3: Check nothing sensitive is staged**

Run: `git status --short` and `git diff --name-only main...HEAD`
Expected: no `.env*`, no `testbench/` output, no bucket names.

- [x] **Step 4: Push and open the PR**

Only after the owner has reviewed the spec PR (this branch carries the spec and plan commits from `docs/tf-backend-spec`):

```bash
git push -u origin feat/retention
gh pr create --base main --title "feat: retention — prune old versions (closes #4)" --body "$(cat <<'EOF'
## Summary
- `Ver2.prune`, `pruneAll` and a `retention: { keepLast }` option; `ver2 prune <key> --keep N [--all] [--dry-run]`.
- Commit first, delete second: the manifest is rewritten without the dropped records, then unreferenced version objects are deleted. Every deletion re-reads the manifest and skips anything still referenced.
- With `retention` set, the trim rides the same manifest write that commits a put/delete/restore: no extra requests.
- Spec: `docs/superpowers/specs/2026-12-18-ver2-retention.md`. Closes #4.

## Test plan
- `npm test` and `npm run typecheck` (paste the output).
- R2 integration tests: state whether they were run.
- Manual: built CLI prune against a test bucket.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)"
```

---

## Implementation notes (done 2026-12-18)

Where the code differs from the plan above:

- `sdk/test/engine/retention.test.ts`: the `deleteUnreferenced` tests write the manifest directly with the real object keys instead of the plan's placeholder-then-rewrite dance.
- `sdk/test/engine/prune.test.ts`: the dry-run test leaves a real pending op (the second manifest write fails) and asserts it is still pending, instead of the plan's `nth = 1` version that could not leave one.
- `sdk/test/engine/auto-trim.test.ts`: the "recovery settled the commit untrimmed" test fails the commit write with an answered `StoreError` (status 500), which is what makes `runClaimed` settle through recovery. It was mutation-checked: replacing `deleteUnreferenced` with a plain delete of the computed orphans makes it fail (the still-referenced object of version 1 is deleted).
- CLI tests append inside the existing `describe` block of `cli/test/cli.test.ts`.
- Verification: `npm test` (sdk 340 incl. R2 integration, cli 18, site 7), `npm run typecheck`, and `npm run build -w @ver2/sdk -w @ver2/cli` all pass. The built CLI was run against a real R2 bucket (dry run, prune, `--all`, usage error) and the bucket was emptied afterwards. The site's `next build` is not part of this: it stops on a Next.js security advisory unrelated to this work.
- Not done here: `TF_BACKEND_KEEP_LAST` for `@ver2/tf-backend` (that package lives on `feat/tf-backend`); age-based retention; GC of objects left by a failed delete (Phase 5).

## Self-Review

**Spec coverage**

| Spec section | Task |
|---|---|
| Policy (`keepLast`, validation, always-kept set) | 1 |
| Shared objects | 1 (`planPrune`), 2, 3 (restore), 7 |
| Algorithm: pending handling, dry run, own-object check, CAS retry, delete after commit | 2 |
| Orphan deletion re-reads the manifest | 1 (`deleteUnreferenced`), added to the spec in Task 6 |
| Races: concurrent put, concurrent restore, crash before/after commit | 2, 3 |
| Auto-pruning on commit, no extra manifest write, best-effort deletes | 3 |
| Surface: SDK, CLI | 4, 5 |
| `@ver2/tf-backend` `TF_BACKEND_KEEP_LAST` | Not in this plan: the backend is a separate branch; add a one-line option mapping (`retention`) there once both are merged |
| Testing list | 1-3, 5, 7 |

**Placeholder scan:** none. Task 2 step 4 and Task 3 step 6 each describe a conditional (a test that might pass vacuously) and give the exact corrective action.

**Type consistency:** `RetentionPolicy { keepLast }`, `planPrune(manifest, policy) → { kept, dropped, orphans }`, `trim(ctx, manifest) → { manifest, orphans }`, `deleteUnreferenced(ctx, key, candidates) → { deleted, failed }`, `PruneResult { key, dryRun, droppedVersionIds, orphanObjects, deletedObjects, failedObjects }`, `prune(ctx, key, policy, { dryRun })`, `Ver2.prune(key, policy?, options?)`, `Ver2.pruneAll(policy?, options?)`. The CLI reads `droppedVersionIds`, `orphanObjects`, `deletedObjects` and `failedObjects` with those names.

**Known risks:** (1) the "never deletes a still-referenced object" auto-trim test depends on fault-injection timing and may pass vacuously; `deleteUnreferenced`'s own unit tests are the primary evidence. (2) The site's `next build` is blocked by an unrelated advisory, so docs are verified by the drift tests and typecheck, not a browser.
