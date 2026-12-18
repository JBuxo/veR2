# veR2 Phase 2: Large objects

**Status:** Draft for review · **Date:** 2026-12-18 · **Depends on:** `2026-10-13-ver2-architecture.md`

## Goal

Write and promote objects without holding them in memory, and let browsers upload straight to R2 without veR2 sitting in the data path.

## Why

Phase 1's `put` takes `Uint8Array | string`, hashes it, and issues one `PutObject`: the whole body lives in memory and the object is capped at 5 GiB. That is fine for config and state files and wrong for media, backups and datasets. The read path is already streaming (`download` pipes through a verifying `TransformStream`).

## Scope

1. **Streaming `put`** with bounded memory, using multipart upload for the version object.
2. **Guarded promote of large objects**, which is where multipart makes R2 behave differently.
3. **Staged uploads** for browser presigned `PUT`, finished with `commit`.

Out of scope: range reads with integrity verification, parallel part upload tuning, resumable uploads across processes.

## 1. Streaming `put`

```ts
put(key, data: Uint8Array | string | ReadableStream<Uint8Array>, options?: { headers?, size? }): Promise<PutResult>
```

Today's order is: hash, build the record, upload the version object (fresh ULID key, no lock needed), claim, promote, commit. The upload already happens **before** the claim, so for a stream the hash can be computed *while* uploading and only the record construction moves after the upload:

1. Validate the key. `versionId` and `objectKey` are fresh.
2. Tee the stream through an incremental SHA-256 (the existing `sha256.create()` path) into `ObjectStore.putStream`.
3. When the upload completes, build the `VersionRecord` with `sha256`, `size` and `etag`.
4. Claim, promote, commit: unchanged.

A crash during step 2 leaves an incomplete multipart upload and no manifest change; nothing is journaled yet, so there is nothing to recover. Incomplete multipart uploads cost storage until aborted (see Cleanup).

`ObjectStore` additions:

```ts
putStream(key, body: ReadableStream<Uint8Array>, options?: { headers?, ifNoneMatch?: "*", size?: number }): Promise<{ etag: string; size: number }>;
```

- **S3 driver:** single `PutObject` below a threshold when `size` is known and small; otherwise multipart (`CreateMultipartUpload`, fixed-size parts, `CompleteMultipartUpload`, `AbortMultipartUpload` on failure). R2 requires equal-size non-final parts of at least 5 MiB (verified). `@aws-sdk/lib-storage`'s `Upload` is already known to work with fixed part sizes; use it only if it is acceptable as a dependency of the S3 driver (it is part of the AWS SDK family, so it is a peer like `client-s3`), otherwise implement the part loop directly. **Decision for the owner.**
- **Memory driver:** collects the stream (it is a test fake).
- **Part size:** default 8 MiB; raised automatically so a known `size` stays under the 10,000-part limit.

## 2. Promoting large objects

This is the risky part, because it depends on R2 behavior the project has only partly verified:

- A server-side `CopyObject` of a **multipart** object produces a **new ETag** (verified).
- `CopyObject` is limited to 5 GiB per request on S3; whether R2 enforces the same limit, and what the alternative is (`UploadPartCopy`), is not yet recorded.
- `UploadPartCopy` reassembly keeps the multipart `-N` ETag form (verified), but whether `CompleteMultipartUpload` honors `cf-copy-destination-if-match` / `If-None-Match` is **not verified**. Without a conditional completion, a promote of a very large object cannot be guarded against a racing direct write.

**Decision rule:** support only what can be guarded.

- Objects up to the single-copy limit are promoted with the existing guarded `CopyObject`.
- Larger objects are accepted **only if** the probes below show a guarded multipart completion; otherwise `put` rejects them up front with a clear error (`ObjectTooLarge`) rather than promoting unguarded. This honors invariant 4.

### Evidence after a multipart copy

The engine's `sameContent` evidence is "same ETag and same headers". After a copy of a multipart object the live ETag differs from the version object's ETag, so roll-forward could not prove the outcome (an already-documented limitation for adoption copies). Two options, to be chosen by probe:

