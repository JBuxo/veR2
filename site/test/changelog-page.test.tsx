import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import ChangelogPage, { metadata } from "../app/changelog/page";
import { changelog } from "../lib/changelog";

describe("changelog page", () => {
  const html = renderToStaticMarkup(<ChangelogPage />);

  it("has a title for the browser tab", () => {
    expect(metadata.title).toBe("Changelog");
  });

  it("renders a heading and an anchored section for every release", () => {
    expect(html).toContain("<h1");
    for (const release of changelog.releases) {
      expect(html).toContain(`id="${release.id}"`);
      expect(html).toContain(release.title.replace(/&/g, "&amp;"));
    }
  });

  it("links each change to its commit on GitHub", () => {
    const first = changelog.releases[0]?.sections[0]?.entries[0];
    expect(first).toBeDefined();
    expect(html).toContain(`https://github.com/JBuxo/ver2/commit/${first!.hash}`);
  });

  it("labels the unpublished section", () => {
    if (changelog.releases.some((r) => r.id === "unreleased")) expect(html).toContain("not published yet");
  });

  it("lists the same number of changes as the data", () => {
    const entries = changelog.releases.flatMap((r) => r.sections.flatMap((s) => s.entries));
    expect(html.match(/\/commit\//g)?.length).toBe(entries.length);
  });
});
