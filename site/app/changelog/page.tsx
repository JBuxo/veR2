import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { type ChangelogRelease, changelog } from "@/lib/changelog";
import { site } from "@/lib/site";

export const metadata = {
  title: "Changelog",
  description: "What changed in veR2, release by release. Generated from the project's commit history.",
};

function Release({ release }: { release: ChangelogRelease }) {
  return (
    <section id={release.id} className="scroll-mt-20 border-t pt-8 first:border-t-0 first:pt-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-xl font-semibold tracking-tight">
          <Link href={`#${release.id}`} className="hover:underline">
            {release.title}
          </Link>
        </h2>
        {release.date ? <time dateTime={release.date} className="text-sm text-muted-foreground">{release.date}</time> : null}
        {release.id === "unreleased" ? (
          <span className="text-sm text-muted-foreground">on main, not published yet</span>
        ) : null}
      </div>

      {release.sections.map((section) => (
        <div key={section.type} className="mt-5">
          <h3 className="text-sm font-medium uppercase tracking-wide text-muted-foreground">{section.title}</h3>
          <ul className="mt-2 space-y-2">
            {section.entries.map((entry) => (
              <li key={entry.hash} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                {entry.scope ? <Badge variant={section.type === "breaking" ? "destructive" : "secondary"}>{entry.scope}</Badge> : null}
                <span>{entry.description}</span>
                <a
                  href={`${site.github}/commit/${entry.hash}`}
                  className="font-mono text-xs text-muted-foreground hover:text-foreground hover:underline"
                >
                  {entry.hash}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

export default function ChangelogPage() {
  return (
    <div className="mx-auto max-w-3xl px-4 py-10">
      <h1 className="text-3xl font-semibold tracking-tight">Changelog</h1>
      <p className="mt-3 text-muted-foreground">
        What changed in {site.name}, newest first. This page is generated from the project&apos;s commit history: features,
        fixes and performance work, and anything marked as breaking. Housekeeping, tests, docs and website-only changes are
        left out; the full history is on{" "}
        <a href={`${site.github}/commits/main`} className="underline underline-offset-4 hover:text-foreground">
          GitHub
        </a>
        .
      </p>

      <div className="mt-10 space-y-8">
        {changelog.releases.length > 0 ? (
          changelog.releases.map((release) => <Release key={release.id} release={release} />)
        ) : (
          <p className="text-muted-foreground">Nothing to show yet.</p>
        )}
      </div>
    </div>
  );
}
