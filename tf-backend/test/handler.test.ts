import { describe, expect, it } from "vitest";
import { basic, makeBackend } from "./helpers.js";

describe("auth gate", () => {
  it("answers 401 with a challenge and touches no storage without credentials", async () => {
    const { call, store } = makeBackend();
    let calls = 0;
    store.fault = () => void calls++;
    const res = await call("GET", "/states/prod", { auth: null });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Basic /);
    expect(calls).toBe(0);
  });

  it("answers 401 for wrong credentials, before any storage call", async () => {
    const { call, store } = makeBackend();
    let calls = 0;
    store.fault = () => void calls++;
    for (const method of ["GET", "POST", "DELETE", "LOCK", "UNLOCK"]) {
      const path = method === "LOCK" || method === "UNLOCK" ? "/states/prod/lock" : "/states/prod";
      expect((await call(method, path, { auth: basic("ci", "wrong"), body: method === "POST" || method === "LOCK" ? "{}" : undefined })).status).toBe(401);
    }
    expect(calls).toBe(0);
  });
});

describe("routing", () => {
  it("404s anything outside /states/", async () => {
    const { call } = makeBackend();
    expect((await call("GET", "/")).status).toBe(404);
    expect((await call("GET", "/other/prod")).status).toBe(404);
    expect((await call("GET", "/states/")).status).toBe(404);
  });

  it("answers 405 with an Allow header for unsupported methods", async () => {
    const { call } = makeBackend();
    const put = await call("PUT", "/states/prod", { body: "x" });
    expect(put.status).toBe(405);
    expect(put.headers.get("allow")).toBe("GET, POST, DELETE");
    const getLock = await call("GET", "/states/prod/lock");
    expect(getLock.status).toBe(405);
    expect(getLock.headers.get("allow")).toBe("LOCK, UNLOCK");
  });

  it("never treats a state named lock as a state: its last segment is the lock route", async () => {
    const { call } = makeBackend();
    expect((await call("GET", "/states/lock")).status).toBe(404);
    expect((await call("POST", "/states/prod/lock", { body: "{}" })).status).toBe(405);
  });
});

describe("key policy", () => {
  it("rejects dot segments, however they are encoded, with 400 and no storage call", async () => {
    const { call, store } = makeBackend();
    let calls = 0;
    store.fault = () => void calls++;
    for (const path of ["/states/a%2F..%2Fb", "/states/a%2F%2E%2E%2Fb", "/states/a%2F.%2Fb"]) {
      const res = await call("GET", path);
      expect(res.status, path).toBe(400);
    }
    expect(calls).toBe(0);
  });

  it("cannot be used to escape /states/: the URL parser resolves a bare dot segment first", async () => {
    // `new URL` turns /states/%2E%2E into `/`, which addresses nothing: 404, and no storage call.
    const { call, store } = makeBackend();
    let calls = 0;
    store.fault = () => void calls++;
    expect((await call("GET", "/states/%2E%2E")).status).toBe(404);
    expect((await call("GET", "/states/../other")).status).toBe(404);
    expect(calls).toBe(0);
  });

  it("rejects control characters", async () => {
    const { call } = makeBackend();
    expect((await call("GET", "/states/a%00b")).status).toBe(400);
  });

  it("rejects malformed percent-encoding with 400", async () => {
    const { call } = makeBackend();
    expect((await call("GET", "/states/%E0%A4%A")).status).toBe(400);
  });
});
