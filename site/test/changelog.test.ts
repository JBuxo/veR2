import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildSections, generateChangelog, isVisible, parseCommit, releaseTitle } from "../scripts/changelog-lib.mjs";

const commit = (subject: string, body = "", hash = "abc1234") => parseCommit({ hash, subject, body });

describe("parseCommit", () => {
  it("parses type, scope and description", () => {
    expect(commit("feat(sdk): add prune")).toEqual({
      hash: "abc1234",
      type: "feat",
      scope: "sdk",
      description: "add prune",
      breaking: false,
    });
  });

  it("allows a missing scope", () => {
    expect(commit("fix: handle empty keys")).toMatchObject({ type: "fix", scope: null, description: "handle empty keys" });
  });

  it("detects a breaking change from `!` or a BREAKING CHANGE footer", () => {
    expect(commit("feat(sdk)!: rename put options")?.breaking).toBe(true);
    expect(commit("feat!: drop node 20")?.breaking).toBe(true);
    expect(commit("fix(cli): change exit codes", "Explains why.\n\nBREAKING CHANGE: exit code 2 is now 3")?.breaking).toBe(true);
  });

  it("returns null for anything that is not a Conventional Commit", () => {
    expect(commit("Merge pull request #3 from JBuxo/fix/site-vitest-dep")).toBeNull();
    expect(commit("updated stuff")).toBeNull();
    expect(commit("feat add thing")).toBeNull();
    expect(commit("Feat(sdk): capitalised type")).toBeNull();
  });
});

describe("isVisible", () => {
  it("shows features, fixes and performance work", () => {
    for (const type of ["feat", "fix", "perf"]) expect(isVisible(commit(`${type}(sdk): x`)!)).toBe(true);
  });

  it("hides housekeeping types", () => {
    for (const type of ["chore", "test", "docs", "ci", "build", "style", "refactor"]) {
      expect(isVisible(commit(`${type}(sdk): x`)!), type).toBe(false);
    }
  });

  it("hides changes that only touch the website", () => {
    expect(isVisible(commit("feat(site): add the logo")!)).toBe(false);
    expect(isVisible(commit("fix(site): wrap the pager")!)).toBe(false);
  });

  it("always shows a breaking change", () => {
    expect(isVisible(commit("chore(sdk)!: drop a deprecated export")!)).toBe(true);
  });
});

describe("buildSections", () => {
  it("orders sections, puts breaking changes first and omits empty ones", () => {
    const entries = [
      commit("fix(cli): a", "", "1")!,
      commit("feat(sdk): b", "", "2")!,
      commit("perf(sdk): c", "", "3")!,
      commit("feat(sdk)!: d", "", "4")!,
      commit("feat(cli): e", "", "5")!,
    ];
    const sections = buildSections(entries);
    expect(sections.map((s) => s.type)).toEqual(["breaking", "feat", "fix", "perf"]);
    expect(sections[0]!.entries.map((e) => e.hash)).toEqual(["4"]);
    // A breaking feature is listed once, under Breaking changes only.
    expect(sections[1]!.entries.map((e) => e.hash)).toEqual(["2", "5"]);
    expect(sections.map((s) => s.title)).toEqual(["Breaking changes", "Features", "Fixes", "Performance"]);
  });

  it("returns nothing for no entries", () => {
    expect(buildSections([])).toEqual([]);
  });
});

describe("releaseTitle", () => {
  it("names package releases and sorts them", () => {
    expect(releaseTitle(["sdk-v0.1.0", "cli-v0.1.0"])).toBe("@ver2/cli 0.1.0 · @ver2/sdk 0.1.0");
    expect(releaseTitle(["tf-backend-v1.2.3"])).toBe("@ver2/tf-backend 1.2.3");
  });

  it("falls back to the raw tag", () => {
    expect(releaseTitle(["v2"])).toBe("v2");
  });
});

