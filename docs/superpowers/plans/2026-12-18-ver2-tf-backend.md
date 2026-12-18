# Terraform Backend (`@ver2/tf-backend`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Terraform / OpenTofu `http` backend that stores state in R2 through `@ver2/sdk`, so every state write is an immutable, restorable version and only the service holds bucket credentials.

**Architecture:** A runtime-agnostic Fetch-API handler (`Request` → `Response`) routes `/states/<name>` (GET/POST/DELETE) and `/states/<name>/lock` (LOCK/UNLOCK). State writes call `Ver2.put`/`delete`; locks are separate objects under `<ns>/locks/` created with `If-None-Match: *`. A thin `node:http` adapter and a `ver2-tf-backend` bin host it on Node. Spec: `docs/superpowers/specs/2026-12-18-ver2-tf-backend.md`.

**Tech Stack:** TypeScript (strict, ESM, `nodenext`), Vitest, `@ver2/sdk` (+ `@aws-sdk/client-s3` for the Node bin). No other runtime dependencies. Digests use WebCrypto (`crypto.subtle`).

**Conventions (from `AGENTS.md`):** relative imports end in `.js`; TDD (write the failing test, watch it fail, implement, watch it pass); comments explain *why*; Conventional Commits; one logical change per commit; `main` is protected, so work on a branch and open a PR.

**Testing helpers used throughout** (defined in Task 5, `tf-backend/test/helpers.ts`): `makeBackend()` returns `{ store, handler, call, ver2 }`.

---

## File Structure

```
tf-backend/
  package.json            workspace package, bin `ver2-tf-backend`
  tsconfig.json           typecheck (src + test), paths alias to ../sdk/src
  tsconfig.build.json     emit to dist/
  vitest.config.ts        aliases @ver2/sdk* to ../sdk/src so tests need no build
  LICENSE                 copy of cli/LICENSE
  README.md               usage + Terraform config + env vars + limitations
  src/
    digest.ts             sha256 / sha256Hex over WebCrypto
    http.ts               textResponse / jsonResponse / ok helpers
    auth.ts               parseBasicAuth, isAuthorized (constant-time)
    errors.ts             errorResponse(e): SDK/Store error → HTTP
    lock.ts               LockStore (acquire / read / release) + lockId()
    deps.ts               Deps interface shared by the route handlers
    lock-handlers.ts      handleLock, handleUnlock, guardWrite
    state.ts              getState, postState, deleteState
    handler.ts            createHandler(options): routing + auth gate
    node.ts               serve(handler, {port, host}) over node:http
    config.ts             loadBackendConfig(env)   (Node only)
    main.ts               bin entry                (Node only)
    index.ts              public exports
  test/
    helpers.ts            makeBackend() and request builders
    wiring.test.ts        @ver2/sdk alias resolves
    auth.test.ts
    errors.test.ts
    lock.test.ts
    handler.test.ts       routing + auth + key policy
    locking.test.ts       LOCK / UNLOCK / write guard over HTTP
    state.test.ts         GET / POST / DELETE
    crash.test.ts         fault-injection paths
    node.test.ts          real http server round trip
    config.test.ts
    runtime-agnostic.test.ts  core files import no node:* modules
```

Core files (everything except `node.ts`, `config.ts`, `main.ts`) must not import `node:*` modules. Task 11 enforces this with a test.

---

### Task 1: Scaffold the workspace package

**Files:**
- Create: `tf-backend/package.json`, `tf-backend/tsconfig.json`, `tf-backend/tsconfig.build.json`, `tf-backend/vitest.config.ts`, `tf-backend/LICENSE`, `tf-backend/src/index.ts`, `tf-backend/test/wiring.test.ts`
- Modify: `package.json` (root `workspaces`)

- [x] **Step 0: Create the branch**

```bash
git checkout docs/tf-backend-spec
git checkout -b feat/tf-backend
```

(The spec and this plan live on `docs/tf-backend-spec`; branching from it keeps them with the code. Rebase onto `main` once that PR merges.)

- [x] **Step 1: Write `tf-backend/package.json`**

```json
{
  "name": "@ver2/tf-backend",
  "version": "0.1.0",
  "description": "Terraform / OpenTofu http backend that keeps every state version in R2 through veR2",
  "license": "Apache-2.0",
  "repository": {
    "type": "git",
    "url": "git+https://github.com/JBuxo/ver2.git",
    "directory": "tf-backend"
  },
  "type": "module",
  "bin": {
    "ver2-tf-backend": "dist/main.js"
  },
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  },
  "files": [
    "dist"
  ],
  "engines": {
    "node": ">=22"
  },
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "prepack": "npm run build",
    "test": "vitest run",
    "typecheck": "tsc -p tsconfig.json --noEmit"
  },
  "dependencies": {
    "@aws-sdk/client-s3": "^3.1152.0",
    "@ver2/sdk": "^0.1.0"
  },
  "publishConfig": {
    "access": "public"
  }
}
```

- [x] **Step 2: Write the config files**

`tf-backend/tsconfig.json`:

```json
{
  "extends": "../tsconfig.base.json",
  "compilerOptions": {
    "noEmit": true,
    "paths": {
      "@ver2/sdk": ["../sdk/src/index.ts"],
      "@ver2/sdk/s3": ["../sdk/src/storage/s3.ts"],
      "@ver2/sdk/memory": ["../sdk/src/storage/memory.ts"]
    },
    "allowImportingTsExtensions": true
  },
  "include": ["src", "test", "vitest.config.ts"]
}
```

`tf-backend/tsconfig.build.json`:

```json
{"extends":"../tsconfig.base.json","compilerOptions":{"rootDir":"src","outDir":"dist","sourceMap":false},"include":["src"]}
```

`tf-backend/vitest.config.ts`:

```ts
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const sdk = (path: string) => fileURLToPath(new URL(`../sdk/src/${path}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@ver2\/sdk\/memory$/, replacement: sdk("storage/memory.ts") },
      { find: /^@ver2\/sdk\/s3$/, replacement: sdk("storage/s3.ts") },
      { find: /^@ver2\/sdk$/, replacement: sdk("index.ts") },
    ],
  },
  test: { include: ["test/**/*.test.ts"] },
});
```

Copy the license: `cp cli/LICENSE tf-backend/LICENSE`.

- [x] **Step 3: Add the workspace to the root `package.json`**

Change `"workspaces": ["sdk", "cli", "site"]` to:

```json
  "workspaces": [
    "sdk",
    "cli",
    "tf-backend",
    "site"
  ],
```

Do not change the `release` script: publishing this package is a separate decision.

- [x] **Step 4: Write the failing wiring test**

`tf-backend/src/index.ts` (empty placeholder so the package compiles):

```ts
export {};
```

`tf-backend/test/wiring.test.ts`:

```ts
import { createVer2 } from "@ver2/sdk";
import { MemoryObjectStore } from "@ver2/sdk/memory";
import { describe, expect, it } from "vitest";

describe("workspace wiring", () => {
  it("resolves @ver2/sdk and its memory store from source", async () => {
    const ver2 = createVer2({ store: new MemoryObjectStore() });
    const put = await ver2.put("wiring.txt", "hello");
    expect(put.size).toBe(5);
  });
});
```

- [x] **Step 5: Install and run**

Run: `npm install` (repo root; updates `package-lock.json` with the new workspace)
Then: `npm test -w @ver2/tf-backend`
Expected: 1 test passes. (This test is a wiring check, so it passes as soon as the config is right; it fails with `Failed to resolve import "@ver2/sdk"` if the aliases are wrong.)

Run: `npm run typecheck -w @ver2/tf-backend`
Expected: exits 0 with no output.

- [x] **Step 6: Commit**

```bash
git add package.json package-lock.json tf-backend
git commit -m "chore(tf-backend): scaffold the @ver2/tf-backend workspace"
```

---

### Task 2: Digest helpers and basic auth

**Files:**
- Create: `tf-backend/src/digest.ts`, `tf-backend/src/auth.ts`
- Test: `tf-backend/test/auth.test.ts`

- [x] **Step 1: Write the failing test**

`tf-backend/test/auth.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { isAuthorized, parseBasicAuth } from "../src/auth.js";

const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
const creds = { username: "ci", password: "s3cret" };
const req = (authorization?: string) => new Request("http://tf.test/states/prod", { headers: authorization ? { authorization } : {} });

