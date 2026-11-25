import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Gate 42 — only the data layer may open its own path to the database.
 *
 * Gate 38 made tenant writes fail closed, but it does that with a Prisma client
 * extension exported by `@jobpilot/db`. Any code that builds its own
 * `PrismaClient`, sends raw SQL through the client, or opens another driver
 * drives around that extension: the write compiles, the guard never sees it, and
 * nothing in the type system or the tests notices. This is the static counterpart
 * to gate 38 — it reads the source and fails when a file outside `packages/db`
 * forges such a path.
 *
 * The whole of `packages/db` is exempt because that is where the client is
 * allowed to exist: `src/index.ts` exports the guarded singleton and uses
 * `$executeRaw` for advisory locks, `src/seed.ts` needs an unguarded client for
 * bootstrap data, and the db tests disable audit triggers to prove they work.
 * Everything else has to go through the exported `prisma`.
 *
 * Known, reasoned exceptions are listed in `EXEMPTIONS` and a stale entry fails,
 * so this cannot rot into a list of paths nobody remembers.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** The one directory allowed to construct a client and send raw SQL. */
const DATA_LAYER = "packages/db/";

const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

const SKIP_DIRS = new Set([
  "node_modules",
  ".next",
  ".turbo",
  ".git",
  "dist",
  "build",
  "coverage",
  "out",
  "playwright-report",
  "test-results",
]);

interface Rule {
  id: string;
  what: string;
  pattern: RegExp;
}

