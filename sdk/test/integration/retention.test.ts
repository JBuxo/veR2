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

    const before = await ver2.versions.list(key); // newest first
    const droppedObjects = before.slice(2).map((v) => v.objectKey!);
    expect(droppedObjects).toHaveLength(2);

    const r = await ver2.prune(key, { keepLast: 2 });
    expect(r.droppedVersionIds).toHaveLength(2);
    expect([...r.deletedObjects].sort()).toEqual([...droppedObjects].sort());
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

  it("reports a dry run without changing anything", async () => {
    const key = `${runPrefix}retention/dry.txt`;
    for (const body of ["a", "b", "c"]) await ver2.put(key, body);
    const r = await ver2.prune(key, { keepLast: 1 }, { dryRun: true });
    expect(r.dryRun).toBe(true);
    expect(r.droppedVersionIds).toHaveLength(2);
    expect(r.orphanObjects).toHaveLength(2);
    expect(await ver2.versions.list(key)).toHaveLength(3);
  });

  it("trims on commit when the client has a retention policy", async () => {
    const limited = createVer2({ store, namespace: `${runPrefix}.ver2`, retention: { keepLast: 2 } });
    const key = `${runPrefix}retention/auto.txt`;
    for (const body of ["a", "b", "c", "d"]) await limited.put(key, body);
    const versions = await limited.versions.list(key);
    expect(versions).toHaveLength(2);
    expect(await text((await store.get(key))!.body)).toBe("d");
    // The dropped versions' objects are gone, the kept ones are present.
    for (const v of versions) expect(await store.head(v.objectKey!)).not.toBeNull();
    const listed = await store.list(`${runPrefix}.ver2/o/`);
    expect(listed.keys.filter((k) => k.includes(`/${versions[0]!.versionId}`) || k.includes(`/${versions[1]!.versionId}`))).toHaveLength(2);
  });
});