describe("parseBasicAuth", () => {
  it("parses user and password", () => {
    expect(parseBasicAuth(basic("ci", "s3cret"))).toEqual({ username: "ci", password: "s3cret" });
  });

  it("keeps colons inside the password", () => {
    expect(parseBasicAuth(basic("ci", "a:b:c"))).toEqual({ username: "ci", password: "a:b:c" });
  });

  it("decodes UTF-8", () => {
    expect(parseBasicAuth(basic("ci", "pässwörd"))).toEqual({ username: "ci", password: "pässwörd" });
  });

  it("rejects missing, wrong-scheme and malformed headers", () => {
    expect(parseBasicAuth(null)).toBeNull();
    expect(parseBasicAuth("Bearer abc")).toBeNull();
    expect(parseBasicAuth("Basic !!!not-base64!!!")).toBeNull();
    expect(parseBasicAuth(`Basic ${Buffer.from("nocolon").toString("base64")}`)).toBeNull();
  });
});

describe("isAuthorized", () => {
  it("accepts the configured credentials", async () => {
    expect(await isAuthorized(req(basic("ci", "s3cret")), creds)).toBe(true);
  });

  it("rejects a wrong password, a wrong user, and no header", async () => {
    expect(await isAuthorized(req(basic("ci", "nope")), creds)).toBe(false);
    expect(await isAuthorized(req(basic("root", "s3cret")), creds)).toBe(false);
    expect(await isAuthorized(req(), creds)).toBe(false);
  });

  it("rejects a prefix of the password", async () => {
    expect(await isAuthorized(req(basic("ci", "s3cre")), creds)).toBe(false);
  });
});
```

- [x] **Step 2: Run it to see it fail**

Run: `npm test -w @ver2/tf-backend -- auth`
Expected: FAIL, `Failed to resolve import "../src/auth.js"`.

- [x] **Step 3: Implement `digest.ts`**

`tf-backend/src/digest.ts`:

```ts
const encoder = new TextEncoder();

/** SHA-256 over WebCrypto. One-shot is fine here: state bodies and keys are small. */
export async function sha256(data: Uint8Array | string): Promise<Uint8Array> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  return Array.from(await sha256(data), (b) => b.toString(16).padStart(2, "0")).join("");
}
```

- [x] **Step 4: Implement `auth.ts`**

`tf-backend/src/auth.ts`:

```ts
import { sha256 } from "./digest.js";

export interface Credentials {
  username: string;
  password: string;
}

/** Parse `Authorization: Basic base64(user:password)`; null when absent or malformed. */
export function parseBasicAuth(header: string | null): Credentials | null {
  if (!header) return null;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!match) return null;
  let decoded: string;
  try {
    const binary = atob(match[1] as string);
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

// Compare fixed-length digests so neither the length nor the position of a mismatch leaks through timing.
function equalDigests(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] ?? 0);
  return diff === 0;
}

export async function isAuthorized(req: Request, expected: Credentials): Promise<boolean> {
  const given = parseBasicAuth(req.headers.get("authorization"));
  if (!given) return false;
  const [givenUser, givenPass, wantUser, wantPass] = await Promise.all([
    sha256(given.username),
    sha256(given.password),
    sha256(expected.username),
    sha256(expected.password),
  ]);
  // Evaluate both before combining so a wrong username doesn't skip the password comparison.
  const userOk = equalDigests(givenUser, wantUser);
  const passOk = equalDigests(givenPass, wantPass);
  return userOk && passOk;
}
```

- [x] **Step 5: Run it to see it pass**

Run: `npm test -w @ver2/tf-backend -- auth`
Expected: 7 tests pass.

- [x] **Step 6: Commit**

```bash
git add tf-backend/src/digest.ts tf-backend/src/auth.ts tf-backend/test/auth.test.ts
git commit -m "feat(tf-backend): basic auth with constant-time comparison"
```

---

### Task 3: HTTP helpers and error mapping

**Files:**
- Create: `tf-backend/src/http.ts`, `tf-backend/src/errors.ts`
- Test: `tf-backend/test/errors.test.ts`

- [x] **Step 1: Write the failing test**

`tf-backend/test/errors.test.ts`:

```ts
import { ConcurrencyConflictError, CorruptManifestError, InvalidKeyError, OperationIncompleteError, StorageError, StoreError } from "@ver2/sdk";
import { describe, expect, it } from "vitest";
import { errorResponse } from "../src/errors.js";

