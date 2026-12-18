// Builds the changelog from git history. Plain Node, no dependencies, so it runs anywhere git does.
// Commits follow Conventional Commits (see AGENTS.md), which is what makes this possible.
import { execFileSync } from "node:child_process";

const SHOWN_TYPES = new Set(["feat", "fix", "perf"]);
/** Changes that only touch the website are not interesting to someone using the packages. */
const HIDDEN_SCOPES = new Set(["site"]);

const SECTIONS = [
  { type: "breaking", title: "Breaking changes" },
  { type: "feat", title: "Features" },
  { type: "fix", title: "Fixes" },
  { type: "perf", title: "Performance" },
];

const HEADER = /^([a-z]+)(?:\(([^()\s]+)\))?(!)?: (.+)$/;

/** Parse one commit, or return null when it is not a Conventional Commit (merge commits, for example). */
export function parseCommit({ hash, subject, body = "" }) {
  const match = HEADER.exec(subject.trim());
  if (!match) return null;
  const [, type, scope, bang, description] = match;
  const breaking = bang === "!" || /^BREAKING[ -]CHANGE:/m.test(body);
  return { hash, type, scope: scope ?? null, description: description.trim(), breaking };
}

export function isVisible(entry) {
  if (entry.breaking) return true;
  if (!SHOWN_TYPES.has(entry.type)) return false;
  return entry.scope === null || !HIDDEN_SCOPES.has(entry.scope);
}

/** Group visible entries into ordered sections. A breaking change is listed once, under "Breaking changes". */
export function buildSections(entries) {
  const sections = [];
  for (const { type, title } of SECTIONS) {
    const inSection = entries
      .filter((e) => (type === "breaking" ? e.breaking : !e.breaking && e.type === type))
      .map(({ hash, scope, description, breaking }) => ({ hash, scope, description, breaking }));
    if (inSection.length > 0) sections.push({ type, title, entries: inSection });
  }
  return sections;
}

/** `sdk-v0.1.0` becomes `@ver2/sdk 0.1.0`; tags that are not package releases are shown as they are. */
export function releaseTitle(tags) {
  return [...tags]
    .sort()
    .map((tag) => {
      const m = /^([a-z][a-z0-9-]*)-v(\d.*)$/.exec(tag);
      return m ? `@ver2/${m[1]} ${m[2]}` : tag;
    })
    .join(" · ");
}

const FIELD = "\x1f";
const RECORD = "\x1e";
const FORMAT = `%H${FIELD}%h${FIELD}%s${FIELD}%b${RECORD}`;

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
}

function commitsIn(cwd, tip, exclude) {
  const args = ["log", "--no-merges", `--format=${FORMAT}`, tip];
  if (exclude.length > 0) args.push("--not", ...exclude);
  let out;
  try {
    out = git(cwd, args);
  } catch {
    return []; // a repository with no commits yet
  }
  return out
    .split(RECORD)
    .map((r) => r.replace(/^\n+/, ""))
    .filter(Boolean)
    .map((record) => {
      const [, hash, subject, body] = record.split(FIELD);
      return parseCommit({ hash, subject, body });
    })
    .filter((e) => e !== null && isVisible(e));
}

/** Tags grouped by the commit they point at, oldest first (by number of ancestors, so order follows history). */
function taggedCommits(cwd) {
  const byCommit = new Map();
  for (const tag of git(cwd, ["tag", "--list"]).split("\n").filter(Boolean)) {
    const commit = git(cwd, ["rev-list", "-n", "1", tag]).trim();
    byCommit.set(commit, [...(byCommit.get(commit) ?? []), tag]);
  }
  return [...byCommit]
    .map(([commit, tags]) => ({
      commit,
      tags: tags.sort(),
      depth: Number(git(cwd, ["rev-list", "--count", commit]).trim()),
      date: git(cwd, ["log", "-1", "--format=%cs", commit]).trim(),
    }))
    .sort((a, b) => a.depth - b.depth || a.tags[0].localeCompare(b.tags[0]));
}

/**
 * Releases newest first. Everything after the newest tag is "Unreleased". A release with nothing user-facing in it
 * (only chores, docs, tests) is left out rather than shown empty.
 */
export function generateChangelog({ cwd = process.cwd() } = {}) {
  const tagged = taggedCommits(cwd);
  const releases = [];

  const unreleased = buildSections(commitsIn(cwd, "HEAD", tagged.map((t) => t.commit)));
  if (unreleased.length > 0) {
    releases.push({ id: "unreleased", title: "Unreleased", tags: [], date: null, sections: unreleased });
  }

  for (let i = tagged.length - 1; i >= 0; i--) {
    const { commit, tags, date } = tagged[i];
    const sections = buildSections(commitsIn(cwd, commit, tagged.slice(0, i).map((t) => t.commit)));
    if (sections.length > 0) releases.push({ id: tags[0], title: releaseTitle(tags), tags, date, sections });
  }
  return { releases };
}
