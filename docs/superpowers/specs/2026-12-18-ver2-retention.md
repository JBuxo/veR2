# veR2 Retention (pruning)

**Status:** Draft for review · **Date:** 2026-12-18 · **Tracks:** [#4](https://github.com/JBuxo/veR2/issues/4) · **Part of:** Phase 5 (first slice) · **Depends on:** `2026-10-13-ver2-architecture.md`

## Goal

Bound the history of a key. Start with one rule, "keep the last N records", and make it cheap enough to run on every write.

## Why

Every `put` / `delete` / `restore` appends a record to the key's manifest, and every write reads and CAS-rewrites the whole manifest (about 300–400 bytes per record, about 4 MB at 10k records). Latency and the conflict window grow with history. Frequently written keys (Terraform state: one write per apply) hit this first. Version objects also accumulate in the bucket forever.

## Principles

1. **The manifest is the source of truth.** An object is deletable only once no committed manifest references it.
2. **Commit first, delete second.** Shrinking the manifest is one CAS write. Deleting the now-unreferenced objects comes after, and a crash between the two only leaves unreferenced objects, which the architecture spec already documents as harmless and collectable.
3. **Never guess** (invariant 6). If the evidence is missing, skip the deletion and say so.
4. **Never delete what a kept record or a pending op references.**

## Policy

```ts
interface RetentionPolicy {
  /** Keep this many of the newest records. Must be an integer ≥ 1. */
  keepLast: number;
}
```

`keepLast` counts records of every kind (`put`, `delete`, external, restore). A later age-based rule (`keepFor`) extends the same shape; it is out of scope here.

Always kept, regardless of `keepLast`:

- the record named by `manifest.current` (the live version);
- any record referenced by `manifest.pending`;
- any record whose `objectKey` is shared with a kept record (see below).

## Shared objects

A `restore` record reuses the `objectKey` of the version it restores ("no byte copy inside the history"). So several records can point at one object. Pruning a record must therefore delete its object only if **no kept record** references the same `objectKey`. The prune computes the set of `objectKey`s still referenced by kept records and subtracts it from the candidates.

## Algorithm: `prune(key, policy)`

1. `canonicalKey`, then read the manifest and its revision.
2. If `pending` is set: within the lease → `ConcurrencyConflict`; expired → recover first, then continue; stuck → `OperationIncomplete`. Pruning never runs over an unsettled operation.
3. Choose the records to drop: everything older than the newest `keepLast`, minus the always-kept set. Nothing to drop → return.
4. Compute `orphans` = `objectKey`s of dropped records that no kept record references. Verify each with `isOwnVersionObject` (a corrupt manifest must not be able to delete arbitrary objects).
5. CAS-write the manifest without the dropped records. A `MetaConflict` means another writer committed in between: re-read and start again (bounded retries, then `ConcurrencyConflict`).
6. After the commit succeeds, delete each orphan. `DELETE` ignores conditions on R2, which is safe here because version keys are fresh ULIDs that nothing else will ever reference again, and step 5 already removed the last reference.
7. Return `{ dropped: n, deletedObjects: m, failedObjects: [...] }`. A failed delete is reported, not retried blindly; the object stays unreferenced and is collected by GC (see `2026-12-18-ver2-phase5-enterprise.md`).

**Orphan deletion re-reads the manifest.** Step 6 does not trust the plan from step 4: it re-reads the manifest and skips every object a record or the pending operation still references. Without this, a commit that recovery settled without the trim would leave the plan's "orphans" referenced, and deleting them would lose data.

**Races**

- *A concurrent `put`* changes the manifest, so step 5's CAS fails and the prune restarts.
- *A concurrent `restore` of a version being pruned:* if the restore's claim landed first, `pending` is set and step 5's CAS fails; if the prune committed first, the restore finds no such record and fails with `VersionNotFound`. Either way no restore promotes an object that was deleted.
- *Crash after step 5, before step 6:* orphans remain. Nothing references them and nothing is lost.

## Automatic pruning on commit

The commit of a `put`/`delete`/`restore` already CAS-writes the manifest. When `retention` is configured on the client, the commit also drops the surplus records **in the same write**, so retention adds no extra manifest round trip. The orphan deletion (step 6) then runs after the commit and is best-effort: its failure never fails the write that triggered it.

```ts
createVer2({ store, retention: { keepLast: 100 } });
```

Because the commit rewrites the manifest anyway, this also keeps the manifest at a bounded size once a key reaches `keepLast` records.

## Surface

| Where | Addition |
|---|---|
| SDK | `ver2.prune(key, policy?, { dryRun })`, `ver2.pruneAll(policy?, { dryRun })`; `retention` option on `createVer2`; `PruneResult` type |
| CLI | `ver2 prune <key> --keep N [--dry-run]`, `ver2 prune --all --keep N` (iterates `list`) |
| `@ver2/tf-backend` | `TF_BACKEND_KEEP_LAST` environment variable, passed as `retention` |

`--dry-run` runs steps 1–4 and prints what would be dropped and deleted. `keepLast < 1` throws `ConfigurationError`.

## Testing

TDD on `MemoryObjectStore`, with the crash paths required by `AGENTS.md`:

- keeps exactly the newest N; never drops `current`; works on a key with fewer than N records;
- a restore record keeps the object it shares alive after the original record is dropped;
- refuses over a pending op (busy / stuck / expired-then-recovered);
- crash before the manifest commit (nothing changed), crash after it but before the deletes (orphans remain, history is correct, a second prune or GC cleans them);
- a concurrent `put` and a concurrent `restore` racing the prune;
- a manifest whose `objectKey` points outside the key's history is rejected, not deleted;
- auto-prune on commit: manifest size stays bounded, and a failing orphan delete does not fail the `put`.

## Limitations

- Pruned history cannot be recovered. That is the point; `--dry-run` exists for this reason.
- Legal hold is not part of this slice. A held record must be added to the always-kept set when holds land (see the Phase 5 spec); until then do not enable retention on data under a hold obligation.
- Age-based retention (`keepFor`) is not included.
- A direct `DeleteObject` of a version object by someone with bucket credentials is outside veR2's control, as before.
