// Regenerates site/content/changelog.json from git history.
//
//   npm run changelog -w @ver2/site
//
// The result is committed, because deploys often have no usable git history (a shallow clone or an uploaded
// directory). With `--if-git` (used by `prebuild`) the script quietly leaves the committed file alone when there
// is no full history to read, so a build can never overwrite good data with a truncated list.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { generateChangelog } from "./changelog-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const out = new URL("../content/changelog.json", import.meta.url);
const optional = process.argv.includes("--if-git");

function git(...args) {
  return execFileSync("git", args, { cwd: here, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function skip(reason) {
  if (optional) {
    console.log(`changelog: kept the committed file (${reason}).`);
    process.exit(0);
  }
  console.error(`changelog: ${reason}.`);
  process.exit(1);
}

try {
  git("rev-parse", "--git-dir");
} catch {
  skip("no git repository here");
}
if (git("rev-parse", "--is-shallow-repository") === "true") skip("the git history is shallow");

const data = generateChangelog({ cwd: here });
mkdirSync(dirname(fileURLToPath(out)), { recursive: true });
writeFileSync(out, `${JSON.stringify(data, null, 2)}\n`);
const entries = data.releases.reduce((n, r) => n + r.sections.reduce((m, s) => m + s.entries.length, 0), 0);
console.log(`changelog: wrote ${data.releases.length} release(s), ${entries} change(s).`);
