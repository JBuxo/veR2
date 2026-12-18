# veR2 Terraform Backend

**Status:** Draft for review · **Date:** 2026-12-18 · **Package:** `@ver2/tf-backend` · **Depends on:** `docs/superpowers/specs/2026-10-13-ver2-architecture.md`

## Goal

Versioned, lockable Terraform / OpenTofu state on Cloudflare R2. Every state write becomes an immutable veR2 version, so any earlier state can be listed and restored.

## Why a backend and not just the SDK

Terraform's `s3` backend writes `terraform.tfstate` straight to R2 through the S3 API. veR2 only journals writes that go through the SDK, so a direct write is invisible until the next veR2 write adopts it as an `external` version. Nothing is versioned in between, the state's lock (`<key>.tflock`) is also a direct write, and anyone holding the bucket credentials can delete history.

The fix is to make veR2 the only writer: Terraform talks to a small service over its built-in [`http` backend](https://developer.hashicorp.com/terraform/language/backend/http), and only that service holds bucket credentials.

```
terraform ──HTTP (basic auth)──► @ver2/tf-backend ──► @ver2/sdk ──► R2
  (no bucket credentials)          state + lock           journaled, versioned
```

Rejected alternatives:

- **S3-compatible gateway.** Covers any S3 client, but needs SigV4 verification (including chunked payloads) and a large slice of the S3 API. Too much surface for the one client we care about.
- **R2 event capture.** Works with any client, but it is after the fact: it breaks "claim before write" (architecture invariant 2), loses the intermediate state of back-to-back writes, and cannot preserve deletes because the bytes are already gone.
- **Snapshot after apply** (`terraform state pull | ver2 put`). A backup, not management: Terraform still reads and writes the plain bucket.

## Principles

1. **The SDK stays minimal.** The backend is a separate package. `@ver2/sdk` gains no HTTP, Terraform or auth code, and no new dependency.
2. **Every state write goes through the engine.** No code path in the backend writes to a state key except `Ver2.put` / `Ver2.delete`.
3. **The service is the only holder of bucket credentials.** Terraform authenticates to the backend with its own credentials, never with R2's.
4. **Runtime-agnostic core.** The request handler uses the Fetch API (`Request` → `Response`) only. A thin adapter hosts it on Node today; a Workers adapter follows the Phase 4 binding driver.
5. **Never guess.** Errors the engine cannot settle (`OperationIncomplete`) are surfaced to Terraform as failures, never retried blindly.

## Terraform http backend contract

Terraform configuration:

```hcl
terraform {
  backend "http" {
    address        = "https://tf.example.com/states/prod"
    lock_address   = "https://tf.example.com/states/prod/lock"
    unlock_address = "https://tf.example.com/states/prod/lock"
    username       = "ci"          # or TF_HTTP_USERNAME
    password       = "…"           # or TF_HTTP_PASSWORD
  }
}
```

The `http` backend has no workspaces: one `address` is one state. Different states use different addresses (`/states/prod`, `/states/staging`).

| Request | Meaning | Response |
|---|---|---|
| `GET /states/<name>` | Read state | `200` + body, or `404` if the state does not exist (Terraform treats that as empty) |
| `POST /states/<name>[?ID=<lockId>]` | Write state | `200` |
| `DELETE /states/<name>` | Delete state | `200` |
| `LOCK /states/<name>/lock` | Acquire lock. Body: lock info JSON (`ID`, `Operation`, `Info`, `Who`, `Version`, `Created`, `Path`) | `200`, or `423` with the **existing** lock's JSON when already held |
| `UNLOCK /states/<name>/lock` | Release lock. Body: lock info JSON, or **empty** (see Locking) | `200`, or `409` with the held lock's JSON when the ID in the body does not match |

Terraform allows `LOCK`/`UNLOCK` to be configured as other methods (`lock_method`, `unlock_method`); the backend accepts the defaults only.

`Content-MD5` on `POST` is accepted and ignored (WebCrypto has no MD5). Integrity is covered by TLS on the wire and by veR2's SHA-256 on every stored version.

## State keys

`/states/<name>` maps to the R2 key `<prefix><name>`, where `<prefix>` is configured (default `tfstate/`). `<name>` may contain `/`, but its last segment cannot be `lock`: `/states/<name>/lock` is always the lock route. The full key goes through `canonicalKey` before any I/O, so traversal and the reserved `.ver2/` namespace are rejected with `400`. The live state object stays at that key, unchanged, like any other veR2 object.

## Operations

**GET.** Read the live object at the key directly through the `ObjectStore`, not a version object: it is what a direct reader would see (architecture principle 1), and it includes a direct write that has not been adopted yet. Absent → `404`.

**POST.**
1. Lock check (below). A mismatch → `409`/`423` with the held lock's JSON.
2. If the body is byte-identical to **both** the live object and the latest recorded `put` version (same SHA-256), return `200` without writing. This avoids history noise and spends none of R2's roughly 1 write/s/key budget on no-op pushes. Requiring both means a live object that is not yet recorded (a direct write, or an operation still pending after a crash) is never skipped: the real `put` adopts or recovers it.
3. `Ver2.put(key, body)`.

**DELETE.** Lock check, then `Ver2.delete(key)`. This writes a delete marker; the history stays and the state can be restored with `ver2 restore`.

**Error mapping**

| SDK error | HTTP |
|---|---|
| `ConcurrencyConflict`, retryable `StorageError` (429, 5xx) | `503` + `Retry-After` (Terraform retries) |
| `OperationIncomplete` | `500`, body names the key and says to run `ver2 reconcile`. Not retryable. |
| `InvalidKey` | `400` |
| anything else | `500`, no internals leaked |

## Locking

Terraform's lock is **not** the veR2 manifest lease. The manifest CAS protects a single `put` for seconds; a Terraform lock spans a whole plan/apply and must outlive any lease. It also needs an owner, an ID and `terraform force-unlock`.

The lock is a separate object, `<ns>/locks/<sha256(key)>` (`.ver2/locks/…`), holding the lock-info JSON exactly as Terraform sent it.

- **Acquire:** `PUT` with `If-None-Match: *` (verified exact CAS on R2). `412` → `GET` the object and return `423` with its body.
- **Release:** `GET` the lock; if the request body has an `ID`, it must equal the held one, then `DELETE`. Releasing when no lock is held succeeds (idempotent). R2 ignores conditions on `DELETE`, but only the holder or an operator deletes, and nobody else can acquire while the object exists, so there is no window to lose.
- **`force-unlock`:** Terraform's `http` client re-sends the lock info it stored when it acquired the lock, and a fresh `terraform force-unlock` process has none, so it sends `UNLOCK` with an **empty body** and the ID is not in the request. An empty-body `UNLOCK` therefore releases unconditionally; it is still behind authentication. Verified on 2026-12-18 with Terraform 1.16.5 against this handler: `terraform force-unlock` sent `UNLOCK` with a 0-byte body and got `200`.
- **No expiry.** Like Terraform's own backends, a crashed run leaves the lock until `terraform force-unlock <id>`. A silent timeout could let two applies run at once, which is worse than a stuck lock.
- **Write checks:** `POST`/`DELETE` with an `ID` must match the held lock (`423` with the held lock's JSON otherwise). With no lock held, writes without an `ID` are allowed (`terraform -lock=false`). With a lock held and no `ID`, the write is refused (`423`). With an `ID` but no lock held, the lock was force-unlocked mid-run and another run may have started, so the write is refused (`409`).
- The lock object lives under the reserved namespace, so veR2's key policy keeps it out of user keys, and Phase 5 GC must skip `<ns>/locks/`. The backend writes it through the `ObjectStore`, not `Ver2.put`: it is not versioned.

## Authentication

HTTP basic auth, which is what Terraform's `username`/`password` (or `TF_HTTP_USERNAME`/`TF_HTTP_PASSWORD`) send. The service reads the allowed credentials from its environment and compares in constant time. No credentials configured → the service refuses to start. A request without valid credentials gets `401` before any R2 I/O.

TLS is required for any non-loopback use and is terminated in front of the service (reverse proxy, or Workers). The service logs request method, state name and status, never credentials or state bodies.

Per-state permissions and token rotation are out of scope for the first version: one credential set can access every state under the prefix.

## Hosting

- **Node (first).** `node:http` adapter around the Fetch-API handler, using `S3ObjectStore` from `@ver2/sdk/s3`. Works today with no Phase 4 dependency. Run it anywhere that is not the machine you are protecting (a small VM, a container).
- **Workers (later).** The same handler on a Worker once the Phase 4 `R2Bucket` binding driver exists. No handler changes expected; only a new adapter and driver wiring.

The handler never imports `node:*`; only the Node adapter does.

## Package

```
tf-backend/
  src/
    handler.ts     createHandler({ ver2, store, auth, prefix }) → (Request) => Response
    state.ts       GET / POST / DELETE
    lock.ts        lock object store (acquire / read / release)
    lock-handlers.ts  LOCK / UNLOCK routes and the write guard
    auth.ts        basic auth, constant-time compare
    errors.ts      SDK error → HTTP mapping
    node.ts        node:http adapter
    config.ts      environment → config (Node only)
    main.ts        `ver2-tf-backend` bin (Node only)
  test/
```

Dependencies: `@ver2/sdk` only (peer: `@aws-sdk/client-s3`, as for the CLI). No other runtime dependencies. The Node adapter uses `node:http`.

Configuration (environment, same R2 variables as the CLI):

| Variable | Meaning |
|---|---|
| `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Bucket credentials, held only by this service |
| `TF_BACKEND_USER`, `TF_BACKEND_PASSWORD` | Credentials Terraform must present |
| `TF_BACKEND_PREFIX` | Key prefix for states. Default `tfstate/` |
| `HOST` | Listen address. Default `127.0.0.1` (put TLS termination in front for anything else) |
| `PORT` | Listen port. Default `8080` |

## Testing

Per `AGENTS.md`: TDD, unit tests on `MemoryObjectStore`, handler tested by calling it with `Request` objects (no sockets).

- Protocol: GET 404 then 200, POST round trip, no-op POST writes no version, DELETE then GET 404, DELETE keeps history, restore brings the state back.
- Locking: acquire; second acquire → `423` with the holder's JSON; release with wrong ID refused; release then re-acquire; write with wrong/missing ID refused; `force-unlock` by ID; 8 concurrent LOCK racers → exactly one winner.
- Auth: missing/wrong credentials → `401` with zero store calls; service refuses to start without credentials.
- Key policy: `..`, `.ver2/…`, control characters → `400`.
- Crash paths, via the store's `fault` hook: crash before the put, crash after the put but before commit (retry recovers), a direct write racing a POST. A `stuck` key surfaces as `500` naming `ver2 reconcile`.
- Contract: lock acquire relies only on `If-None-Match: *` create plus reading the existing object after a `412`. The existing contract case "put ifNoneMatch '*' only creates" already covers both against the memory store and R2, so no new case is needed.
- Manual end-to-end with real OpenTofu/Terraform against a dedicated test bucket, recorded in `docs/research/` if it reveals R2 behavior not yet documented. Integration tests that need R2 skip without credentials.

## Documented limitations

- **Terraform/OpenTofu only.** Other S3 clients still bypass veR2.
- **No workspaces.** A limitation of the `http` backend itself.
- **Hot keys.** R2 allows roughly 1 write/s per object. State writes are infrequent and no-op pushes are skipped, but a manifest claim plus commit is two writes to one key, so rapid periodic state pushes during a long apply can see `503`s; Terraform retries them.
- **Unbounded history.** A key's manifest grows with every write, as described in the architecture spec. Retention is tracked in [#4](https://github.com/JBuxo/veR2/issues/4) and is not required to ship the backend.
- **State is plain text.** R2 encrypts at rest only. Opt-in encryption in the backend is tracked in [#5](https://github.com/JBuxo/veR2/issues/5); client-side encryption in the SDK is a follow-up there.
- **No lock expiry.** A crashed run needs `terraform force-unlock`.
- **Single credential set,** no per-state permissions.
- **A direct `DeleteObject` on the bucket by anyone holding R2 credentials still destroys history** (R2 ignores delete conditions). The backend narrows who can do that to the service itself; it should use a token without delete rights on the `.ver2/` objects where R2's token scoping allows it.
- **`Content-MD5` is not verified.**

## Open questions

1. Whether to pull a minimal "keep last N" retention forward if real-world apply frequency makes the manifest slow (see #4).
2. Whether `GET` should read the live object or the current version object. This spec picks live to keep the read path unchanged; the cost is no SHA-256 check on read.
