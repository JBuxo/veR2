# veR2 Phase 3: SQL metadata stores

**Status:** Draft for review · **Date:** 2026-12-18 · **Depends on:** `2026-10-13-ver2-architecture.md`

## Goal

Keep manifests in SQLite, Postgres or D1 instead of R2, so history can be queried across keys ("what changed today"), and long histories stop costing a whole-manifest rewrite in object storage.

## What exists

`MetadataStore` is already the seam: `read(key)`, `write(key, manifest, expectedRev)` (compare-and-swap) and `list`. The engine is identical across stores. Phase 1 ships `ObjectStoreManifests`, whose revision is the object's ETag. `sdk/test/meta/manifests.test.ts` tests it; there is no shared contract suite yet.

## Package boundary

`sdk/src` must stay runtime-agnostic (invariant 8, enforced by a test) and dependency-light. The SQLite adapter uses `node:sqlite` and the Postgres adapter needs a driver, so SQL adapters **do not go into `@ver2/sdk`**. They live in a new package:

```
meta/   @ver2/meta: SqliteMetadata · PostgresMetadata · D1Metadata + `ver2 meta` commands' library code
```

`@ver2/meta` depends on `@ver2/sdk` and nothing else at install time. Drivers are optional peers: `node:sqlite` needs none, Postgres uses a driver the user installs (`pg` or `postgres`), and D1 over HTTP uses `fetch` (no dependency). **Decision for the owner:** which Postgres driver to support first (`pg` is the most common).

The `ver2 meta …` CLI commands (below) are added to `@ver2/cli`, which loads `@ver2/meta` lazily so users of the Lite tier install nothing extra.

## Schema

One logical table of manifests plus a denormalized table for cross-key queries, written in the **same transaction**:

```sql
CREATE TABLE ver2_manifests (
  bucket     TEXT    NOT NULL,
  key        TEXT    NOT NULL,
  rev        INTEGER NOT NULL,          -- monotonic counter, not content-derived
  body       TEXT    NOT NULL,          -- the Manifest JSON (jsonb on Postgres)
  updated_at TEXT    NOT NULL,
  PRIMARY KEY (bucket, key)
);

CREATE TABLE ver2_versions (
  bucket TEXT NOT NULL, key TEXT NOT NULL, version_id TEXT NOT NULL,
  kind TEXT NOT NULL, source TEXT NOT NULL,
  sha256 TEXT, size INTEGER, created_at TEXT NOT NULL,
  PRIMARY KEY (bucket, key, version_id)
);
CREATE INDEX ver2_versions_created ON ver2_versions (bucket, created_at);

CREATE TABLE ver2_schema (version INTEGER NOT NULL);
```

`bucket` is part of every key so one database can serve several buckets (used by Phase 5 multi-bucket).

`write` is `UPDATE ver2_manifests SET body = ?, rev = rev + 1 … WHERE bucket = ? AND key = ? AND rev = ?` (or `INSERT` when `expectedRev` is null and the row is absent); zero rows affected is `MetaConflictError`. Because `rev` is a real counter, the SQL stores give true exclusivity, unlike the ETag-derived revisions the interface documents as possibly repeating. The engine does not rely on that (it still carries `opId`), but nothing breaks if it does.

## Source of truth and the R2 mirror

Principle 3: **R2 is always enough to recover.** A SQL-only manifest would break it. The Team tier therefore keeps a **mirror**: after each SQL commit the manifest is also written to `<ns>/m/<key>` in R2 (the Lite layout), best-effort.

- The mirror is **not** a second authority. Reads and CAS use SQL.
- A crash between the SQL commit and the mirror write leaves the mirror one operation behind. Version objects are intact, so the next write (or `ver2 meta sync`) rewrites the mirror; a rebuild from a stale mirror loses at most the last record, and adoption of the live object recovers its bytes.
- Rebuilding manifests from version objects alone is **not** possible: promote copies version objects to the live key preserving all metadata, so veR2 cannot tag version objects with its own metadata without polluting live objects (invariant 1). Rebuild therefore reads the mirror.

## CLI

| Command | Does |
|---|---|
| `ver2 meta migrate --to sqlite:./ver2.db` | Copy every manifest from R2 into SQL, verify counts, then switch the config |
| `ver2 meta rebuild` | Recreate SQL manifests from the R2 mirror |
| `ver2 meta sync` | Rewrite stale mirror objects from SQL |
| `ver2 meta changed --since <time>` | Cross-key query over `ver2_versions` |
| `ver2 meta check` | Compare SQL against the mirror and report drift |

## Concurrency and the lease

Unchanged: the engine's pending-op journal and 60 s lease live in the manifest body. SQL adds one useful property: reads inside the write transaction are consistent, so the engine's read-modify-CAS loop can use `SELECT … FOR UPDATE` on Postgres. That is an optimization, not a correctness requirement.

## Testing

1. **A shared `MetadataStore` contract suite** (new, `sdk/test/meta/contract.ts`), run against `ObjectStoreManifests`, then each SQL adapter: read-missing, first write with `expectedRev: null`, stale-rev conflict, 8 racers → one winner, `list` prefix and paging, schema validation of corrupt bodies.
2. The engine's existing tests run against each store (parameterize `setup()` in `sdk/test/helpers.ts`).
3. Crash paths: crash between SQL commit and mirror write; mirror unavailable; migrate interrupted halfway (idempotent, resumable).
4. SQLite on `:memory:` in CI; Postgres via a service container; D1 via the HTTP API against a test database (skipped without credentials, like the R2 tests).

## Probes / unknowns

- `node:sqlite` is experimental in Node 22 and stable later; `engines` is `>=22`. The adapter must feature-detect and fail with a clear `ConfigurationError`.
- D1 over HTTP: per-request latency, row-size limit versus large manifests, whether `UPDATE … WHERE rev = ?` reports changed rows reliably through the REST API.

## Limitations

- A very long history still means a whole-manifest read per operation. SQL removes the object-storage rewrite cost but not the size. Real fixes are retention (see `2026-12-18-ver2-retention.md`) and, if needed, segmented history (a head manifest plus chunks) as a future `MetadataStore` extension.
- The mirror is best-effort and eventually consistent with SQL.
