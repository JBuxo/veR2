export interface ChangelogEntry {
  hash: string;
  scope: string | null;
  description: string;
  breaking: boolean;
}

export type SectionType = "breaking" | "feat" | "fix" | "perf";

export interface ChangelogSection {
  type: SectionType;
  title: string;
  entries: ChangelogEntry[];
}

export interface ChangelogRelease {
  /** First tag, or "unreleased". Used as the page anchor. */
  id: string;
  title: string;
  tags: string[];
  /** `YYYY-MM-DD` of the tagged commit; null for Unreleased. */
  date: string | null;
  sections: ChangelogSection[];
}

export interface ChangelogData {
  releases: ChangelogRelease[];
}

export interface ParsedCommit {
  hash: string;
  type: string;
  scope: string | null;
  description: string;
  breaking: boolean;
}

export function parseCommit(commit: { hash: string; subject: string; body?: string }): ParsedCommit | null;
export function isVisible(entry: ParsedCommit): boolean;
export function buildSections(entries: ParsedCommit[]): ChangelogSection[];
export function releaseTitle(tags: string[]): string;
export function generateChangelog(options?: { cwd?: string }): ChangelogData;
