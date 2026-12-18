import { describe, expect, it } from "vitest";
import { lockInfo, makeBackend } from "./helpers.js";

const STATE = "/states/prod";
const KEY = "tfstate/prod";
const v1 = JSON.stringify({ version: 4, serial: 1, resources: [] });
const v2 = JSON.stringify({ version: 4, serial: 2, resources: [] });

describe("GET", () => {
  it("is 404 before the first write, which Terraform treats as empty state", async () => {
    const { call } = makeBackend();
    expect((await call("GET", STATE)).status).toBe(404);
  });

  it("returns the live bytes", async () => {
    const { call } = makeBackend();
    await call("POST", STATE, { body: v1 });
    const res = await call("GET", STATE);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(v1);
  });

  it("reads the live object, so a direct write is visible at once", async () => {
    const { call, store } = makeBackend();
    await call("POST", STATE, { body: v1 });
    store.putDirect(KEY, v2);
    expect(await (await call("GET", STATE)).text()).toBe(v2);
  });
});

describe("POST", () => {
  it("stores state at <prefix><name> as a veR2 version", async () => {
    const { call, ver2, store } = makeBackend();
    expect((await call("POST", STATE, { body: v1 })).status).toBe(200);
    expect(new TextDecoder().decode(store.objects.get(KEY)?.bytes)).toBe(v1);
    const versions = await ver2.versions.list(KEY);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ kind: "put", source: "ver2" });
  });

  it("keeps every write as a restorable version", async () => {
    const { call, ver2 } = makeBackend();
    await call("POST", STATE, { body: v1 });
    await call("POST", STATE, { body: v2 });
    const versions = await ver2.versions.list(KEY);
    expect(versions).toHaveLength(2);
    const oldest = versions[1]!;
    await ver2.versions.restore(KEY, oldest.versionId);
    expect(await (await call("GET", STATE)).text()).toBe(v1);
  });

  it("skips a push identical to the live object and the latest version", async () => {
    const { call, ver2 } = makeBackend();
    await call("POST", STATE, { body: v1 });
    expect((await call("POST", STATE, { body: v1 })).status).toBe(200);
    expect(await ver2.versions.list(KEY)).toHaveLength(1);
  });

  it("does not skip when the live object was changed directly to the pushed bytes", async () => {
    // Live == body but the latest recorded version differs: the real put must run so history is recorded.
    const { call, ver2, store } = makeBackend();
    await call("POST", STATE, { body: v1 });
    store.putDirect(KEY, v2);
    await call("POST", STATE, { body: v2 });
    const versions = await ver2.versions.list(KEY);
    expect(versions.map((v) => v.source).reverse()).toEqual(["ver2", "external", "ver2"]);
  });

  it("stores each state under its own key", async () => {
    const { call, store } = makeBackend();
    await call("POST", "/states/prod", { body: v1 });
    await call("POST", "/states/team/staging", { body: v2 });
    expect(store.objects.has("tfstate/prod")).toBe(true);
    expect(store.objects.has("tfstate/team/staging")).toBe(true);
  });

  it("rejects a body over the limit with 413 and writes nothing", async () => {
    const { call, store } = makeBackend({ maxBodyBytes: 10 });
    const res = await call("POST", STATE, { body: "x".repeat(11) });
    expect(res.status).toBe(413);
    expect(store.objects.size).toBe(0);
  });
});

describe("DELETE", () => {
  it("removes the live state but keeps history, and GET is then 404", async () => {
    const { call, ver2 } = makeBackend();
    await call("POST", STATE, { body: v1 });
    expect((await call("DELETE", STATE)).status).toBe(200);
    expect((await call("GET", STATE)).status).toBe(404);
    const versions = await ver2.versions.list(KEY);
    expect(versions.map((v) => v.kind)).toEqual(["delete", "put"]);
  });

  it("is a no-op success for a state that never existed", async () => {
    const { call } = makeBackend();
    expect((await call("DELETE", STATE)).status).toBe(200);
  });

  it("restores a deleted state from history", async () => {
    const { call, ver2 } = makeBackend();
    await call("POST", STATE, { body: v1 });
    await call("DELETE", STATE);
    const put = (await ver2.versions.list(KEY)).find((v) => v.kind === "put")!;
    await ver2.versions.restore(KEY, put.versionId);
    expect(await (await call("GET", STATE)).text()).toBe(v1);
  });
});

describe("writes and locks", () => {
  it("writes with the matching lock ID", async () => {
    const { call } = makeBackend();
    await call("LOCK", `${STATE}/lock`, { body: lockInfo("a") });
    expect((await call("POST", `${STATE}?ID=a`, { body: v1 })).status).toBe(200);
    expect((await call("DELETE", `${STATE}?ID=a`)).status).toBe(200);
  });

  it("refuses a write with the wrong ID or no ID while locked (423 + holder info)", async () => {
    const { call, store } = makeBackend();
    await call("LOCK", `${STATE}/lock`, { body: lockInfo("a") });
    for (const path of [`${STATE}?ID=b`, STATE]) {
      const res = await call("POST", path, { body: v1 });
      expect(res.status, path).toBe(423);
      expect(await res.text()).toBe(lockInfo("a"));
    }
    expect((await call("DELETE", `${STATE}?ID=b`)).status).toBe(423);
    expect(store.objects.has(KEY)).toBe(false);
  });

  it("allows a write with no ID when nothing is locked (-lock=false)", async () => {
    const { call } = makeBackend();
    expect((await call("POST", STATE, { body: v1 })).status).toBe(200);
  });

  it("refuses a write that carries an ID when the lock is gone (force-unlocked mid-run)", async () => {
    const { call } = makeBackend();
    await call("LOCK", `${STATE}/lock`, { body: lockInfo("a") });
    await call("UNLOCK", `${STATE}/lock`);
    expect((await call("POST", `${STATE}?ID=a`, { body: v1 })).status).toBe(409);
  });

  it("does not guard GET: reads never need the lock", async () => {
    const { call } = makeBackend();
    await call("POST", STATE, { body: v1 });
    await call("LOCK", `${STATE}/lock`, { body: lockInfo("a") });
    expect((await call("GET", STATE)).status).toBe(200);
  });
});