- **A.** If R2's new ETag for a copied multipart object is exactly the MD5 of the full content, compute MD5 during the streaming upload (`@noble/hashes` has MD5 in its legacy module), record `expectedLiveEtag` in the pending op before promoting, and recovery can then prove a landed copy by ETag again.
- **B.** Otherwise, evidence for large objects uses size plus headers plus a verification read of the live object (SHA-256 of live == record), accepted as slower but sound.

## 3. Staged uploads

For browsers: the client uploads directly with a presigned URL, so veR2 never proxies the bytes.

```ts
const s = await ver2.stage(key, { contentType, size?, expiresIn?: 900 });
//  → { stageId, url, headers, expiresAt }       client: PUT url (with headers)
await ver2.commit(s.stageId);                    // → PutResult
```

- **Staging object:** `<ns>/s/<stageId>`, created by the client's presigned PUT. `stageId` is a fresh ULID plus a random token so it cannot be guessed. The presigned URL is bound to that exact object key, content type and expiry.
- **Pending stage record:** `stage()` writes `<ns>/s/<stageId>.json` (`{ key, headers, expiresAt }`) with `If-None-Match: *`, so `commit` knows the intended key and headers without trusting the client.
- **`commit`:** reads the staged object as a stream, computes its SHA-256 and size (the client's claim is never trusted), then runs the normal put sequence with the staged object **as the version object**: a guarded copy `<ns>/s/<stageId>` → `<ns>/o/<hash>/<versionId>` (`dest-if-none-match: *`), claim, promote, commit, then delete the staging objects. The promote and commit steps are the existing engine code.
- **Failure and idempotency:** `commit` is journaled like any put, so a retry after a crash settles from evidence. Committing an unknown, expired or already-committed `stageId` returns `StageNotFound`.
- **Presigning:** needs SigV4 query signing. Options: `@aws-sdk/s3-request-presigner` as an *optional* peer of the S3 driver (maintained, well known, in the same family as the SDK already used), or a small hand-written signer over WebCrypto HMAC. Recommendation: the AWS presigner, since hand-rolled signing is exactly the kind of code best left to a maintained library. **Decision for the owner.**

## Cleanup

Three kinds of leftovers can accumulate: incomplete multipart uploads, uncommitted staging objects, and abandoned version objects. Recommended: an R2 lifecycle rule on `<ns>/s/` (delete after 1 day) and abort-incomplete-multipart (R2's default is 7 days), plus the Phase 5 GC for anything the lifecycle misses. The SDK documents the rules but never creates them.

## CLI

`ver2 put <key> <file|->` streams from a file or stdin. `ver2 download` already streams. A `ver2 stage` / `ver2 commit` pair is optional and low priority.

## Probes required (invariant 9)

1. Largest single `CopyObject` R2 accepts; behavior above it.
2. Does `CompleteMultipartUpload` honor `If-None-Match: *` (the architecture spec already asks for this)? Does `UploadPartCopy` / completion honor `cf-copy-destination-if-match`?
3. Is the ETag of a copied multipart object exactly `MD5(content)`?
4. Behavior of an aborted multipart upload that landed anyway; effect of the per-key write limit on parts.
5. Part-size and part-count limits actually enforced.
6. Presigned PUT: do conditional headers (`If-None-Match: *`) in a presigned request work, and does an expired URL fail cleanly?

## Testing

- Memory-bounded property: pipe a synthetic 1 GiB stream through `put` and assert peak heap stays under a fixed ceiling (a test that reads the stream chunk by chunk and counts bytes, not one that allocates the payload).
- Contract cases for `putStream` (size, ETag format, create-only, headers).
- Crash paths per `AGENTS.md`: crash mid-upload (abort, no manifest change), crash after upload before claim, crash after promote before commit, a direct write racing the promote, and the same set for `commit`.
- Integrity: a body whose stream errors mid-way never produces a version; a corrupted staged object is detected because `commit` hashes what is actually stored.

## Limitations

- Large-object support is bounded by what R2 lets us guard (see section 2).
- Presigned uploads cannot enforce a maximum size beyond what the signed `content-length` allows; `commit` rejects objects larger than the configured limit and deletes them.
