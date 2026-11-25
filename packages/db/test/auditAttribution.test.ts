import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The `actorUserId` backfill is only durable if new audit writes keep using the
 * column. This test reads the application source (not tests, not migrations) and
 * fails when an audited write for an owner-bearing entity omits `actorUserId`.
 *
 * "Owner-bearing" is the set of entity types whose id always resolves to exactly
 * one account. A global `Job` batch has no single owner and needs no column value.
 * A write whose call cannot be inspected (a forwarded `entry`) or whose
 * `entityType` is not a literal must be listed below with a reason, so a new
 * indirect call cannot slip past the scanner.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const OWNER_BEARING = new Set([
  "User",
  "Settings",
  "Profile",
  "Application",
  "AnswerBankEntry",
  "Document",
  "ResumeVersion",
  "GapReport",
  "AutopilotRun",
]);

/**
 * Exemptions are keyed by `<relative file>::<entityType>:<action>` (or
 * `<file>::<forwarded>`), and the test fails if one no longer matches a call.
 */
const ALLOWLIST = new Map<string, string>([
  [
    "packages/db/src/index.ts::Application:application.claim.released",
    "The stale-claim sweep releases rows across accounts; attributing the batch to the first released row's owner would be a lie.",
  ],
  [
    "packages/db/src/index.ts::<unknown>:<unknown>",
    "The single writeAudit implementation copies the caller-supplied, typed AuditInput; every caller is scanned as its own site.",
  ],
  [
    "apps/web/src/lib/matcher.ts::<forwarded>",
    "Forwards AnthropicClient's `entityType: LLM` call audits, which have no owning account; the route's own writes are checked individually.",
  ],
  [
    "apps/web/src/app/api/letters/route.ts::<forwarded>",
    "Forwards AnthropicClient's `entityType: LLM` call audits, which have no owning account; the route's own writes are checked individually.",
  ],
]);

interface AuditSite {
  file: string;
  line: number;
  entityType: string | null;
  action: string | null;
  hasActorUserId: boolean;
  forwarded: boolean;
}

function walkSources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "node_modules" || name === ".next") continue;
      walkSources(full, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

function applicationFiles(): string[] {
  const files: string[] = [];
  for (const group of ["packages", "apps"]) {
    for (const entry of readdirSync(path.join(repoRoot, group), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const src = path.join(repoRoot, group, entry.name, "src");
      try {
        if (statSync(src).isDirectory()) walkSources(src, files);
      } catch {
        // A package without src (generated or config-only) is not audited code.
      }
    }
  }
  return files;
}

/** The object literal beginning at `open`, tolerating quotes and nested braces. */
function objectAt(source: string, open: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return source.slice(open);
}

function auditSites(file: string): AuditSite[] {
  const source = readFileSync(file, "utf8");
  const relative = path.relative(repoRoot, file).replaceAll("\\", "/");
  const sites: AuditSite[] = [];
  const call = /\b(?:writeAudit|auditLog\.create)\s*\(/g;

  for (let match = call.exec(source); match !== null; match = call.exec(source)) {
    // Skip the function declaration: it takes `entry`, not an object literal.
    if (/function\s+$/.test(source.slice(Math.max(0, match.index - 16), match.index))) continue;

    let argStart = match.index + match[0].length;
    while (/\s/.test(source[argStart] ?? "")) argStart += 1;
    const line = source.slice(0, match.index).split("\n").length;

    if (source[argStart] !== "{") {
      sites.push({
        file: relative,
        line,
        entityType: null,
        action: null,
        hasActorUserId: false,
        forwarded: true,
      });
      continue;
    }

    const object = objectAt(source, argStart);
    const entityType = /entityType:\s*"([^"]+)"/.exec(object)?.[1] ?? null;
    const action = /action:\s*"([^"]+)"/.exec(object)?.[1] ?? null;
    sites.push({
      file: relative,
      line,
      entityType,
      action,
      hasActorUserId: /\bactorUserId\b/.test(object),
      forwarded: false,
    });
  }

  return sites;
}

function keyOf(site: AuditSite): string {
  if (site.forwarded) return `${site.file}::<forwarded>`;
  return `${site.file}::${site.entityType ?? "<unknown>"}:${site.action ?? "<unknown>"}`;
}

describe("every owner-bearing audit write names the account", () => {
  const sites = applicationFiles().flatMap(auditSites);

  it("finds the audited writes it is meant to police", () => {
    // A broken walker must fail loudly rather than pass with zero checks.
    expect(sites.length).toBeGreaterThan(40);
    expect(sites.filter((site) => site.hasActorUserId).length).toBeGreaterThan(30);
  });

  it("has actorUserId on each owner-bearing write, or a reasoned exemption", () => {
    const violations = sites.filter(
      (site) =>
        site.forwarded ||
        site.entityType === null ||
        (OWNER_BEARING.has(site.entityType) && !site.hasActorUserId),
    );
    const unexpected = violations
      .filter((site) => !ALLOWLIST.has(keyOf(site)))
      .map((site) => `${keyOf(site)} (line ${site.line})`);

    expect(
      unexpected,
      "Audited writes for an owner-bearing entity must set actorUserId. If the write really spans accounts, add a reasoned exemption in this test.",
    ).toEqual([]);
  });

  it("does not leave stale exemptions behind", () => {
    const present = new Set(
      sites
        .filter(
          (site) =>
            site.forwarded ||
            site.entityType === null ||
            (OWNER_BEARING.has(site.entityType) && !site.hasActorUserId),
        )
        .map(keyOf),
    );
    const stale = [...ALLOWLIST.keys()].filter((key) => !present.has(key));

    expect(stale, "An exemption no longer matches any call; remove it.").toEqual([]);
  });
});