describe("errorResponse", () => {
  it("maps an invalid key to 400", async () => {
    const res = errorResponse(new InvalidKeyError("a/../b", "dot segment"));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("dot segment");
  });

  it("maps a concurrency conflict to a retryable 503", () => {
    const res = errorResponse(new ConcurrencyConflictError("k", "busy"));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("2");
  });

  it("maps rate limiting and 5xx from storage to a retryable 503", () => {
    expect(errorResponse(new StoreError("rate-limited", "slow down", 429)).status).toBe(503);
    expect(errorResponse(new StoreError("other", "boom", 502)).status).toBe(503);
    expect(errorResponse(new StorageError("net", { retryable: true })).headers.get("retry-after")).toBe("2");
  });

  it("surfaces an incomplete operation as a non-retryable 500 that names reconcile", async () => {
    const res = errorResponse(new OperationIncompleteError("tfstate/prod", "op1", "state unknown"));
    expect(res.status).toBe(500);
    expect(res.headers.get("retry-after")).toBeNull();
    expect(await res.text()).toContain("ver2 reconcile");
  });

  it("surfaces a corrupt manifest as 500 with its message", async () => {
    const res = errorResponse(new CorruptManifestError("k", "bad json"));
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("bad json");
  });

  it("does not leak the message of unknown errors", async () => {
    const res = errorResponse(new Error("secret internals"));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("secret internals");
  });

  it("does not leak the message of a non-retryable storage error", async () => {
    const res = errorResponse(new StoreError("other", "bucket my-prod-bucket denied", 403));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("my-prod-bucket");
  });
});
```

- [x] **Step 2: Run it to see it fail**

Run: `npm test -w @ver2/tf-backend -- errors`
Expected: FAIL, `Failed to resolve import "../src/errors.js"`.

- [x] **Step 3: Implement `http.ts`**

`tf-backend/src/http.ts`:

```ts
export const textResponse = (status: number, message: string, headers: Record<string, string> = {}): Response =>
  new Response(`${message}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });

/** `json` is already serialized: lock info is stored and replayed exactly as Terraform sent it. */
export const jsonResponse = (status: number, json: string): Response =>
  new Response(json, { status, headers: { "content-type": "application/json" } });

export const ok = (): Response => new Response(null, { status: 200 });
```

- [x] **Step 4: Implement `errors.ts`**

`tf-backend/src/errors.ts`:

```ts
import { StorageError, toPublicError, Ver2Error } from "@ver2/sdk";
import { textResponse } from "./http.js";

const RETRY = { "retry-after": "2" };

/**
 * Map anything thrown below the handler to an HTTP response. Terraform retries 5xx a few times, so only
 * failures that can clear on their own are 503; an unsettled operation is a hard 500 that needs a human.
 */
export function errorResponse(e: unknown): Response {
  const err = toPublicError(e);
  if (err instanceof StorageError && err.retryable) {
    return textResponse(503, "storage is busy or unavailable; retry", RETRY);
  }
  if (err instanceof Ver2Error) {
    switch (err.code) {
      case "INVALID_KEY":
        return textResponse(400, err.message);
      case "CONCURRENCY_CONFLICT":
        return textResponse(503, err.message, RETRY);
      // These messages are written by veR2 and say what to do; they carry no credentials.
      case "OPERATION_INCOMPLETE":
      case "MANIFEST_INVALID":
      case "INTEGRITY_CHECK_FAILED":
        return textResponse(500, err.message);
    }
  }
  return textResponse(500, "internal error");
}
```

- [x] **Step 5: Run it to see it pass**

Run: `npm test -w @ver2/tf-backend -- errors`
Expected: 7 tests pass.

- [x] **Step 6: Commit**

```bash
git add tf-backend/src/http.ts tf-backend/src/errors.ts tf-backend/test/errors.test.ts
git commit -m "feat(tf-backend): map SDK and storage errors to HTTP responses"
```

---

### Task 4: The lock store

**Files:**
- Create: `tf-backend/src/lock.ts`, `tf-backend/test/helpers.ts`
- Test: `tf-backend/test/lock.test.ts`

The lock is an object at `<ns>/locks/<sha256(state key)>` holding Terraform's lock-info JSON verbatim. Acquire is `PUT If-None-Match: *`. It is a separate object from the manifest because the manifest lease (60 s) cannot cover a whole `apply`.

- [x] **Step 1: Write the failing test**

`tf-backend/test/lock.test.ts`:

```ts
import { MemoryObjectStore } from "@ver2/sdk/memory";
import { describe, expect, it } from "vitest";
import { LockStore, lockId } from "../src/lock.js";

const info = (id: string) => JSON.stringify({ ID: id, Operation: "OperationTypeApply", Who: "ci@host", Version: "1.9.0" });
const KEY = "tfstate/prod";

function setup() {
  const store = new MemoryObjectStore();
  return { store, locks: new LockStore(store, ".ver2") };
}

describe("lockId", () => {
  it("extracts a non-empty string ID", () => {
    expect(lockId(info("abc"))).toBe("abc");
  });

  it("returns null for bad JSON, missing, empty or non-string IDs", () => {
    expect(lockId("not json")).toBeNull();
    expect(lockId("{}")).toBeNull();
    expect(lockId('{"ID":""}')).toBeNull();
    expect(lockId('{"ID":7}')).toBeNull();
    expect(lockId("null")).toBeNull();
  });
});

describe("LockStore", () => {
  it("acquires a free lock and stores the info verbatim under the namespace", async () => {
    const { store, locks } = setup();
    expect(await locks.acquire(KEY, info("a"))).toEqual({ acquired: true });
    expect(await locks.read(KEY)).toBe(info("a"));
    const keys = [...store.objects.keys()];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^\.ver2\/locks\/[0-9a-f]{64}$/);
  });

  it("refuses a second acquire and returns the holder's info", async () => {
    const { locks } = setup();
    await locks.acquire(KEY, info("a"));
    expect(await locks.acquire(KEY, info("b"))).toEqual({ acquired: false, held: info("a") });
  });

  it("locks different states independently", async () => {
    const { locks } = setup();
    expect((await locks.acquire("tfstate/prod", info("a"))).acquired).toBe(true);
    expect((await locks.acquire("tfstate/staging", info("b"))).acquired).toBe(true);
  });

  it("lets exactly one of 8 racers win", async () => {
    const { locks } = setup();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => locks.acquire(KEY, info(`id${i}`))));
    expect(results.filter((r) => r.acquired)).toHaveLength(1);
    const winner = lockId((await locks.read(KEY)) as string);
    for (const r of results) if (!r.acquired) expect(lockId(r.held)).toBe(winner);
  });

  it("releases with a matching ID and allows re-acquiring", async () => {
    const { locks } = setup();
    await locks.acquire(KEY, info("a"));
    expect(await locks.release(KEY, "a")).toEqual({ released: true });
    expect(await locks.read(KEY)).toBeNull();
    expect((await locks.acquire(KEY, info("b"))).acquired).toBe(true);
  });

  it("refuses to release with the wrong ID", async () => {
    const { locks } = setup();
    await locks.acquire(KEY, info("a"));
    expect(await locks.release(KEY, "b")).toEqual({ released: false, held: info("a") });
    expect(await locks.read(KEY)).toBe(info("a"));
  });

  it("releases unconditionally when no ID is given (what `terraform force-unlock` sends)", async () => {
    const { locks } = setup();
    await locks.acquire(KEY, info("a"));
    expect(await locks.release(KEY, null)).toEqual({ released: true });
    expect(await locks.read(KEY)).toBeNull();
  });

  it("treats releasing a free lock as success", async () => {
    const { locks } = setup();
    expect(await locks.release(KEY, "a")).toEqual({ released: true });
  });

  it("retries when the holder releases between our failed create and our read", async () => {
    const store = new MemoryObjectStore();
    const locks = new LockStore(store, ".ver2");
    await locks.acquire(KEY, info("a"));
    let released = false;
    store.fault = (op, _key, phase) => {
      // First get after the 412: simulate the holder releasing just before we read it.
      if (op === "get" && phase === "before" && !released) {
        released = true;
        for (const k of [...store.objects.keys()]) store.objects.delete(k);
      }
    };
    expect(await locks.acquire(KEY, info("b"))).toEqual({ acquired: true });
    expect(await locks.read(KEY)).toBe(info("b"));
  });
});
```

- [x] **Step 2: Run it to see it fail**

Run: `npm test -w @ver2/tf-backend -- lock.test`
Expected: FAIL, `Failed to resolve import "../src/lock.js"`.

- [x] **Step 3: Implement `lock.ts`**

`tf-backend/src/lock.ts`:

```ts
import { ConcurrencyConflictError, type ObjectStore, StoreError } from "@ver2/sdk";
import { sha256Hex } from "./digest.js";

export type AcquireResult = { acquired: true } | { acquired: false; held: string };
export type ReleaseResult = { released: true } | { released: false; held: string };

const encoder = new TextEncoder();

/** The lock ID from Terraform's lock-info JSON, or null when it is missing or not a non-empty string. */
export function lockId(body: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  const id = (value as { ID?: unknown }).ID;
  return typeof id === "string" && id !== "" ? id : null;
}

/**
 * Terraform locks live beside veR2's manifests, not inside them: the manifest lease protects one `put` for
 * seconds, while a Terraform lock must outlive a whole plan/apply. There is deliberately no expiry; a crashed
 * run needs `terraform force-unlock`, because a silent timeout could let two applies run at once.
 */
export class LockStore {
  constructor(
    private readonly store: ObjectStore,
    private readonly namespace: string,
  ) {}

  // Hashed so the lock key has a fixed length however long the state key is.
  private async lockKey(stateKey: string): Promise<string> {
    return `${this.namespace}/locks/${await sha256Hex(stateKey)}`;
  }

  /** The held lock's JSON exactly as it was stored, or null when the state is not locked. */
  async read(stateKey: string): Promise<string | null> {
    const res = await this.store.get(await this.lockKey(stateKey));
    return res ? await new Response(res.body).text() : null;
  }

  async acquire(stateKey: string, info: string): Promise<AcquireResult> {
    const key = await this.lockKey(stateKey);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // `If-None-Match: *` is an exact create-only CAS on R2: of N racers exactly one wins.
        await this.store.put(key, encoder.encode(info), { ifNoneMatch: "*", headers: { contentType: "application/json" } });
        return { acquired: true };
      } catch (e) {
        if (!(e instanceof StoreError && e.kind === "precondition-failed")) throw e;
      }
      const held = await this.read(stateKey);
      if (held !== null) return { acquired: false, held };
      // The holder released between our failed create and our read: try to create again.
    }
    throw new ConcurrencyConflictError(stateKey, "the lock kept changing while acquiring it");
  }

  /**
   * With an `id` the held lock must match. Without one the lock is released unconditionally: that is what
   * `terraform force-unlock` sends (the client has no stored lock info in a fresh process).
   * R2 ignores conditions on DELETE, but nobody else can acquire while the object exists, so only the
   * holder or an operator reaches this point.
   */
  async release(stateKey: string, id: string | null): Promise<ReleaseResult> {
    const held = await this.read(stateKey);
    if (held === null) return { released: true };
    if (id !== null && lockId(held) !== id) return { released: false, held };
    await this.store.delete(await this.lockKey(stateKey));
    return { released: true };
  }
}
```

- [x] **Step 4: Run it to see it pass**

Run: `npm test -w @ver2/tf-backend -- lock.test`
Expected: 11 tests pass.

- [x] **Step 5: Commit**

```bash
git add tf-backend/src/lock.ts tf-backend/test/lock.test.ts
git commit -m "feat(tf-backend): lock objects with create-only acquire"
```

---

### Task 5: Handler skeleton, routing, auth gate, key policy

**Files:**
- Create: `tf-backend/src/deps.ts`, `tf-backend/src/handler.ts`, `tf-backend/test/helpers.ts`
- Modify: `tf-backend/src/index.ts`
- Test: `tf-backend/test/handler.test.ts`

State and lock routes are filled in by Tasks 6 and 7. Until then every authenticated, valid request ends in `405`, and the tests here cover only what this task owns: auth, routing, key policy and method checks.

- [x] **Step 1: Write the test helpers**

`tf-backend/test/helpers.ts`:

```ts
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
```

- [x] **Step 2: Write the failing test**

`tf-backend/test/handler.test.ts`:

```ts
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
    for (const path of ["/states/a%2F..%2Fb", "/states/a%2F%2E%2E%2Fb", "/states/%2E%2E", "/states/a%2F.%2Fb"]) {
      const res = await call("GET", path);
      expect(res.status, path).toBe(400);
    }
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
```

Note: the reserved-namespace rule cannot be reached through `/states/...` with the default prefix (`tfstate/`), because the prefix keeps every key outside `.ver2/`. It is covered by the SDK's `sdk/test/keys.test.ts`.

- [x] **Step 3: Run it to see it fail**

Run: `npm test -w @ver2/tf-backend -- handler`
Expected: FAIL, `Failed to resolve import "../src/handler.js"`.

- [x] **Step 4: Implement `deps.ts`**

`tf-backend/src/deps.ts`:

```ts
import type { KeyPolicy, ObjectStore, Ver2 } from "@ver2/sdk";
import type { LockStore } from "./lock.js";

/** Everything the route handlers need, built once in `createHandler`. */
export interface Deps {
  ver2: Ver2;
  store: ObjectStore;
  locks: LockStore;
  /** Prepended to the state name to form the R2 key. */
  prefix: string;
  policy: KeyPolicy;
  maxBodyBytes: number;
}
```

- [x] **Step 5: Implement the handler with routing**

`tf-backend/src/handler.ts`:

```ts
import { canonicalKey, createVer2, type KeyPolicy, type ObjectStore } from "@ver2/sdk";
import { type Credentials, isAuthorized } from "./auth.js";
import type { Deps } from "./deps.js";
import { errorResponse } from "./errors.js";
import { textResponse } from "./http.js";
import { LockStore } from "./lock.js";

export interface BackendOptions {
  store: ObjectStore;
  /** What Terraform must present as `username` / `password`. */
  credentials: Credentials;
  /** veR2's reserved prefix inside the bucket. Default ".ver2". */
  namespace?: string;
  /** Prepended to the state name to form the R2 key. Default "tfstate/". */
  prefix?: string;
  /** Reject state bodies larger than this. Default 64 MiB. */
  maxBodyBytes?: number;
  leaseMs?: number;
  now?: () => Date;
  /** One line per request: method, path, status. Never credentials, query strings or bodies. */
  log?: (line: string) => void;
}

export type Handler = (req: Request) => Promise<Response>;

const STATES = "/states/";

type Route = { name: string; lock: boolean };

/** `/states/<name>` is a state; `/states/<name>/lock` is its lock. A state therefore cannot be named `lock`. */
function route(pathname: string): Route | Response {
  if (!pathname.startsWith(STATES)) return textResponse(404, "not found");
  let rest: string;
  try {
    rest = decodeURIComponent(pathname.slice(STATES.length));
  } catch {
    return textResponse(400, "malformed percent-encoding in the state name");
  }
  const segments = rest.split("/");
  const lock = segments[segments.length - 1] === "lock";
  const name = lock ? segments.slice(0, -1).join("/") : rest;
  if (name === "") return textResponse(404, "not found");
  return { name, lock };
}

export function createHandler(options: BackendOptions): Handler {
  const namespace = options.namespace ?? ".ver2";
  const policy: KeyPolicy = { namespace };
  const deps: Deps = {
    ver2: createVer2({ store: options.store, namespace, leaseMs: options.leaseMs, now: options.now }),
    store: options.store,
    locks: new LockStore(options.store, namespace),
    prefix: options.prefix ?? "tfstate/",
    policy,
    maxBodyBytes: options.maxBodyBytes ?? 64 * 1024 * 1024,
  };

  async function dispatch(req: Request): Promise<Response> {
    // Authenticate before any storage I/O or body parsing.
    if (!(await isAuthorized(req, options.credentials))) {
      return textResponse(401, "authentication required", { "www-authenticate": 'Basic realm="ver2-tf-backend", charset="UTF-8"' });
    }
    const url = new URL(req.url);
    const target = route(url.pathname);
    if (target instanceof Response) return target;
    // Full key policy (NFC, no dot segments, no control characters, not inside the namespace) before any I/O.
    const key = canonicalKey(deps.prefix + target.name, policy);

    if (target.lock) {
      return textResponse(405, "use LOCK or UNLOCK", { allow: "LOCK, UNLOCK" });
    }
    return textResponse(405, "use GET, POST or DELETE", { allow: "GET, POST, DELETE" });
  }

  return async (req) => {
    let res: Response;
    try {
      res = await dispatch(req);
    } catch (e) {
      res = errorResponse(e);
    }
    options.log?.(`${req.method} ${new URL(req.url).pathname} ${res.status}`);
    return res;
  };
}
```

At this point `key` and `deps` are computed but unused by the dispatch; TypeScript's `noUnusedLocals` is not enabled in `tsconfig.base.json`, so this compiles. Tasks 6 and 7 use them.

- [x] **Step 6: Export from the package**

`tf-backend/src/index.ts`:

```ts
export { type Credentials } from "./auth.js";
export { type BackendOptions, createHandler, type Handler } from "./handler.js";
```

- [x] **Step 7: Run it to see it pass**

Run: `npm test -w @ver2/tf-backend -- handler`
Expected: all tests pass.

Run: `npm run typecheck -w @ver2/tf-backend`
Expected: exits 0.

- [x] **Step 8: Commit**

```bash
git add tf-backend/src tf-backend/test
git commit -m "feat(tf-backend): handler with auth gate, routing and key policy"
```

---

### Task 6: LOCK, UNLOCK and the write guard

**Files:**
- Create: `tf-backend/src/lock-handlers.ts`
- Modify: `tf-backend/src/handler.ts` (route lock methods)
- Test: `tf-backend/test/locking.test.ts`

- [x] **Step 1: Write the failing test**

`tf-backend/test/locking.test.ts`:

```ts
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
```

- [x] **Step 2: Run it to see it fail**

Run: `npm test -w @ver2/tf-backend -- locking`
Expected: FAIL; LOCK requests return 405 instead of 200/423.

- [x] **Step 3: Implement `lock-handlers.ts`**

`tf-backend/src/lock-handlers.ts`:

```ts
import type { Deps } from "./deps.js";
import { jsonResponse, ok, textResponse } from "./http.js";
import { lockId } from "./lock.js";

export async function handleLock(deps: Deps, key: string, req: Request): Promise<Response> {
  const info = await req.text();
  if (lockId(info) === null) return textResponse(400, "lock info must be a JSON object with a non-empty string ID");
  const result = await deps.locks.acquire(key, info);
  // Terraform reads the existing lock's info from a 423 body to tell the user who holds it.
  return result.acquired ? ok() : jsonResponse(423, result.held);
}

export async function handleUnlock(deps: Deps, key: string, req: Request): Promise<Response> {
  const body = await req.text();
  // An empty body is `terraform force-unlock`: the client keeps no lock info in a fresh process.
  const id = body.trim() === "" ? null : lockId(body);
  if (body.trim() !== "" && id === null) return textResponse(400, "lock info must be a JSON object with a non-empty string ID");
  const result = await deps.locks.release(key, id);
  return result.released ? ok() : jsonResponse(409, result.held);
}

/**
 * Refuse a state write that does not hold the lock. Returns the refusal, or null when the write may go ahead.
 * Terraform sends the lock ID as `?ID=` on POST and DELETE only while it holds a lock.
 */
export async function guardWrite(deps: Deps, key: string, id: string | null): Promise<Response | null> {
  const held = await deps.locks.read(key);
  if (held === null) {
    if (id === null) return null; // `-lock=false`
    // The run believes it holds a lock that is gone: it was force-unlocked and another run may have started.
    return textResponse(409, "the lock this run held no longer exists; refusing to write state");
  }
  return lockId(held) === id ? null : jsonResponse(423, held);
}
```

- [x] **Step 4: Route the lock methods**

In `tf-backend/src/handler.ts`, add the import:

```ts
import { handleLock, handleUnlock } from "./lock-handlers.js";
```

and replace the `if (target.lock) { ... }` block in `dispatch` with:

```ts
    if (target.lock) {
      if (req.method === "LOCK") return handleLock(deps, key, req);
      if (req.method === "UNLOCK") return handleUnlock(deps, key, req);
      return textResponse(405, "use LOCK or UNLOCK", { allow: "LOCK, UNLOCK" });
    }
```

- [x] **Step 5: Run it to see it pass**

Run: `npm test -w @ver2/tf-backend -- locking`
Expected: 10 tests pass.

Run: `npm test -w @ver2/tf-backend`
Expected: all tests so far pass.

- [x] **Step 6: Commit**

```bash
git add tf-backend/src tf-backend/test
git commit -m "feat(tf-backend): LOCK and UNLOCK routes with a write guard"
```

---

### Task 7: State GET, POST and DELETE

**Files:**
- Create: `tf-backend/src/state.ts`
- Modify: `tf-backend/src/handler.ts` (route state methods)
- Test: `tf-backend/test/state.test.ts`

- [x] **Step 1: Write the failing test**

`tf-backend/test/state.test.ts`:

```ts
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
    expect(versions.map((v) => v.source)).toEqual(["ver2", "external", "ver2"]);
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
```

- [x] **Step 2: Run it to see it fail**

Run: `npm test -w @ver2/tf-backend -- state`
Expected: FAIL; state requests return 405.

- [x] **Step 3: Implement `state.ts`**

`tf-backend/src/state.ts`:

```ts
import type { Deps } from "./deps.js";
import { sha256Hex } from "./digest.js";
import { ok, textResponse } from "./http.js";
import { guardWrite } from "./lock-handlers.js";

const STATE_HEADERS = { contentType: "application/json" };

/**
 * Read the live object directly, not a version object: it is what any direct reader would see (the read path
 * never changes), and it includes a direct write veR2 has not adopted yet. Absent is 404, which Terraform
 * treats as empty state.
 */
export async function getState(deps: Deps, key: string): Promise<Response> {
  const res = await deps.store.get(key);
  if (!res) return textResponse(404, "no state");
  return new Response(res.body, { status: 200, headers: { "content-type": "application/json" } });
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * True only when the push changes nothing AND history already records it: the bytes equal the live object
 * and the latest `put` version. A live object that is not recorded yet (a direct write, or an operation left
 * pending by a crash) is never skipped; the real `put` adopts or recovers it.
 */
async function isUnchanged(deps: Deps, key: string, bytes: Uint8Array): Promise<boolean> {
  const [latest] = await deps.ver2.versions.list(key);
  if (!latest || latest.kind !== "put" || latest.sha256 !== (await sha256Hex(bytes))) return false;
  const live = await deps.store.get(key);
  if (!live) return false;
  return sameBytes(new Uint8Array(await new Response(live.body).arrayBuffer()), bytes);
}

export async function postState(deps: Deps, key: string, req: Request, lockIdParam: string | null): Promise<Response> {
  const refused = await guardWrite(deps, key, lockIdParam);
  if (refused) return refused;
  const tooLarge = () => textResponse(413, `state is larger than the ${deps.maxBodyBytes}-byte limit`);
  if (Number(req.headers.get("content-length") ?? "0") > deps.maxBodyBytes) return tooLarge();
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength > deps.maxBodyBytes) return tooLarge();
  if (await isUnchanged(deps, key, bytes)) return ok();
  await deps.ver2.put(key, bytes, { headers: STATE_HEADERS });
  return ok();
}

/** A logical delete: history stays, so the state can be restored with `ver2 restore`. */
export async function deleteState(deps: Deps, key: string, lockIdParam: string | null): Promise<Response> {
  const refused = await guardWrite(deps, key, lockIdParam);
  if (refused) return refused;
  await deps.ver2.delete(key);
  return ok();
}
```

- [x] **Step 4: Route the state methods**

In `tf-backend/src/handler.ts`, add the import:

```ts
import { deleteState, getState, postState } from "./state.js";
```

and replace the final `return textResponse(405, "use GET, POST or DELETE" ...)` in `dispatch` with:

```ts
    const lockIdParam = url.searchParams.get("ID");
    switch (req.method) {
      case "GET":
        return getState(deps, key);
      case "POST":
        return postState(deps, key, req, lockIdParam);
      case "DELETE":
        return deleteState(deps, key, lockIdParam);
      default:
        return textResponse(405, "use GET, POST or DELETE", { allow: "GET, POST, DELETE" });
    }
```

- [x] **Step 5: Run it to see it pass**

Run: `npm test -w @ver2/tf-backend`
Expected: all tests pass (auth, errors, lock, handler, locking, state, wiring).

Run: `npm run typecheck -w @ver2/tf-backend`
Expected: exits 0.

- [x] **Step 6: Commit**

```bash
git add tf-backend/src tf-backend/test
git commit -m "feat(tf-backend): state GET, POST and DELETE through the veR2 engine"
```

---

### Task 8: Crash paths

Every new write path needs tests for: a crash before the storage work, a crash after it but before commit, and a direct write racing it (`AGENTS.md`). The engine owns the recovery logic; these tests prove the backend surfaces it correctly and a retry converges.

**Files:**
- Test: `tf-backend/test/crash.test.ts`

- [x] **Step 1: Write the tests**

`tf-backend/test/crash.test.ts`:

```ts
import { createVer2 } from "@ver2/sdk";
import { describe, expect, it } from "vitest";
import { makeBackend } from "./helpers.js";

const STATE = "/states/prod";
const KEY = "tfstate/prod";
const v1 = JSON.stringify({ serial: 1 });
const v2 = JSON.stringify({ serial: 2 });
const text = (store: { objects: Map<string, { bytes: Uint8Array }> }, key: string) => {
  const e = store.objects.get(key);
  return e ? new TextDecoder().decode(e.bytes) : null;
};

describe("crash paths", () => {
  it("crash before the storage work: nothing changes and a retry succeeds", async () => {
    const { call, store, ver2 } = makeBackend();
    await call("POST", STATE, { body: v1 });
    let armed = true;
    store.fault = (op, key, phase) => {
      if (armed && op === "put" && key.startsWith(".ver2/o/") && phase === "before") {
        armed = false;
        throw new Error("simulated crash before upload");
      }
    };
    expect((await call("POST", STATE, { body: v2 })).status).toBe(500);
    expect(text(store, KEY)).toBe(v1);
    expect((await call("POST", STATE, { body: v2 })).status).toBe(200);
    expect(text(store, KEY)).toBe(v2);
    expect(await ver2.versions.list(KEY)).toHaveLength(2);
  });

  it("crash after the promote but before commit: busy within the lease, rolled forward after it", async () => {
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    const { call, store, ver2 } = makeBackend({ leaseMs: 60_000, now: () => new Date(now) });
    await call("POST", STATE, { body: v1 });
    let armed = true;
    store.fault = (op, key, phase) => {
      // The copy onto the live key landed but its response was lost.
      if (armed && op === "copy" && key === KEY && phase === "after") {
        armed = false;
        throw new Error("simulated lost response");
      }
    };
    expect((await call("POST", STATE, { body: v2 })).status).toBe(500);
    expect(text(store, KEY)).toBe(v2); // the promote did land

    // Within the lease the op may still be running: busy, retryable.
    const busy = await call("POST", STATE, { body: v2 });
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("2");

    // After the lease, recovery proves the outcome from storage and rolls the op forward.
    now += 61_000;
    expect((await call("POST", STATE, { body: v2 })).status).toBe(200);
    expect(text(store, KEY)).toBe(v2);
    const versions = await ver2.versions.list(KEY);
    expect(versions.map((v) => v.kind)).toEqual(expect.arrayContaining(["put"]));
    expect(await (await call("GET", STATE)).text()).toBe(v2);
  });

  it("a direct write racing the push: answers 503, then the retry adopts the foreign write and pushes", async () => {
    const { call, store, ver2 } = makeBackend();
    await call("POST", STATE, { body: v1 });
    let armed = true;
    store.fault = (op, key, phase) => {
      // Someone writes the live key directly between our inspection and our promote.
      if (armed && op === "copy" && key === KEY && phase === "before") {
        armed = false;
        store.putDirect(KEY, "foreign");
      }
    };
    const raced = await call("POST", STATE, { body: v2 });
    expect(raced.status).toBe(503);
    expect(text(store, KEY)).toBe("foreign"); // never clobbered

    expect((await call("POST", STATE, { body: v2 })).status).toBe(200);
    expect(text(store, KEY)).toBe(v2);
    const sources = (await ver2.versions.list(KEY)).map((v) => v.source);
    expect(sources).toContain("external"); // the foreign write is preserved in history
  });

  it("a delete whose response was lost: busy within the lease, settled from evidence after it", async () => {
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    const { call, store } = makeBackend({ leaseMs: 60_000, now: () => new Date(now) });
    await call("POST", STATE, { body: v1 });
    let armed = true;
    store.fault = (op, key, phase) => {
      if (armed && op === "delete" && key === KEY && phase === "after") {
        armed = false;
        throw new Error("simulated lost response");
      }
    };
    expect((await call("DELETE", STATE)).status).toBe(500);
    expect(store.objects.has(KEY)).toBe(false); // the delete landed
    expect((await call("GET", STATE)).status).toBe(404);

    // Never retried blindly: while the op may still be in flight the next write is told to wait.
    expect((await call("POST", STATE, { body: v2 })).status).toBe(503);

    // After the lease the live object's absence proves the delete landed, so recovery rolls it forward.
    now += 61_000;
    expect((await call("POST", STATE, { body: v2 })).status).toBe(200);
    expect(text(store, KEY)).toBe(v2);
  });

  it("a plain Ver2 client sees the same history the backend wrote", async () => {
    const { call, store } = makeBackend();
    await call("POST", STATE, { body: v1 });
    const other = createVer2({ store });
    const [latest] = await other.versions.list(KEY);
    expect(latest?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
```

- [x] **Step 2: Run them**

Run: `npm test -w @ver2/tf-backend -- crash`
Expected: all pass. The engine already implements the recovery. If a test fails, **do not weaken the assertion**: read the failure, compare it with the recovery table in `docs/superpowers/specs/2026-10-13-ver2-architecture.md`, and either fix a backend bug or report an SDK bug. One thing to check by reading, not guessing: whether a thrown plain `Error` from the fault hook leaves the op pending (treated as "no response, may still land") rather than settling it immediately, which is what the two lost-response tests assume.

- [x] **Step 3: Commit**

```bash
git add tf-backend/test/crash.test.ts
git commit -m "test(tf-backend): crash and race paths through the handler"
```

---

### Task 9: Node adapter

**Files:**
- Create: `tf-backend/src/node.ts`
- Test: `tf-backend/test/node.test.ts`

- [x] **Step 1: Write the failing test**

`tf-backend/test/node.test.ts`:

```ts
import type { AddressInfo } from "node:net";
import { MemoryObjectStore } from "@ver2/sdk/memory";
import type { Server } from "node:http";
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

  it("rejects an unparseable request target with 400", async () => {
    const { url, headers } = await start();
    const res = await fetch(url("/states/prod"), { headers: { ...headers, host: "bad host" } }).catch(() => null);
    // Some clients refuse to send an invalid Host; if the request reaches the server it must be a 400, not a crash.
    if (res) expect(res.status).toBe(400);
  });
});
```

- [x] **Step 2: Run it to see it fail**

Run: `npm test -w @ver2/tf-backend -- node`
Expected: FAIL, `Failed to resolve import "../src/node.js"`.

- [x] **Step 3: Implement `node.ts`**

`tf-backend/src/node.ts`:

```ts
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { Handler } from "./handler.js";

function toRequest(incoming: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else if (value !== undefined) headers.set(name, value);
  }
  const method = incoming.method ?? "GET";
  const url = `http://${incoming.headers.host ?? "localhost"}${incoming.url ?? "/"}`;
  const hasBody = method !== "GET" && method !== "HEAD";
  const init: RequestInit & { duplex: "half" } = {
    method,
    headers,
    body: hasBody ? (Readable.toWeb(incoming) as ReadableStream<Uint8Array>) : undefined,
    duplex: "half", // streaming request bodies require it
  };
  return new Request(url, init);
}

