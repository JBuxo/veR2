import { describe, expect, it } from "vitest";
import { lockInfo, makeBackend } from "./helpers.js";

const LOCK = "/states/prod/lock";

describe("LOCK", () => {
  it("acquires a free lock", async () => {
    const { call } = makeBackend();
    expect((await call("LOCK", LOCK, { body: lockInfo("a") })).status).toBe(200);
  });

  it("answers 423 with the holder's lock info when already held", async () => {
    const { call } = makeBackend();
    await call("LOCK", LOCK, { body: lockInfo("a") });
    const res = await call("LOCK", LOCK, { body: lockInfo("b") });
    expect(res.status).toBe(423);
    expect(await res.text()).toBe(lockInfo("a"));
    expect(res.headers.get("content-type")).toBe("application/json");
  });

  it("rejects a body that is not lock info with 400", async () => {
    const { call } = makeBackend();
    expect((await call("LOCK", LOCK, { body: "nope" })).status).toBe(400);
    expect((await call("LOCK", LOCK, { body: "{}" })).status).toBe(400);
    expect((await call("LOCK", LOCK, { body: "" })).status).toBe(400);
  });

  it("lets exactly one of 8 concurrent requests win", async () => {
    const { call } = makeBackend();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => call("LOCK", LOCK, { body: lockInfo(`id${i}`) })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 423)).toHaveLength(7);
  });

  it("locks each state separately", async () => {
    const { call } = makeBackend();
    await call("LOCK", "/states/prod/lock", { body: lockInfo("a") });
    expect((await call("LOCK", "/states/staging/lock", { body: lockInfo("b") })).status).toBe(200);
  });
});

describe("UNLOCK", () => {
  it("releases with the matching ID and the lock can be taken again", async () => {
    const { call } = makeBackend();
    await call("LOCK", LOCK, { body: lockInfo("a") });
    expect((await call("UNLOCK", LOCK, { body: lockInfo("a") })).status).toBe(200);
    expect((await call("LOCK", LOCK, { body: lockInfo("b") })).status).toBe(200);
  });

  it("refuses a mismatched ID with 409 and the holder's info", async () => {
    const { call } = makeBackend();
    await call("LOCK", LOCK, { body: lockInfo("a") });
    const res = await call("UNLOCK", LOCK, { body: lockInfo("b") });
    expect(res.status).toBe(409);
    expect(await res.text()).toBe(lockInfo("a"));
  });

  it("releases unconditionally on an empty body, which is what `terraform force-unlock` sends", async () => {
    const { call } = makeBackend();
    await call("LOCK", LOCK, { body: lockInfo("a") });
    expect((await call("UNLOCK", LOCK)).status).toBe(200);
    expect((await call("LOCK", LOCK, { body: lockInfo("b") })).status).toBe(200);
  });

  it("succeeds when nothing is locked", async () => {
    const { call } = makeBackend();
    expect((await call("UNLOCK", LOCK, { body: lockInfo("a") })).status).toBe(200);
  });

  it("rejects a non-empty body that is not lock info with 400", async () => {
    const { call } = makeBackend();
    expect((await call("UNLOCK", LOCK, { body: "nope" })).status).toBe(400);
  });
});