const RULES: Rule[] = [
  {
    id: "prisma-client",
    what: "constructs its own PrismaClient, so the tenant-write extension is never installed",
    pattern: /\bnew\s+PrismaClient\b/,
  },
  {
    id: "prisma-raw",
    what: "sends raw SQL through Prisma, which the tenant-write extension cannot inspect",
    pattern: /\.\$(?:executeRaw|executeRawUnsafe|queryRaw|queryRawUnsafe)\b/,
  },
  {
    id: "raw-write-sql",
    what: "carries raw write SQL of its own",
    pattern:
      /\b(?:insert\s+into|delete\s+from|update\s+[A-Za-z_"\[]+\s+set\b|truncate\s+(?:table\s+)?[A-Za-z_"\[]|merge\s+into|copy\s+[A-Za-z_"\[]+\s+from)/i,
  },
  {
    id: "other-driver",
    what: "opens its own database driver instead of using @jobpilot/db",
    pattern:
      /\b(?:from\s+["'](?:pg|pg-boss|postgres|mysql2?|sqlite3|better-sqlite3|kysely|knex|drizzle-orm)["']|require\(\s*["'](?:pg|pg-boss|postgres|mysql2?|sqlite3|better-sqlite3|kysely|knex|drizzle-orm)["']\s*\))/,
  },
];

/** `<file>::<rule>` -> why this file may do it. A stale entry fails the suite. */
const EXEMPTIONS = new Map<string, string>([
  [
    "apps/worker/src/index.ts::other-driver",
    "The worker process runs the pg-boss queue. pg-boss owns its own `pgboss` schema and never touches a tenant table; every tenant row the worker reads or writes goes through @jobpilot/db.",
  ],
  [
    "packages/autopilot/src/queue.ts::other-driver",
    "The queue library itself. Same reason: pg-boss writes only its own schema, and this module never names a tenant model.",
  ],
  [
    "apps/web/src/lib/in-process-worker.ts::other-driver",
    "The opt-in in-process worker boots the same pg-boss queue inside Next for local development; it writes no application rows.",
  ],
]);

interface Violation {
  file: string;
  line: number;
  rule: string;
  what: string;
  text: string;
}

function walkSources(dir: string, out: string[] = []): string[] {
  // The data layer is where a client may exist, so the walk stops at its root.
  if (`${path.relative(repoRoot, dir).replaceAll("\\", "/")}/` === DATA_LAYER) return out;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      walkSources(full, out);
    } else if (SOURCE_FILE.test(name)) {
      out.push(full);
    }
  }
  return out;
}

/** Every application, package and script file outside the data layer. */
function scannableFiles(): string[] {
  const files: string[] = [];
  for (const group of ["apps", "packages", "scripts"]) {
    for (const entry of readdirSync(path.join(repoRoot, group), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      walkSources(path.join(repoRoot, group, entry.name), files);
    }
  }
  return files;
}

/**
 * Removes comments while keeping every newline, so a grep for a rule cannot be
 * satisfied by prose: a doc comment that explains `$executeRaw` is not a call and
 * must not fail the build, while an actual one on the same line still does.
 */
function stripComments(source: string): string {
  let out = "";
  let index = 0;
  let quote: string | null = null;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (quote) {
      if (char === "\\") {
        out += char + (next ?? "");
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      out += char;
      index += 1;
      continue;
    }
    if (char === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") {
        out += " ";
        index += 1;
      }
      continue;
    }
    if (char === "/" && next === "*") {
      out += "  ";
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        out += source[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      out += "  ";
      index += 2;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    out += char;
    index += 1;
  }
  return out;
}

function scanFile(file: string): Violation[] {
  const code = stripComments(readFileSync(file, "utf8"));
  const relative = path.relative(repoRoot, file).replaceAll("\\", "/");
  const violations: Violation[] = [];

  code.split("\n").forEach((text, index) => {
    for (const rule of RULES) {
      if (rule.pattern.test(text)) {
        violations.push({
          file: relative,
          line: index + 1,
          rule: rule.id,
          what: rule.what,
          text: text.trim(),
        });
      }
    }
  });

  return violations;
}

function keyOf(violation: Violation): string {
  return `${violation.file}::${violation.rule}`;
}

describe("gate 42: only the data layer opens a database path", () => {
  const files = scannableFiles();
  const violations = files.flatMap(scanFile);

  it("scans the real application tree", () => {
    expect(files.length).toBeGreaterThan(100);
    // The exemption list is keyed by relative path; prove the walk sees those files.
    for (const key of EXEMPTIONS.keys()) {
      expect(files).toContain(path.join(repoRoot, key.split("::")[0] as string));
    }
  });

  it("rules are not vacuous: they fire on the data layer's own sources", () => {
    // `packages/db` is exempt from the scan, so point the same scanner at it.
    // Without this, a typo in a pattern would make the guard pass forever.
    const dataLayer = [
      "packages/db/src/index.ts",
      "packages/db/src/seed.ts",
      "packages/db/test/auditChain.test.ts",
    ].map((relative) => scanFile(path.join(repoRoot, relative)));

    const rules = new Set(dataLayer.flat().map((violation) => violation.rule));
    expect(rules).toContain("prisma-client");
    expect(rules).toContain("prisma-raw");

    // The two text rules have no live site inside the data layer either.
    const sample = (rule: string) => {
      const found = RULES.find((candidate) => candidate.id === rule);
      if (!found) throw new Error(`unknown rule ${rule}`);
      return found.pattern;
    };
    expect(sample("raw-write-sql").test('await tx.$executeRawUnsafe(`DELETE FROM "Application"`)')).toBe(
      true,
    );
    expect(sample("other-driver").test('import PgBoss from "pg-boss";')).toBe(true);
  });

  it("no file outside packages/db forges its own database path", () => {
    const unexpected = violations
      .filter((violation) => !EXEMPTIONS.has(keyOf(violation)))
      .map(
        (violation) =>
          `${violation.file}:${violation.line} ${violation.what} — ${violation.text}`,
      );

    expect(
      unexpected,
      "Everything outside packages/db must reach the database through `prisma` from @jobpilot/db, which installs the tenant-write guard. Move the query into the data layer; if the file genuinely needs its own path, add a reasoned exemption to this test.",
    ).toEqual([]);
  });

  it("does not leave stale exemptions behind", () => {
    const hit = new Set(violations.map(keyOf));
    const stale = [...EXEMPTIONS.keys()].filter((key) => !hit.has(key));
    expect(
      stale,
      "An exemption no longer matches a violation; remove it so it cannot hide a future one.",
    ).toEqual([]);
  });
});