function send(res: ServerResponse, out: Response): void {
  res.writeHead(out.status, Object.fromEntries(out.headers));
  if (!out.body) {
    res.end();
    return;
  }
  Readable.fromWeb(out.body as Parameters<typeof Readable.fromWeb>[0]).pipe(res);
}

/** Host a handler on `node:http`. TLS is terminated in front of this; the default bind is loopback. */
export function serve(handler: Handler, options: { port: number; host?: string }): Promise<Server> {
  const server = createServer((incoming, res) => {
    void (async () => {
      let request: Request;
      try {
        request = toRequest(incoming);
      } catch {
        send(res, new Response("bad request\n", { status: 400 }));
        return;
      }
      let out: Response;
      try {
        out = await handler(request);
      } catch {
        // createHandler already maps every error; this only guards a handler that was swapped for another.
        out = new Response("internal error\n", { status: 500 });
      }
      send(res, out);
    })();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host ?? "127.0.0.1", () => resolve(server));
  });
}
```

- [x] **Step 4: Run it to see it pass**

Run: `npm test -w @ver2/tf-backend -- node`
Expected: 4 tests pass.

- [x] **Step 5: Commit**

```bash
git add tf-backend/src/node.ts tf-backend/test/node.test.ts
git commit -m "feat(tf-backend): node:http adapter"
```

---

### Task 10: Config and the `ver2-tf-backend` bin

**Files:**
- Create: `tf-backend/src/config.ts`, `tf-backend/src/main.ts`
- Modify: `tf-backend/src/index.ts`
- Test: `tf-backend/test/config.test.ts`

- [x] **Step 1: Write the failing test**

`tf-backend/test/config.test.ts`:

```ts
import { ConfigurationError } from "@ver2/sdk";
import { describe, expect, it } from "vitest";
import { loadBackendConfig } from "../src/config.js";