describe("generateChangelog (real git repository)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function repo() {
    const cwd = mkdtempSync(join(tmpdir(), "ver2-changelog-"));
    dirs.push(cwd);
    let n = 0;
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, GIT_COMMITTER_DATE: `2026-01-0${++n > 8 ? 9 : n}T12:00:00Z`, GIT_AUTHOR_DATE: `2026-01-0${n > 8 ? 9 : n}T12:00:00Z` },
      });
    git("init", "-q", "-b", "main");
    const add = (message: string) => git("commit", "-q", "--allow-empty", "-m", message);
    return { cwd, git, add };
  }

  it("puts commits after the newest tag under Unreleased and the rest under their release", () => {
    const { cwd, git, add } = repo();
    add("feat(sdk): first thing");
    add("chore: housekeeping");
    git("tag", "sdk-v0.1.0");
    add("fix(sdk): second thing");
    add("docs: not shown");
    const log = generateChangelog({ cwd });

    expect(log.releases.map((r) => r.id)).toEqual(["unreleased", "sdk-v0.1.0"]);
    const [unreleased, released] = log.releases;
    expect(unreleased!.title).toBe("Unreleased");
    expect(unreleased!.date).toBeNull();
    expect(unreleased!.sections.map((s) => s.type)).toEqual(["fix"]);
    expect(unreleased!.sections[0]!.entries[0]).toMatchObject({ scope: "sdk", description: "second thing" });
    expect(released!.title).toBe("@ver2/sdk 0.1.0");
    expect(released!.date).toMatch(/^2026-01-0\d$/);
    expect(released!.sections.map((s) => s.type)).toEqual(["feat"]);
    expect(released!.sections[0]!.entries[0]!.hash).toMatch(/^[0-9a-f]{7,}$/);
  });

  it("collapses tags on the same commit into one release", () => {
    const { cwd, git, add } = repo();
    add("feat: thing");
    git("tag", "sdk-v0.1.0");
    git("tag", "cli-v0.1.0");
    const log = generateChangelog({ cwd });
    expect(log.releases).toHaveLength(1);
    expect(log.releases[0]!.tags).toEqual(["cli-v0.1.0", "sdk-v0.1.0"]);
    expect(log.releases[0]!.title).toBe("@ver2/cli 0.1.0 · @ver2/sdk 0.1.0");
  });

  it("orders releases newest first and only counts each commit once", () => {
    const { cwd, git, add } = repo();
    add("feat(sdk): one");
    git("tag", "sdk-v0.1.0");
    add("feat(sdk): two");
    git("tag", "sdk-v0.2.0");
    const log = generateChangelog({ cwd });
    expect(log.releases.map((r) => r.id)).toEqual(["sdk-v0.2.0", "sdk-v0.1.0"]);
    expect(log.releases[0]!.sections[0]!.entries.map((e) => e.description)).toEqual(["two"]);
    expect(log.releases[1]!.sections[0]!.entries.map((e) => e.description)).toEqual(["one"]);
  });

  it("skips merge commits and omits an empty Unreleased section", () => {
    const { cwd, git, add } = repo();
    add("feat: base");
    git("tag", "sdk-v0.1.0");
    git("checkout", "-q", "-b", "topic");
    add("fix: on a branch");
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "topic", "-m", "Merge pull request #1 from x/topic");
    const withMerge = generateChangelog({ cwd });
    expect(withMerge.releases[0]!.id).toBe("unreleased");
    expect(withMerge.releases[0]!.sections[0]!.entries.map((e) => e.description)).toEqual(["on a branch"]);

    const { cwd: cwd2, git: git2, add: add2 } = repo();
    add2("feat: only");
    git2("tag", "sdk-v0.1.0");
    add2("chore: nothing user facing");
    expect(generateChangelog({ cwd: cwd2 }).releases.map((r) => r.id)).toEqual(["sdk-v0.1.0"]);
  });

  it("works with no tags at all", () => {
    const { cwd, add } = repo();
    add("feat: a");
    expect(generateChangelog({ cwd }).releases.map((r) => r.id)).toEqual(["unreleased"]);
  });

  it("is deterministic", () => {
    const { cwd, git, add } = repo();
    add("feat: a");
    git("tag", "sdk-v0.1.0");
    add("fix: b");
    expect(JSON.stringify(generateChangelog({ cwd }))).toBe(JSON.stringify(generateChangelog({ cwd })));
  });
});

describe("committed changelog data", () => {
  const file = fileURLToPath(new URL("../content/changelog.json", import.meta.url));

  it("has the shape the page expects", () => {
    const data = JSON.parse(readFileSync(file, "utf8"));
    expect(Array.isArray(data.releases)).toBe(true);
    const ids = new Set<string>();
    for (const release of data.releases) {
      expect(typeof release.id).toBe("string");
      expect(ids.has(release.id), `duplicate release id ${release.id}`).toBe(false);
      ids.add(release.id);
      expect(typeof release.title).toBe("string");
      expect(release.date === null || /^\d{4}-\d{2}-\d{2}$/.test(release.date)).toBe(true);
      expect(release.sections.length).toBeGreaterThan(0);
      for (const section of release.sections) {
        expect(["breaking", "feat", "fix", "perf"]).toContain(section.type);
        expect(section.entries.length).toBeGreaterThan(0);
        for (const entry of section.entries) {
          expect(entry.hash).toMatch(/^[0-9a-f]{7,}$/);
          expect(typeof entry.description).toBe("string");
          expect(entry.scope === null || typeof entry.scope === "string").toBe(true);
        }
      }
    }
  });
});
