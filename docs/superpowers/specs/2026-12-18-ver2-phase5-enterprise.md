# veR2 Phase 5: Enterprise

**Status:** Draft for review · **Date:** 2026-12-18 · **Depends on:** `2026-10-13-ver2-architecture.md`, `2026-12-18-ver2-retention.md`

## Goal

What a team that has to answer for its data needs: reclaim storage safely, hold data for legal reasons, record who did what, observe the system, restrict who can do what, and span more than one bucket.

Five independent slices, in the order they should ship:

| Slice | Delivers | Needs |
|---|---|---|
| 5a | Retention | its own spec (`2026-12-18-ver2-retention.md`) |
| 5b | Garbage collection, legal hold, erase | 5a |
| 5c | Authorization, audit and telemetry hooks | nothing |
| 5d | Multi-bucket | Phase 3 (shared SQL metadata keyed by bucket) |

5c can ship before 5b; it is independent. Each slice gets its own plan.

---

## 5b. Garbage collection, legal hold, erase

### Garbage collection

Unreferenced objects accumulate: adoption copies made before a lost claim, version objects of abandoned operations, objects left by a prune whose delete failed, uncommitted staged uploads (Phase 2). The architecture spec lists these as harmless; GC collects them.

`ver2 gc [--dry-run] [--min-age 1h]`

The hard part is that **a fresh, unreferenced object is indistinguishable from an upload in flight**: `put` uploads the version object *before* it claims the key. So:

1. A candidate must be older than `--min-age`, which must exceed the lease plus the longest plausible upload. Default 1 hour; refuse values below the lease.
2. Walk `<ns>/m/` (or the metadata store) to learn the set of keys. For each key skip the whole key if it has a `pending` op, and collect every `objectKey` its manifest references, including the pending record's.
3. List the key's version directory `<ns>/o/<sha256(key)>/` and delete objects not in the referenced set that pass step 1.
4. List `<ns>/o/` for directories whose hash matches **no** known key (a first `put` that never claimed, or a manifest that was lost). These are deleted only after the same age check, and `--dry-run` reports them separately because a missing manifest may be a bug worth a human look rather than silent cleanup.
5. Never touch `<ns>/m/`, `<ns>/locks/` (Terraform locks), or `<ns>/s/` (staged uploads, which have their own expiry).

Every candidate is verified with `isOwnVersionObject` before deletion. R2 ignores conditions on `DELETE`, which is safe for the same reason as in retention: the candidates are old, fresh-ULID objects nothing can reference again.

### Legal hold

A hold prevents deletion of history regardless of retention.

- **Scope:** per key (`holdKey`) and per version (`holdVersion`). A held record is added to retention's "always kept" set and to GC's referenced set, and `purge` refuses it.
- **Storage:** an optional `holds` field on the manifest. **This needs manifest `schema: 2`.** An older client that reads a schema 2 manifest already fails closed (`MANIFEST_INVALID`, "unsupported schema, upgrade veR2"), which is the right behavior here: a client that does not understand holds must not be able to rewrite the manifest and drop them. Schema 1 manifests keep working and upgrade on their next write once holds are enabled. A migration test must prove both directions.
- **Surface:** `ver2.hold(key, { versionId?, reason, actor })`, `ver2.release(key, …)`, and `ver2 hold|release` in the CLI. Holds are recorded as audit events (5c).

### Erase (right to be forgotten)

`ver2.purge(key, { versionIds | all })` hard-deletes versions: manifest first, then objects (the retention algorithm with an explicit selection). It refuses held records, requires an authorization decision (5c) and always emits an audit event. Purging the **live** version also deletes the live object; this is the one place veR2 intentionally breaks the "history survives" guarantee, so it must be explicit (`--confirm-key <key>` in the CLI).

### Testing

Crash paths for GC (crash after listing, crash mid-delete); an in-flight `put` is never collected (age fence); a key with a pending op is skipped; a corrupt manifest cannot cause deletion of an object outside the key's directory; hold survives retention, GC and purge; schema 1 ↔ 2 compatibility.

---

## 5c. Hooks: authorization, audit, telemetry

Three optional hooks on `createVer2`. None adds a dependency.

```ts
createVer2({
  store,
  authorize?: (req: AuthzRequest) => void | Promise<void>,   // throw to deny
  audit?:     { sink: (event: AuditEvent) => void | Promise<void>; required?: boolean },
  telemetry?: Telemetry,
});
```

### Authorization

`AuthzRequest = { actor?: string; action: "put"|"delete"|"restore"|"read"|"list"|"prune"|"gc"|"hold"|"purge"; key?: string; versionId?: string }`.

Called after `canonicalKey` and **before any I/O**, so a denied request costs nothing and leaks nothing. A throw becomes `AuthorizationDeniedError` (`FORBIDDEN`). The actor comes from a per-call option (`ver2.put(key, data, { actor })`) or from a client wrapper `ver2.as(actor)`; the SDK has no notion of users beyond that string. Policy lives entirely in the caller's function.

### Audit

`AuditEvent = { at, actor?, action, key, versionId?, opId, outcome: "started"|"committed"|"failed"|"recovered", detail? }`.

- Events are emitted at claim (`started`), commit (`committed`), failure, and recovery. They are **at least once**: a crash can repeat one, so consumers dedupe on `(opId, outcome)`.
- `required: false` (default): a failing sink is logged through telemetry and the operation proceeds.
- `required: true` (fail-closed): the `started` event must be accepted **before the claim**; if the sink throws, the operation is refused with `AuditUnavailable` and nothing is written. The `committed` event is retried but cannot undo a commit, so it is documented as "delivered after the fact".

### Telemetry

OpenTelemetry would be a dependency, so the SDK defines its own tiny interface and documents an adapter:

```ts
interface Telemetry {
  span<T>(name: string, attrs: Record<string, string | number>, fn: () => Promise<T>): Promise<T>;
  count(name: string, value: number, attrs?: Record<string, string | number>): void;
}
```

Spans: one per public operation and one per R2 request (`store.put`, `store.copy`, …). Counters: operations by outcome, 412 conflicts, 429s, recoveries, stuck ops. A ten-line adapter over `@opentelemetry/api` goes in the docs, not in the package. Attribute values never include keys' contents, credentials or bodies; keys themselves are attributes only when the caller opts in (they can be sensitive).

### Testing

Hooks fire exactly once per outcome on the normal path and are deduplicable after a crash and recovery; a denied request performs zero store calls; `required: true` with a failing sink writes nothing; hook exceptions never corrupt engine state.

---

## 5d. Multi-bucket

- One `Ver2` instance still means one bucket and one namespace. Multi-bucket is a **router** on top, not a change to the engine:

  ```ts
  const group = createVer2Group({ routes: [{ prefix: "media/", ver2: mediaVer2 }, { prefix: "", ver2: defaultVer2 }] });
  group.put("media/a.png", bytes)   // longest matching prefix wins
  ```

- Cross-bucket **moves are not atomic** and are out of scope; a `copy` between buckets is a read plus a put with the usual journal on the destination.
- With shared Postgres metadata (Phase 3) `bucket` is already part of every row's key, so one database can serve all instances. A router never lets a key resolve to two buckets: overlapping prefixes with the same length are a configuration error.
- Authorization and audit events carry the bucket name.

## Cross-cutting limitations

- Everything in the architecture spec's limitations still applies; Phase 5 does not make direct `DeleteObject` by credential holders recoverable. The enterprise answer is to remove delete rights from every principal except the veR2 service.
- Holds are only as strong as the manifest. A principal with raw bucket access can still delete objects directly; holds protect against veR2 clients, not against bucket-level deletion.