const base = {
  R2_BUCKET: "bucket",
  R2_ACCOUNT_ID: "acct",
  R2_ACCESS_KEY_ID: "key",
  R2_SECRET_ACCESS_KEY: "secret",
  TF_BACKEND_USER: "ci",
  TF_BACKEND_PASSWORD: "s3cret",
};

describe("loadBackendConfig", () => {
  it("loads a complete environment with defaults", () => {
    const c = loadBackendConfig(base);
    expect(c).toMatchObject({
      bucket: "bucket",
      accountId: "acct",
      accessKeyId: "key",
      secretAccessKey: "secret",
      credentials: { username: "ci", password: "s3cret" },
      prefix: "tfstate/",
      host: "127.0.0.1",
      port: 8080,
    });
  });

  it("honors PORT, HOST, TF_BACKEND_PREFIX, VER2_NAMESPACE and R2_ENDPOINT", () => {
    const c = loadBackendConfig({
      ...base,
      R2_ACCOUNT_ID: undefined,
      R2_ENDPOINT: "https://example.test",
      PORT: "9000",
      HOST: "0.0.0.0",
      TF_BACKEND_PREFIX: "states/",
      VER2_NAMESPACE: ".mine",
    });
    expect(c).toMatchObject({ endpoint: "https://example.test", port: 9000, host: "0.0.0.0", prefix: "states/", namespace: ".mine" });
  });

  it("refuses to start without Terraform credentials", () => {
    const { TF_BACKEND_PASSWORD: _p, ...rest } = base;
    expect(() => loadBackendConfig(rest)).toThrow(ConfigurationError);
    expect(() => loadBackendConfig(rest)).toThrow(/TF_BACKEND_PASSWORD/);
    const { TF_BACKEND_USER: _u, ...rest2 } = base;
    expect(() => loadBackendConfig(rest2)).toThrow(/TF_BACKEND_USER/);
  });

  it("names every missing R2 variable", () => {
    expect(() => loadBackendConfig({ TF_BACKEND_USER: "ci", TF_BACKEND_PASSWORD: "x" })).toThrow(/R2_BUCKET.*R2_ACCOUNT_ID or R2_ENDPOINT.*R2_ACCESS_KEY_ID.*R2_SECRET_ACCESS_KEY/);
  });

  it("rejects an invalid PORT", () => {
    for (const PORT of ["abc", "-1", "70000", "1.5"]) {
      expect(() => loadBackendConfig({ ...base, PORT })).toThrow(/PORT/);
    }
  });

  it("never puts secret values in the error message", () => {
    try {
      loadBackendConfig({ ...base, R2_BUCKET: undefined, PORT: "abc" });
    } catch (e) {
      expect(String(e)).not.toContain("s3cret");
      expect(String(e)).not.toContain("secret");
    }
  });
});
```

- [x] **Step 2: Run it to see it fail**

Run: `npm test -w @ver2/tf-backend -- config`
Expected: FAIL, `Failed to resolve import "../src/config.js"`.

- [x] **Step 3: Implement `config.ts`**

`tf-backend/src/config.ts`:

```ts
import { ConfigurationError } from "@ver2/sdk";
import type { Credentials } from "./auth.js";

