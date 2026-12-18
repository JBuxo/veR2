import type { Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { MemoryObjectStore } from "@ver2/sdk/memory";
import { afterEach, describe, expect, it } from "vitest";
import { createHandler } from "../src/handler.js";
import { serve } from "../src/node.js";
import { basic, lockInfo } from "./helpers.js";

let server: Server | undefined;
afterEach(async () => {
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

async function start() {
  const handler = createHandler({ store: new MemoryObjectStore(), credentials: { username: "ci", password: "s3cret" } });
  server = await serve(handler, { port: 0 });
  const { port } = server.address() as AddressInfo;
  const url = (path: string) => `http://127.0.0.1:${port}${path}`;
  const headers = { authorization: basic() };
  return { url, headers };
}

describe("node adapter", () => {
  it("runs a full Terraform-style session over real HTTP", async () => {
    const { url, headers } = await start();
    expect((await fetch(url("/states/prod"), { headers })).status).toBe(404);

    expect((await fetch(url("/states/prod/lock"), { method: "LOCK", headers, body: lockInfo("a") })).status).toBe(200);
    const state = JSON.stringify({ version: 4, serial: 1 });
    expect((await fetch(url("/states/prod?ID=a"), { method: "POST", headers, body: state })).status).toBe(200);
    expect((await fetch(url("/states/prod/lock"), { method: "UNLOCK", headers, body: lockInfo("a") })).status).toBe(200);

    const got = await fetch(url("/states/prod"), { headers });
    expect(got.status).toBe(200);
    expect(await got.text()).toBe(state);
  });

  it("answers 401 without credentials", async () => {
    const { url } = await start();
    const res = await fetch(url("/states/prod"));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Basic /);
  });

  it("binds to loopback by default", async () => {
    await start();
    expect((server!.address() as AddressInfo).address).toBe("127.0.0.1");
  });

  it("answers 400, not a crash, when the request target cannot be parsed", async () => {
    await start();
    const { port } = server!.address() as AddressInfo;
    // fetch refuses to send an invalid Host header, so speak raw HTTP.
    const reply = await new Promise<string>((resolve, reject) => {
      const request = ["GET /states/prod HTTP/1.1", "Host: bad host", "Connection: close", "", ""].join("\r\n");
      const socket = connect(port, "127.0.0.1", () => socket.write(request));
      let data = "";
      socket.on("data", (d) => (data += d));
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });
    expect(reply.startsWith("HTTP/1.1 400")).toBe(true);
    expect(reply).toContain("bad request"); // our body, not Node's parser rejecting it first
  });
});
