import { createVer2 } from "@ver2/sdk";
import { MemoryObjectStore } from "@ver2/sdk/memory";
import { createHandler } from "../src/handler.js";

export const USER = "ci";
export const PASS = "s3cret";
export const basic = (user = USER, pass = PASS) => `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;

export const lockInfo = (id: string) => JSON.stringify({ ID: id, Operation: "OperationTypeApply", Who: "ci@host", Version: "1.9.0" });

export interface BackendOptionsForTests {
  maxBodyBytes?: number;
  leaseMs?: number;
  now?: () => Date;
}

/** A backend over an in-memory bucket, plus a plain veR2 client on the same bucket for inspecting history. */
export function makeBackend(options: BackendOptionsForTests = {}) {
  const store = new MemoryObjectStore();
  const handler = createHandler({ store, credentials: { username: USER, password: PASS }, ...options });
  const ver2 = createVer2({ store, leaseMs: options.leaseMs, now: options.now });
  const call = (method: string, path: string, init: { body?: string; auth?: string | null; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...init.headers };
    const auth = init.auth === undefined ? basic() : init.auth;
    if (auth !== null) headers.authorization = auth;
    return handler(new Request(`http://tf.test${path}`, { method, headers, body: init.body }));
  };
  return { store, handler, ver2, call };
}
