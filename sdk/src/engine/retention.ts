import { ConfigurationError } from "../errors.js";
import type { Manifest, VersionRecord } from "../meta/types.js";
import type { EngineContext } from "./context.js";
import { isOwnVersionObject } from "./evidence.js";

export interface RetentionPolicy {
  /** Keep this many of the newest records (of any kind). An integer of at least 1. */
  keepLast: number;
}

export function validatePolicy(policy: RetentionPolicy): RetentionPolicy {
  if (!Number.isInteger(policy.keepLast) || policy.keepLast < 1) {
    throw new ConfigurationError(`retention.keepLast must be an integer of at least 1, got ${String(policy.keepLast)}`);
  }
  return policy;
}

export interface PrunePlan {
  kept: VersionRecord[];
  dropped: VersionRecord[];
  /** Version objects no kept record or pending operation references, each listed once. */
  orphans: string[];
}

/**
 * Decide what a policy drops. Pure: it only looks at the manifest.
 * Always kept: the `keepLast` newest records and the current version. An object is only an orphan when no kept
 * record and no pending operation uses it: a restore record shares the object of the version it restores.
 */
export function planPrune(manifest: Manifest, policy: RetentionPolicy): PrunePlan {
  const cutoff = manifest.versions.length - policy.keepLast;
  const kept: VersionRecord[] = [];
  const dropped: VersionRecord[] = [];
  manifest.versions.forEach((v, i) => (i >= cutoff || v.versionId === manifest.current ? kept : dropped).push(v));

  const referenced = new Set<string>();
  for (const v of kept) if (v.objectKey) referenced.add(v.objectKey);
  const pendingObject = manifest.pending?.record.objectKey;
  if (pendingObject) referenced.add(pendingObject);

  const orphans = [...new Set(dropped.flatMap((v) => (v.objectKey && !referenced.has(v.objectKey) ? [v.objectKey] : [])))];
  return { kept, dropped, orphans };
}

/** Apply the context's policy to a manifest about to be committed. A no-op when none is configured. */
export function trim(ctx: EngineContext, next: Manifest): { manifest: Manifest; orphans: string[] } {
  if (!ctx.retention) return { manifest: next, orphans: [] };
  const plan = planPrune(next, ctx.retention);
  if (plan.dropped.length === 0) return { manifest: next, orphans: [] };
  return { manifest: { ...next, versions: plan.kept }, orphans: plan.orphans };
}

export interface DeleteReport {
  deleted: string[];
  failed: { objectKey: string; reason: string }[];
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Delete version objects that the *current* manifest no longer references. It re-reads the manifest instead of
 * trusting the caller's plan: a commit can be settled by recovery without the trim, in which case a computed
 * orphan is still referenced. Never throws: pruning must not fail a write that already committed.
 * R2 ignores conditions on DELETE; that is safe here because these keys are fresh ULIDs nothing can reference again.
 */
export async function deleteUnreferenced(ctx: EngineContext, key: string, candidates: string[]): Promise<DeleteReport> {
  const report: DeleteReport = { deleted: [], failed: [] };
  if (candidates.length === 0) return report;

  let snap;
  try {
    snap = await ctx.meta.read(key);
  } catch (e) {
    report.failed = candidates.map((objectKey) => ({ objectKey, reason: message(e) }));
    return report;
  }
  if (!snap) return report; // no manifest, so nothing can be proven unreferenced

  const referenced = new Set<string>();
  for (const v of snap.manifest.versions) if (v.objectKey) referenced.add(v.objectKey);
  const pendingObject = snap.manifest.pending?.record.objectKey;
  if (pendingObject) referenced.add(pendingObject);

  for (const objectKey of candidates) {
    if (referenced.has(objectKey)) continue;
    // A corrupt or hostile manifest must not be able to make us delete arbitrary objects.
    if (!isOwnVersionObject(ctx, key, objectKey)) {
      report.failed.push({ objectKey, reason: "not one of this key's version objects" });
      continue;
    }
    try {
      await ctx.store.delete(objectKey);
      report.deleted.push(objectKey);
    } catch (e) {
      report.failed.push({ objectKey, reason: message(e) });
    }
  }
  return report;
}
