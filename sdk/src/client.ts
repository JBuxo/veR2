import { remove, type DeleteResult } from "./engine/delete.js";
import type { EngineContext } from "./engine/context.js";
import { prune, type PruneResult } from "./engine/prune.js";
import { put, type PutOptions, type PutResult } from "./engine/put.js";
import { recover, type RecoverOptions, type RecoveryResult } from "./engine/recover.js";
import { restore } from "./engine/restore.js";
import { type RetentionPolicy, validatePolicy } from "./engine/retention.js";
import { download, type DownloadResult, listVersions } from "./engine/versions.js";
import { ConcurrencyConflictError, ConfigurationError, StorageError, Ver2Error } from "./errors.js";
import { ulid } from "./ids.js";
import { canonicalKey, validateNamespace } from "./keys.js";
import { layout } from "./layout.js";
import { ObjectStoreManifests } from "./meta/object-store-manifests.js";
import { MetaConflictError, type MetadataStore, type VersionRecord } from "./meta/types.js";
import { type ObjectStore, StoreError } from "./storage/types.js";

export interface Ver2Options {
  store: ObjectStore;
  /** Defaults to manifests stored in the bucket (Lite tier). */
  meta?: MetadataStore;
  /** Reserved key prefix for veR2's own objects. Default ".ver2". */
  namespace?: string;
  /** How long an in-flight operation holds a key before it is presumed crashed. Default 60 s. */
  leaseMs?: number;
  now?: () => Date;
  newId?: () => string;
  /** Keep only the newest N history records per key, trimmed in the same write that commits. Off by default. */
  retention?: RetentionPolicy;
}

/** Convert anything thrown below the facade into a public Ver2Error. */
export function toPublicError(e: unknown): Error {
  if (e instanceof Ver2Error) return e;
  if (e instanceof StoreError) {
    const retryable = e.kind === "rate-limited" || e.kind === "network" || (e.status ?? 0) >= 500;
    return new StorageError(e.message, { status: e.status, retryable }, { cause: e });
  }
  if (e instanceof MetaConflictError) return new ConcurrencyConflictError(e.key, "the manifest changed concurrently");
  return new StorageError(e instanceof Error ? e.message : String(e), { retryable: false }, { cause: e });
}

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw toPublicError(e);
  }
}

export class Ver2 {
  readonly versions: {
    list(key: string): Promise<VersionRecord[]>;
    restore(key: string, versionId: string): Promise<PutResult>;
    download(key: string, versionId?: string): Promise<DownloadResult>;
  };
  private readonly ctx: EngineContext;

  constructor(options: Ver2Options) {
    const namespace = validateNamespace(options.namespace ?? ".ver2");
    const paths = layout(namespace);
    const ctx: EngineContext = {
      store: options.store,
      meta: options.meta ?? new ObjectStoreManifests(options.store, paths),
      paths,
      policy: { namespace },
      leaseMs: options.leaseMs ?? 60_000,
      now: options.now ?? (() => new Date()),
      newId: options.newId ?? (() => ulid()),
      retention: options.retention ? validatePolicy(options.retention) : undefined,
    };
    this.ctx = ctx;
    this.versions = {
      list: (key) => guard(() => listVersions(ctx, key)),
      restore: (key, versionId) => guard(() => restore(ctx, key, versionId)),
      download: (key, versionId) => guard(() => download(ctx, key, versionId)),
    };
  }

  put(key: string, data: Uint8Array | string, options?: PutOptions): Promise<PutResult> {
    return guard(() => put(this.ctx, key, data, options));
  }

  delete(key: string): Promise<DeleteResult> {
    return guard(() => remove(this.ctx, key));
  }

  /** Keys veR2 has a history for (including currently deleted ones). */
  list(prefix = "", options: { cursor?: string; limit?: number } = {}): Promise<{ keys: string[]; cursor?: string }> {
    return guard(() => this.ctx.meta.list({ prefix, ...options }));
  }

  recover(key: string, options?: RecoverOptions): Promise<RecoveryResult> {
    return guard(() => recover(this.ctx, canonicalKey(key, this.ctx.policy), options));
  }

  /**
   * Drop history beyond `policy` (default: the client's `retention`). Pruned versions can no longer be listed,
   * downloaded or restored. Use `{ dryRun: true }` to see what would go.
   */
  async prune(key: string, policy?: RetentionPolicy, options?: { dryRun?: boolean }): Promise<PruneResult> {
    const effective = policy ?? this.ctx.retention;
    if (!effective) throw new ConfigurationError("prune needs a policy: pass one, or set `retention` when creating the client");
    return guard(() => prune(this.ctx, key, effective, options));
  }

  /** Prune every versioned key; yields only the keys that had something to drop. */
  async *pruneAll(policy?: RetentionPolicy, options?: { dryRun?: boolean }): AsyncGenerator<PruneResult> {
    let cursor: string | undefined;
    do {
      const page = await this.list("", { cursor });
      for (const key of page.keys) {
        const result = await this.prune(key, policy, options);
        if (result.droppedVersionIds.length > 0) yield result;
      }
      cursor = page.cursor;
    } while (cursor);
  }

  /** Recover every key with a pending operation; yields only keys that needed attention. */
  async *recoverAll(options?: RecoverOptions): AsyncGenerator<RecoveryResult> {
    let cursor: string | undefined;
    do {
      const page = await this.list("", { cursor });
      for (const key of page.keys) {
        const result = await this.recover(key, options);
        if (result.outcome !== "none") yield result;
      }
      cursor = page.cursor;
    } while (cursor);
  }
}

export const createVer2 = (options: Ver2Options): Ver2 => new Ver2(options);