export interface BackendConfig {
  bucket: string;
  accountId?: string;
  endpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
  namespace?: string;
  credentials: Credentials;
  prefix: string;
  host: string;
  port: number;
}

export function loadBackendConfig(env: Record<string, string | undefined>): BackendConfig {
  const missing: string[] = [];
  if (!env.R2_BUCKET) missing.push("R2_BUCKET");
  if (!env.R2_ACCOUNT_ID && !env.R2_ENDPOINT) missing.push("R2_ACCOUNT_ID or R2_ENDPOINT");
  if (!env.R2_ACCESS_KEY_ID) missing.push("R2_ACCESS_KEY_ID");
  if (!env.R2_SECRET_ACCESS_KEY) missing.push("R2_SECRET_ACCESS_KEY");
  if (!env.TF_BACKEND_USER) missing.push("TF_BACKEND_USER");
  if (!env.TF_BACKEND_PASSWORD) missing.push("TF_BACKEND_PASSWORD");
  if (missing.length > 0) throw new ConfigurationError(`Missing configuration: ${missing.join(", ")}.`);

  const port = env.PORT === undefined || env.PORT === "" ? 8080 : Number(env.PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigurationError("PORT must be an integer between 0 and 65535.");
  }
  return {
    bucket: env.R2_BUCKET as string,
    accountId: env.R2_ACCOUNT_ID || undefined,
    endpoint: env.R2_ENDPOINT || undefined,
    accessKeyId: env.R2_ACCESS_KEY_ID as string,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY as string,
    namespace: env.VER2_NAMESPACE || undefined,
    credentials: { username: env.TF_BACKEND_USER as string, password: env.TF_BACKEND_PASSWORD as string },
    prefix: env.TF_BACKEND_PREFIX || "tfstate/",
    host: env.HOST || "127.0.0.1",
    port,
  };
}
```

- [x] **Step 4: Run it to see it pass**

Run: `npm test -w @ver2/tf-backend -- config`
Expected: 6 tests pass.

- [x] **Step 5: Implement the bin**

`tf-backend/src/main.ts`:

```ts
#!/usr/bin/env node
import { S3ObjectStore } from "@ver2/sdk/s3";
import { loadBackendConfig } from "./config.js";
import { createHandler } from "./handler.js";
import { serve } from "./node.js";

