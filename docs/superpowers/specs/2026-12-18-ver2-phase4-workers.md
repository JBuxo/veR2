# veR2 Phase 4: Workers `R2Bucket` binding driver

**Status:** Draft for review · **Date:** 2026-12-18 · **Depends on:** `2026-10-13-ver2-architecture.md` · **Unblocks:** running `@ver2/tf-backend` on a Worker

## Goal

Run the veR2 engine inside Cloudflare Workers against an `R2Bucket` binding, with no S3 credentials and no AWS SDK.

## What already works

The engine is runtime-agnostic by rule (invariant 8, enforced by `sdk/test/runtime-agnostic.test.ts`): Web Streams, `Uint8Array`, `@noble/hashes`. Only the storage driver is missing. `ObjectStoreManifests` and every engine file need no change to *run*; the open work is the **semantic gap** between the S3 API and the binding.

## Driver

```ts
// @ver2/sdk/r2-binding  (new subpath export, no new dependency)
export class R2BindingStore implements ObjectStore {
  constructor(bucket: R2BucketLike);
}
```

`R2BucketLike` is a small structural interface declared in the SDK (the methods and result fields used: `head`, `get`, `put`, `delete`, `list`, and the `onlyIf` / `httpMetadata` / `customMetadata` shapes). The SDK does **not** depend on `@cloudflare/workers-types`; a real `R2Bucket` satisfies the structural type.

| `ObjectStore` | Binding |
|---|---|
| `head` | `bucket.head(key)` → `ObjectInfo` or `null` |
| `get(key, {ifMatch})` | `bucket.get(key, { onlyIf: { etagMatches } })`; a result without a body means the precondition failed → `precondition-failed` |
| `put(key, body, {ifMatch, ifNoneMatch})` | `bucket.put(key, body, { onlyIf, httpMetadata, customMetadata })`; a `null` result means the precondition failed |
| `delete` | `bucket.delete(key)` |
| `list` | `bucket.list({ prefix, cursor, limit })` |
| `copy` | **absent**: see below |

Headers map between `ObjectHeaders` and `httpMetadata` / `customMetadata`. Failures are mapped to `StoreError`.

## The copy gap

The binding has no server-side `CopyObject`, so the engine's three guarded copies (adopt a direct write, promote a version to live, restore) cannot use `cf-copy-*` headers. The architecture spec already decided: **stream the bytes**.

`ObjectStore` gains a capability flag:

```ts
interface ObjectStore {
  readonly capabilities: { serverSideCopy: boolean };
  copy?(...): ...;                       // present only when serverSideCopy
  copyStreamed?(...): ...;               // present when it is not
}
```

The engine's `promote`, adoption and restore call a single store-level `guardedCopy(source, dest, guards)` with the same guard semantics; each driver implements it its own way:

- **S3 / memory:** the existing `copy` with `sourceIfMatch`, `destIfMatch` / `destIfNoneMatch`.
- **Binding:** `get(source, { onlyIf: etagMatches })` → `put(dest, stream, { onlyIf })`, where the destination guard is `etagMatches: expectedLiveEtag` (or `etagDoesNotMatch: "*"`-style create-only for an absent destination; exact form to be confirmed by probe).

The streamed copy is **not atomic**: the source can change between the GET and the PUT. That is acceptable for the same reason it is safe today: version objects are immutable and keyed by a fresh ULID, and the *destination* guard (the part that prevents clobbering a direct write) is enforced by the PUT's `onlyIf`. Adoption copies *from the live key* use `get(..., onlyIf etagMatches)` so a changed source fails the copy instead of being adopted half-way.

### ETag consequences

A streamed copy of a multipart-uploaded object produces a new single-part ETag, the same effect R2 already shows for a server-side copy of a multipart object (verified in `r2-behavior.md`). The engine's evidence `sameContent` (ETag **and** headers) currently assumes a copy keeps the ETag for single-part sources. For the binding driver, `guardedCopy` returns the destination's resulting ETag and the engine records that as `liveEtag`; recovery's "live has the version's content" check must compare **bytes**, not the source ETag, whenever the driver reports `serverSideCopy: false`. This is the main engine change in this phase, and it needs the full crash-path test matrix.

## Probes required before implementation (invariant 9)

Record each in `docs/research/r2-behavior.md` and add a contract case. None of these is assumed:

1. `put` with `onlyIf: { etagMatches }` on a **missing** key: result and whether anything is written (the S3 API returns 412 and writes nothing).
2. `put` create-only: the exact `onlyIf` form that means "only if absent" (equivalent of `If-None-Match: *`), including 8 concurrent racers → exactly one winner.
3. `get` with a failing `onlyIf`: confirm it returns metadata without a body and that no body needs cancelling.
4. `put` of a `ReadableStream` without a known length: allowed, or does it need `FixedLengthStream`? Behavior above the Worker request body limits.
5. Per-key write rate (429-equivalent) through the binding, and what error it surfaces.
6. Whether an aborted `put` can land anyway (the ambiguity the journal relies on).
7. `list` ordering, cursor and `limit` behavior versus the S3 API.

## Runtime limits to design for

- **Subrequests:** a veR2 `put` is about 6 R2 operations; free-plan Workers cap subrequests per invocation (50), paid plans allow far more. Document the minimum plan.
- **CPU time:** hashing a large body with `@noble/hashes` in JavaScript is CPU-bound. Workers expose a native `crypto.DigestStream`. Add an optional `hasher` hook (default: noble) that the Workers entry points can swap for `DigestStream`, probe-tested for equal digests. Large objects remain a Phase 2 concern.
- **Memory:** 128 MB per isolate. Phase 1's buffered `put` caps practical object size well below the S3 driver's 5 GiB; streaming (Phase 2) is the real fix.

## Testing

- The `ObjectStore` contract suite (`sdk/test/storage/contract.ts`) runs against the binding too. Add the new probe cases to it so the memory fake cannot drift.
- Test environments: **Miniflare / `@cloudflare/vitest-pool-workers`** for fast local runs, plus a small deployed test Worker against a real bucket for the evidence runs. The Workers pool is a new dev dependency; to keep the root install light, put these tests in their own workspace (`sdk-workers-tests/`) that the default `npm test` skips unless opted in. **Decision for the owner.**
- Engine tests for `guardedCopy` with `serverSideCopy: false`: crash before the PUT, crash after it but before commit, a direct write racing the promote, a changed source mid-copy.

## Deliverables

1. Probe runs and `r2-behavior.md` entries.
2. `ObjectStore` capability flag, `guardedCopy`, and the engine change to byte-based evidence.
3. `R2BindingStore` and `R2BucketLike`, exported from `@ver2/sdk/r2-binding`.
4. Contract cases and the Workers test workspace.
5. `@ver2/tf-backend` Worker entry (`src/worker.ts`: `export default { fetch }` building `createHandler` with `R2BindingStore(env.BUCKET)` and credentials from Worker secrets), with a short deploy guide.

## Limitations

- Streamed copies cost more bandwidth and CPU than server-side copies and are bounded by Worker limits.
- Everything in the architecture spec's documented limitations still applies.
