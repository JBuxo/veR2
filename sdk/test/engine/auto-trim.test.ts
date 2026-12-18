import { describe, expect, it } from "vitest";
import { remove } from "../../src/engine/delete.js";
import { put } from "../../src/engine/put.js";
import { restore } from "../../src/engine/restore.js";
import { download } from "../../src/engine/versions.js";
import { StoreError } from "../../src/storage/types.js";
import { crashOn, KEY, MANIFEST_KEY, setup, text } from "../helpers.js";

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
    // keepLast 2: v1 is still here. Restoring it adds a record that shares v1's object and pushes v1's own record out.
    await restore(t.ctx, KEY, v1.versionId);
    const m = await t.manifest();
    expect(m?.versions.map((v) => v.source)).toEqual(["ver2", "restore"]);
    expect(t.live()).toBe("v1");
    expect(await text((await download(t.ctx, KEY)).body)).toBe("v1");
    expect(t.versionObjects()).toHaveLength(2); // v1's bytes survive through the restore record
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
    expect(t.versionObjects()).toHaveLength(2); // the orphan stays until a later cleanup
    expect(t.live()).toBe("v2");
  });

  it("never deletes an object the committed manifest still references when recovery settled the commit untrimmed", async () => {
    const t = setup({ retention: { keepLast: 1 } });
    await put(t.ctx, KEY, "v1");
    // The commit write of the next put fails with an answered error: the op is settled from evidence (rolled
    // forward) by recovery, whose commit does NOT apply the trim. The trim's computed orphan (v1's object) is
    // therefore still referenced by v1's record, and must survive.
    crashOn(t.store, (op, key, phase) => op === "put" && key === MANIFEST_KEY && phase === "before", 2, new StoreError("other", "simulated 500", 500));
    const r = await put(t.ctx, KEY, "v2");
    expect(r.size).toBe(2);
    const m = await t.manifest();
    expect(m?.versions).toHaveLength(2); // untrimmed: recovery committed it
    for (const v of m!.versions) expect(t.store.objects.has(v.objectKey!), v.versionId).toBe(true);
    expect(t.live()).toBe("v2");
  });
});