try {
  const config = loadBackendConfig(process.env);
  const store = new S3ObjectStore({
    bucket: config.bucket,
    accountId: config.accountId,
    endpoint: config.endpoint,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
  });
  const handler = createHandler({
    store,
    credentials: config.credentials,
    namespace: config.namespace,
    prefix: config.prefix,
    log: (line) => console.log(line),
  });
  const server = await serve(handler, { port: config.port, host: config.host });
  console.log(`ver2-tf-backend listening on http://${config.host}:${config.port} (prefix ${config.prefix})`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => server.close());
} catch (e) {
  // Configuration errors name variables, never values.
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
}
```

- [x] **Step 6: Export the Node pieces**

`tf-backend/src/index.ts`:

```ts
export { type Credentials } from "./auth.js";
export { type BackendConfig, loadBackendConfig } from "./config.js";
export { type BackendOptions, createHandler, type Handler } from "./handler.js";
export { serve } from "./node.js";
```

- [x] **Step 7: Build and smoke-test the bin**

Run: `npm run build -w @ver2/tf-backend`
Expected: exits 0; `tf-backend/dist/main.js` starts with `#!/usr/bin/env node`.

Run: `node tf-backend/dist/main.js`
Expected (no env set): prints `Missing configuration: R2_BUCKET, R2_ACCOUNT_ID or R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, TF_BACKEND_USER, TF_BACKEND_PASSWORD.` and exits 1.

- [x] **Step 8: Commit**

```bash
git add tf-backend/src tf-backend/test
git commit -m "feat(tf-backend): environment config and the ver2-tf-backend bin"
```

---

### Task 11: Runtime-agnostic guard

The handler core must run on Workers later, so no core file may import `node:*`.

**Files:**
- Test: `tf-backend/test/runtime-agnostic.test.ts`

- [x] **Step 1: Write the test**

`tf-backend/test/runtime-agnostic.test.ts`:

```ts
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");
// The only files allowed to touch Node: the adapter, the env loader and the bin.
const NODE_ONLY = new Set(["node.ts", "config.ts", "main.ts", "index.ts"]);

const forbidden: [string, RegExp][] = [
  ["node builtin import", /(from|import)\s*\(?\s*(["'])(node:[^"']+|fs|path|crypto|os|stream|http|https|url|util|child_process|zlib|net|tls|events|buffer)(\/[^"']*)?\2/],
  ["require(", /require\(/],
  ["Buffer", /\bBuffer\b/],
  ["process.", /\bprocess\./],
  ["__dirname", /\b__dirname\b/],
];

const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

describe("tf-backend core is runtime-agnostic", () => {
  const files = readdirSync(SRC).filter((f) => f.endsWith(".ts") && !NODE_ONLY.has(f));

  it("scans the core files", () => {
    expect(files).toEqual(expect.arrayContaining(["handler.ts", "state.ts", "lock.ts", "lock-handlers.ts", "auth.ts", "errors.ts"]));
  });

  for (const file of files) {
    it(`${file} uses no Node APIs`, () => {
      const code = stripComments(readFileSync(join(SRC, file), "utf8"));
      for (const [label, re] of forbidden) expect(code, `${file}: ${label}`).not.toMatch(re);
    });
  }
});
```

`index.ts` is excluded because it re-exports the Node adapter; the Workers entry will import `handler.ts` directly.

- [x] **Step 2: Run it**

Run: `npm test -w @ver2/tf-backend -- runtime-agnostic`
Expected: passes. If a core file trips a pattern (for example a stray `Buffer`), fix the file, not the test.

- [x] **Step 3: Commit**

```bash
git add tf-backend/test/runtime-agnostic.test.ts
git commit -m "test(tf-backend): keep the handler core free of Node APIs"
```

---

### Task 12: Docs

**Files:**
- Create: `tf-backend/README.md`
- Modify: `AGENTS.md` (repository layout), `README.md` (packages table)

- [x] **Step 1: Write `tf-backend/README.md`**

````markdown
# @ver2/tf-backend

