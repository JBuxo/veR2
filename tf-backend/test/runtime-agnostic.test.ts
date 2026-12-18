import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");
// The only files allowed to touch Node: the adapter, the env loader, the bin, and the index that re-exports them.
const NODE_ONLY = new Set(["node.ts", "config.ts", "main.ts", "index.ts"]);

const forbidden: [string, RegExp][] = [
  ["node builtin import", /(from|import)\s*\(?\s*(["'])(node:[^"']+|fs|path|crypto|os|stream|http|https|url|util|child_process|zlib|net|tls|events|buffer)(\/[^"']*)?\2/],
  ["require(", /require\(/],
  ["Buffer", /\bBuffer\b/],
  ["process.", /\bprocess\./],
  ["__dirname", /\b__dirname\b/],
];

const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

describe("tf-backend core is runtime-agnostic", () => {
  const files = readdirSync(SRC).filter((f) => f.endsWith(".ts") && !NODE_ONLY.has(f));

  it("scans the core files", () => {
    expect(files).toEqual(expect.arrayContaining(["handler.ts", "state.ts", "lock.ts", "lock-handlers.ts", "auth.ts", "errors.ts"]));
  });

  for (const file of files) {
    it(`${file} uses no Node APIs`, () => {
      const code = stripComments(readFileSync(join(SRC, file), "utf8"));
      for (const [label, re] of forbidden) expect(code, `${file}: ${label}`).not.toMatch(re);
    });
  }

  it("would catch a violation (the patterns match what they claim to)", () => {
    expect('import { x } from "node:fs";').toMatch(forbidden[0]![1]);
    expect("const b = Buffer.from('x');").toMatch(forbidden[2]![1]);
    expect("process.env.X").toMatch(forbidden[3]![1]);
  });
});
