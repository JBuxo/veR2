import type { PruneResult, RecoveryResult, Ver2, VersionRecord } from "@ver2/sdk";
import type { Output } from "./output.js";
import { EXIT, type Flags, type Io, UsageError } from "./types.js";

export interface CommandContext {
  args: string[];
  flags: Flags;
  client: Ver2;
  io: Io;
  out: Output;
}

export type Handler = (c: CommandContext) => Promise<number>;

function need(args: string[], count: number, usage: string): string[] {
  if (args.length < count) throw new UsageError(`usage: ver2 ${usage}`);
  return args;
}

const formatVersion = (v: VersionRecord) =>
  [
    v.versionId,
    v.createdAt,
    v.kind === "delete" ? "deleted" : `${v.size} B  sha256 ${v.sha256?.slice(0, 12)}`,
    v.source + (v.restoredFrom ? ` (from ${v.restoredFrom})` : ""),
  ].join("  ");

const formatRecovery = (r: RecoveryResult) => `${r.key}: ${r.outcome}${r.reason ? ` (${r.reason})` : ""}`;

const PRUNE_USAGE = "prune <key> --keep <n> [--dry-run]  |  prune --all --keep <n> [--dry-run]";

function formatPrune(r: PruneResult): string {
  const lines = [
    r.dryRun
      ? `${r.key}: would drop ${r.droppedVersionIds.length} version(s), delete ${r.orphanObjects.length} object(s)`
      : `${r.key}: dropped ${r.droppedVersionIds.length} version(s), deleted ${r.deletedObjects.length} object(s)`,
  ];
  for (const f of r.failedObjects) lines.push(`  could not delete ${f.objectKey}: ${f.reason}`);
  return lines.join("\n");
}

export const COMMANDS: Record<string, Handler> = {
  async put({ args, flags, client, io, out }) {
    const [key, file] = need(args, 2, "put <key> <file>") as [string, string];
    const contentType = flags["content-type"];
    const r = await client.put(key, await io.readFile(file), contentType ? { headers: { contentType } } : {});
    out.result(r, `${r.key} → ${r.versionId} (${r.size} B, sha256 ${r.sha256.slice(0, 12)})`);
    return EXIT.ok;
  },

  async rm({ args, client, out }) {
    const [key] = need(args, 1, "rm <key>") as [string];
    const r = await client.delete(key);
    out.result(r, r.versionId ? `${r.key} deleted (marker ${r.versionId})` : `${r.key}: nothing to delete`);
    return EXIT.ok;
  },

  async ls({ args, client, out }) {
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.list(args[0] ?? "", { cursor });
      keys.push(...page.keys);
      cursor = page.cursor;
    } while (cursor);
    out.result({ keys }, keys.join("\n"));
    return EXIT.ok;
  },

  async versions({ args, client, out }) {
    const [key] = need(args, 1, "versions <key>") as [string];
    const versions = await client.versions.list(key);
    out.result({ key, versions }, versions.length ? versions.map(formatVersion).join("\n") : `${key}: no history`);
    return EXIT.ok;
  },

  async restore({ args, client, out }) {
    const [key, versionId] = need(args, 2, "restore <key> <versionId>") as [string, string];
    const r = await client.versions.restore(key, versionId);
    out.result(r, `${r.key} restored from ${versionId} as ${r.versionId}`);
    return EXIT.ok;
  },

  async download({ args, flags, client, io, out }) {
    const [key, versionId] = need(args, 1, "download <key> [versionId]") as [string, string | undefined];
    const { record, body } = await client.versions.download(key, versionId);
    if (flags.output) {
      await io.writeFile(flags.output, body);
      out.result(
        { key, versionId: record.versionId, output: flags.output, sha256: record.sha256 },
        `${key}@${record.versionId} → ${flags.output} (sha256 verified)`,
      );
    } else {
      await io.writeStdout(body);
    }
    return EXIT.ok;
  },

  async reconcile({ args, flags, client, out }) {
    const options = { dryRun: flags["dry-run"] ?? false, acceptLive: flags["accept-live"] ?? false };
    const results: RecoveryResult[] = [];
    if (args[0]) {
      const r = await client.recover(args[0], options);
      if (r.outcome !== "none") results.push(r);
    } else {
      for await (const r of client.recoverAll(options)) results.push(r);
    }
    out.result({ results }, results.length ? results.map(formatRecovery).join("\n") : "nothing to reconcile");
    return results.some((r) => r.outcome === "stuck") ? EXIT.incomplete : EXIT.ok;
  },

  async prune({ args, flags, client, out }) {
    const keep = Number(flags.keep);
    if (flags.keep === undefined || !Number.isInteger(keep) || keep < 1) {
      throw new UsageError(`usage: ver2 ${PRUNE_USAGE} (--keep is an integer of at least 1)`);
    }
    // Exactly one of: a key, or --all.
    if (Boolean(flags.all) === args.length > 0) throw new UsageError(`usage: ver2 ${PRUNE_USAGE}`);
    const policy = { keepLast: keep };
    const options = { dryRun: flags["dry-run"] ?? false };
    const results: PruneResult[] = [];
    if (flags.all) {
      for await (const r of client.pruneAll(policy, options)) results.push(r);
    } else {
      const r = await client.prune(args[0] as string, policy, options);
      if (r.droppedVersionIds.length > 0) results.push(r);
    }
    out.result({ results }, results.length ? results.map(formatPrune).join("\n") : "nothing to prune");
    return results.some((r) => r.failedObjects.length > 0) ? EXIT.error : EXIT.ok;
  },
};
