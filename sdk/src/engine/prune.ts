import { ConcurrencyConflictError, CorruptManifestError } from "../errors.js";
import { canonicalKey } from "../keys.js";
import { loadForWrite } from "./claim.js";
import type { EngineContext } from "./context.js";
import { isOwnVersionObject } from "./evidence.js";
import { commit } from "./manifest.js";
import { deleteUnreferenced, planPrune, type RetentionPolicy, validatePolicy } from "./retention.js";

export interface PruneResult {
  key: string;
  dryRun: boolean;
  /** Records removed from the manifest (or that would be, on a dry run). */
  droppedVersionIds: string[];
  /** Version objects no remaining record uses: deleted after the commit, or just listed on a dry run. */
  orphanObjects: string[];
  deletedObjects: string[];
  /** Objects that are now unreferenced but could not be deleted; a later GC collects them. */
  failedObjects: { objectKey: string; reason: string }[];
}

const MAX_ATTEMPTS = 3;

/**
 * Drop history beyond `policy`. Commit first, delete second: the manifest write is the only step that changes
 * what veR2 believes, so a crash after it leaves unreferenced objects, never a record without its bytes.
 */
export async function prune(
  ctx: EngineContext,
  rawKey: string,
  policy: RetentionPolicy,
  options: { dryRun?: boolean } = {},
): Promise<PruneResult> {
  validatePolicy(policy);
  const key = canonicalKey(rawKey, ctx.policy);
  const dryRun = options.dryRun ?? false;

  if (dryRun) {
    // A real prune may recover an expired operation first; a dry run must not write anything.
    const snap = await ctx.meta.read(key);
    const plan = snap ? planPrune(snap.manifest, policy) : null;
    return {
      key,
      dryRun,
      droppedVersionIds: plan?.dropped.map((v) => v.versionId) ?? [],
      orphanObjects: plan?.orphans ?? [],
      deletedObjects: [],
      failedObjects: [],
    };
  }

  for (let attempt = 1; ; attempt++) {
    // Settles an expired pending op, and refuses (ConcurrencyConflict / OperationIncomplete) while one is live.
    const { manifest, rev } = await loadForWrite(ctx, key);
    const plan = planPrune(manifest, policy);
    const result: PruneResult = {
      key,
      dryRun,
      droppedVersionIds: plan.dropped.map((v) => v.versionId),
      orphanObjects: plan.orphans,
      deletedObjects: [],
      failedObjects: [],
    };
    if (plan.dropped.length === 0) return result;

    // A corrupt or hostile manifest must not be able to make us delete arbitrary objects: refuse before any change.
    for (const objectKey of plan.orphans) {
      if (!isOwnVersionObject(ctx, key, objectKey)) {
        throw new CorruptManifestError(key, `a version points outside this key's history: ${objectKey}`);
      }
    }

    try {
      await commit(ctx, key, { ...manifest, versions: plan.kept }, rev);
    } catch (e) {
      // Someone committed between our read and our write: plan again on what they left.
      if (e instanceof ConcurrencyConflictError && attempt < MAX_ATTEMPTS) continue;
      throw e;
    }
    const { deleted, failed } = await deleteUnreferenced(ctx, key, plan.orphans);
    return { ...result, deletedObjects: deleted, failedObjects: failed };
  }
}