A [Terraform / OpenTofu `http` backend](https://developer.hashicorp.com/terraform/language/backend/http) that stores state in Cloudflare R2 through [veR2](../README.md). Every state write becomes an immutable version you can list and restore, and Terraform never holds your bucket credentials.

> **Status: pre-alpha.** Spec: `docs/superpowers/specs/2026-12-18-ver2-tf-backend.md`.

## Run it

```bash
npm i -g @ver2/tf-backend

export R2_ACCOUNT_ID=… R2_BUCKET=… R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=…
export TF_BACKEND_USER=ci TF_BACKEND_PASSWORD='a long random password'
ver2-tf-backend            # listens on 127.0.0.1:8080
```

Put TLS in front of it (reverse proxy) for anything beyond loopback. The service refuses to start without `TF_BACKEND_USER` and `TF_BACKEND_PASSWORD`.

| Variable | Meaning |
|---|---|
| `R2_ACCOUNT_ID` (or `R2_ENDPOINT`), `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Bucket credentials, held only by this service |
| `TF_BACKEND_USER`, `TF_BACKEND_PASSWORD` | What Terraform must present |
| `TF_BACKEND_PREFIX` | Key prefix for states. Default `tfstate/` |
| `VER2_NAMESPACE` | veR2's reserved prefix. Default `.ver2` |
| `HOST`, `PORT` | Listen address. Default `127.0.0.1:8080` |

## Use it from Terraform

```hcl
terraform {
  backend "http" {
    address        = "https://tf.example.com/states/prod"
    lock_address   = "https://tf.example.com/states/prod/lock"
    unlock_address = "https://tf.example.com/states/prod/lock"
    lock_method    = "LOCK"
    unlock_method  = "UNLOCK"
    # username / password: set TF_HTTP_USERNAME and TF_HTTP_PASSWORD
  }
}
```

One `address` is one state (the `http` backend has no workspaces). A state named `prod` is stored at `<prefix>prod`, for example `tfstate/prod`. A state cannot be named `lock`.

## History and restore

State is a normal veR2 key, so the CLI works on it with the **same bucket credentials the service uses** (run it where those credentials live, not from CI):

```bash
ver2 versions tfstate/prod
ver2 restore tfstate/prod <versionId>
```

## Limitations

- Terraform/OpenTofu only. Other S3 clients still bypass veR2.
- No lock expiry: a crashed run needs `terraform force-unlock <id>`.
- One credential set can reach every state under the prefix.
- History is unbounded until retention lands (#4). State is plain text in R2 until opt-in encryption lands (#5).
- A direct `DeleteObject` by anyone holding R2 credentials still destroys history. Give Terraform and CI no bucket credentials at all.
````

- [x] **Step 2: Update `AGENTS.md` and the root `README.md`**

In `AGENTS.md`, the "Repository layout" block, add after the `cli/` line:

```
tf-backend/   @ver2/tf-backend: Terraform/OpenTofu http backend (thin service over the SDK)
```

In `README.md`, the packages table near line 62, add after the `cli/` row:

```
| `tf-backend/` | `@ver2/tf-backend`: Terraform / OpenTofu `http` backend |
```

Keep the alignment of the existing table.

- [x] **Step 3: Commit**

```bash
git add tf-backend/README.md AGENTS.md README.md
git commit -m "docs(tf-backend): README and repository layout"
```

---

## Implementation notes (Tasks 1-12, done 2026-12-18)

Where the code differs from the plan above:

- `src/digest.ts`: `sha256` / `sha256Hex` take `Uint8Array<ArrayBuffer> | string`. `Uint8Array<ArrayBufferLike>` is not a valid WebCrypto `BufferSource`, and `npm run typecheck` rejects it.
- `test/handler.test.ts`: `/states/%2E%2E` is not a 400. `new URL` resolves a bare dot segment before the handler sees it, so the path becomes `/` and the answer is 404 with no storage call. The test now asserts that separately; the encoded dot segments inside a name (`a%2F..%2Fb`) are still 400.
- `test/node.test.ts`: the plan's conditional "unparseable request target" test (`if (res)`) could pass without asserting anything. It is replaced by a raw-socket test that asserts a `400` with the handler's own `bad request` body.
- `test/config.test.ts`: the "never puts secret values in the error message" test fails if nothing throws, instead of passing vacuously.
- `test/runtime-agnostic.test.ts`: adds a check that the forbidden patterns actually match what they claim to.
- Task 8's crash tests all passed unmodified against the engine, including the two lost-response cases (a thrown plain `Error` leaves the op pending, so the retry within the lease is `503`).

Task 13 (manual end-to-end), run 2026-12-18 with **Terraform 1.16.5** (OpenTofu was not installed) against the built handler over real HTTP, with `MemoryObjectStore` behind it. That first run used `MemoryObjectStore` behind the handler; the R2 run is below.

- `init` + `apply`: `GET` 404, `LOCK` 200, `POST ?ID=<lock id>` 200, `UNLOCK` 200 (with the 207-byte lock info). One version recorded.
- A changed `apply` recorded a second version; an unchanged `apply` recorded none (the no-op skip works with a real client).
- A lock held by another party: `apply` failed with `423` and Terraform printed the holder's lock info.
- **`terraform force-unlock` sends `UNLOCK` with an empty body** (0 bytes) and gets `200`. The empty-body assumption holds.
- Force-unlock **during** an `apply` (a 12 s `local-exec`): the run's final `POST ?ID=…` was refused with `409`, Terraform reported "Failed to save state", wrote `errored.tfstate`, and history was unchanged.

Second run, same day, against **real R2** (a dedicated test bucket) with the built `ver2-tf-backend` bin and the built `ver2` CLI:

- `npm test -w @ver2/sdk -- integration`: **24 passed** (the `ObjectStore` contract suite, including the `cf-copy-destination-*`, `If-Match` and `If-None-Match` cases, and the engine tests).
- Terraform 1.16.5 `init` + three `apply`s (create, change, unchanged): `LOCK` / `POST` / `UNLOCK` as expected, two versions recorded, the unchanged apply wrote nothing.
- A held lock made `apply` fail with `423`; `terraform force-unlock` released it.
- `ver2 versions` listed the history; `ver2 restore` of the oldest version made the backend serve serial 1 / tag "one" again instead of serial 2 / "two".
- Force-unlock during a running `apply`: the final state write was refused (`409`), Terraform wrote `errored.tfstate`, history was unchanged.
- The bucket was empty before and was emptied again afterwards.

Not covered: OpenTofu, and a Worker deployment (Phase 4). Task 14's push and PR are pending the owner's review of the specs.

### Task 13: Manual end-to-end against real R2 and OpenTofu

This task is manual: it needs a dedicated test bucket and an OpenTofu or Terraform binary. It exists to confirm the two things the unit tests assume about the Terraform client.

**Files:**
- Modify: `docs/research/r2-behavior.md` (only if a new R2 behavior shows up)

- [ ] **Step 1: Start the service against the test bucket**

```bash
export R2_ACCOUNT_ID=… R2_BUCKET=<dedicated test bucket> R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=…
export TF_BACKEND_USER=ci TF_BACKEND_PASSWORD=test-password TF_BACKEND_PREFIX=ver2-it/tf-e2e/
node tf-backend/dist/main.js
```

- [ ] **Step 2: Use it from OpenTofu**

In a scratch directory with a `terraform_data` resource only (no real infrastructure), configure the `http` backend as in the README, then:

```bash
export TF_HTTP_USERNAME=ci TF_HTTP_PASSWORD=test-password
tofu init
tofu apply -auto-approve
```

Expected: the service log shows `LOCK`, `GET`, `POST`, `UNLOCK` lines with status 200. Change the resource and `tofu apply` again, then check history:

```bash
ver2 versions ver2-it/tf-e2e/prod
```

Expected: two `put` versions.

- [ ] **Step 3: Confirm the `force-unlock` assumption**

Hold a lock from one shell (`tofu apply` paused at the approval prompt), then from a second shell:

```bash
tofu force-unlock -force <ID printed by the first shell>
```

Expected: the service log shows an `UNLOCK` with status 200 and the lock object disappears. Record whether the request body was empty. If the client sent the ID in the body instead, the empty-body assumption in the spec and in `LockStore.release` is wrong: fix the spec and handler and add a test before merging.

- [ ] **Step 4: Confirm a lost lock is refused**

With the first shell's apply still paused, force-unlock from the second shell, then answer `yes` in the first. Expected: the first run's state push is refused (`409`) and Terraform reports an error rather than overwriting.

- [ ] **Step 5: Clean up and record**

Delete everything under `ver2-it/tf-e2e/` and `.ver2/` entries created for it from the test bucket. If any step revealed R2 behavior not yet in `docs/research/r2-behavior.md`, add an observation there (per `AGENTS.md` invariant 9). Do not commit probe output or bucket names.

---

### Task 14: Final verification and PR

- [ ] **Step 1: Full test run**

Run: `npm test`
Expected: all workspaces pass; R2 integration tests skip without credentials. Report the actual counts.

- [ ] **Step 2: Typecheck and build**

Run: `npm run typecheck` then `npm run build`
Expected: both exit 0 with no errors.

- [ ] **Step 3: Check nothing sensitive is staged**

Run: `git status --short` and `git diff --cached --name-only`
Expected: no `.env*` files, no `testbench/` output, no bucket names.

- [ ] **Step 4: Open the PR**

```bash
git push -u origin feat/tf-backend
gh pr create --base main --title "feat(tf-backend): Terraform http backend (@ver2/tf-backend)" --body "$(cat <<'EOF'
## Summary
- Adds `@ver2/tf-backend`: a Terraform/OpenTofu `http` backend that stores state through `@ver2/sdk`, so every write is a restorable version and only the service holds R2 credentials.
- Separate lock objects (no manifest lease), basic auth, runtime-agnostic Fetch handler with a Node adapter and `ver2-tf-backend` bin.
- Spec: `docs/superpowers/specs/2026-12-18-ver2-tf-backend.md`. Pruning (#4) and encryption (#5) are deferred.

## Test plan
- `npm test` and `npm run typecheck` (paste the output).
- R2 integration tests: state whether they were run.
- Manual OpenTofu end-to-end (Task 13): state whether it was run and what `force-unlock` sent.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)"
```

The PR must say whether R2 integration tests and the manual end-to-end were run.

---

## Self-Review

**Spec coverage**

| Spec section | Task |
|---|---|
| http backend contract (GET/POST/DELETE/LOCK/UNLOCK) | 5, 6, 7 |
| State keys, `canonicalKey`, `lock` route rule | 5 |
| GET reads the live object | 7 |
| POST: lock guard, no-op skip (live **and** latest version), `put` | 7 |
| DELETE keeps history | 7 |
| Error mapping | 3 |
| Locking: separate object, create-only acquire, release, force-unlock (empty body), write checks incl. lost lock | 4, 6, 7 |
| Authentication (basic, constant-time, refuse to start, no I/O before auth) | 2, 5, 10 |
| Hosting: Fetch core + Node adapter, loopback default | 9, 10, 11 |
| Package layout and env vars | 1, 10, 12 |
| Testing list (protocol, locking, auth, key policy, crash paths) | 4–9 |
| Contract suite | Not needed: existing case "put ifNoneMatch '*' only creates" covers it (spec updated) |
| Manual end-to-end | 13 |
| Limitations | 12 (README) |

Gaps: `Content-MD5` is intentionally ignored (spec). Request-body size is capped at 64 MiB with a `413`, which the spec did not list; it is a safety limit for Phase 1's in-memory buffering.

**Placeholder scan:** no TBD/TODO/"similar to". Task 8 step 2 and Task 13 step 3 describe a conditional outcome and give the exact action for each.

**Type consistency:** `Deps` (Task 5) is used by `lock-handlers.ts` and `state.ts` with fields `ver2`, `store`, `locks`, `prefix`, `policy`, `maxBodyBytes`. `LockStore.acquire` returns `{acquired}`; `release` returns `{released}`; `lockId(body)` returns `string | null`; `guardWrite(deps, key, id)` returns `Response | null`. `makeBackend()` returns `{ store, handler, ver2, call }` and is used with that shape in Tasks 5–8. `sha256Hex` accepts `Uint8Array | string` (used with both).

**Known risk:** the `terraform force-unlock` empty-body behavior is an assumption about the Terraform client, verified only in Task 13. Everything else is covered by unit tests against `MemoryObjectStore`.
