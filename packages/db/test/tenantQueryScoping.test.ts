import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Gate 33 — tenant reads are deny-by-default.
 *
 * A new route or server component can compile while forgetting `userId`; the
 * cross-tenant read only shows up when someone signs in as a second account. This
 * guard reads the application source and fails when a Prisma read on a tenant
 * model has no owner predicate in its `where`.
 *
 * Job is globally shared and explicitly allowlisted. User and LoginAttempt are
 * not tenant collections: one is the account identity looked up by id/email for
 * authentication, the other is keyed by an email address for throttling. Every
 * genuine cross-account read (the stale-claim sweep, the cron scheduler, reset
 * token redemption) is listed below with a reason, and a stale entry fails.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const READ_OPERATIONS = new Set([
  "findMany",
  "findFirst",
  "findUnique",
  "findUniqueOrThrow",
  "findFirstOrThrow",
  "count",
  "aggregate",
  "groupBy",
]);

/** Prisma client property -> the column (or relation filter) that names its owner. */
const TENANT_MODELS = new Map<string, string>([
  ["profile", "userId"],
  ["settings", "userId"],
  ["fact", "profileId"],
  ["document", "userId"],
  ["resumeVersion", "profileId"],
  ["matchScore", "profileId"],
  ["application", "userId"],
  ["applicationEvent", "applicationId"],
  ["answerBankEntry", "userId"],
  ["gapReport", "userId"],
  ["projectPlan", "gapReportId"],
  ["autopilotRun", "userId"],
  ["passwordResetToken", "userId"],
  ["auditLog", "actorUserId"],
]);

/** Shared content every account may read; no owner column exists. */
const GLOBAL_MODELS = new Map<string, string>([
  ["job", "Postings are shared content, deliberately readable by every account."],
]);

/** `<file>::<function>::<model>:<operation>` -> why an ownerless read is allowed. */
const ALLOWLIST = new Map<string, string>([
  [
    "packages/db/src/index.ts::consumePasswordResetToken::passwordResetToken:findUnique",
    "The token hash is the credential being redeemed; there is no session or known owner yet.",
  ],
  [
    "packages/db/src/index.ts::releaseStaleApplicationClaims::application:findMany",
    "The sweep deliberately releases stale claims across every account; it is a system job.",
  ],
  [
    "packages/db/src/index.ts::listSchedulingSettings::settings:findMany",
    "The cron tick reads every account; a signed-in call narrows the same query by userId.",
  ],
]);

interface ReadSite {
  file: string;
  functionName: string;
  model: string;
  operation: string;
  line: number;
  hasOwner: boolean;
}

function walkSources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "node_modules" || name === ".next") continue;
      walkSources(full, out);
    } else if (
      /\.(ts|tsx)$/.test(name) &&
      !/\.(test|spec)\.tsx?$/.test(name) &&
      !name.endsWith(".d.ts")
    ) {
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
        // Config-only packages have no src and no application queries.
      }
    }
  }
  return files;
}

function propertyName(node: ts.PropertyAssignment | ts.ShorthandPropertyAssignment): string | null {
  if (!node.name) return null;
  if (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) return node.name.text;
  return null;
}

/** `where` must itself name the owner, directly or through its relation. */
function whereNamesOwner(argument: ts.Expression, ownerField: string): boolean {
  if (!ts.isObjectLiteralExpression(argument)) return false;
  const where = argument.properties.find(
    (property): property is ts.PropertyAssignment =>
      ts.isPropertyAssignment(property) && propertyName(property) === "where",
  );
  // A conditional or forwarded `where` cannot be proven to carry the owner on
  // every branch, so it needs an explicit exemption rather than a textual match.
  if (!where || !ts.isObjectLiteralExpression(where.initializer)) return false;

  let owned = false;
  const visit = (node: ts.Node): void => {
    if (owned) return;
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const name = propertyName(node);
      // `userId` covers relation filters such as `application: { userId }`.
      if (name === ownerField || name === "userId") {
        owned = true;
        return;
      }
    }
    node.forEachChild(visit);
  };
  where.initializer.forEachChild(visit);
  return owned;
}

function enclosingFunctionName(node: ts.Node): string {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current) && current.name) return current.name.text;
    if (
      (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) &&
      current.parent &&
      ts.isVariableDeclaration(current.parent) &&
      ts.isIdentifier(current.parent.name)
    ) {
      return current.parent.name.text;
    }
    if (ts.isMethodDeclaration(current) && ts.isIdentifier(current.name)) {
      return current.name.text;
    }
  }
  return "<top-level>";
}

function readSites(file: string): ReadSite[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const relative = path.relative(repoRoot, file).replaceAll("\\", "/");
  const sites: ReadSite[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const operation = node.expression.name.text;
      const target = node.expression.expression;
      if (
        READ_OPERATIONS.has(operation) &&
        ts.isPropertyAccessExpression(target) &&
        ts.isIdentifier(target.expression) &&
        (target.expression.text === "prisma" || target.expression.text === "tx")
      ) {
        const model = target.name.text;
        const ownerField = TENANT_MODELS.get(model);
        if (ownerField && !GLOBAL_MODELS.has(model)) {
          const argument = node.arguments[0];
          sites.push({
            file: relative,
            functionName: enclosingFunctionName(node),
            model,
            operation,
            line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
            hasOwner: argument ? whereNamesOwner(argument, ownerField) : false,
          });
        }
      }
    }
    node.forEachChild(visit);
  };
  visit(source);
  return sites;
}

function keyOf(site: ReadSite): string {
  return `${site.file}::${site.functionName}::${site.model}:${site.operation}`;
}

describe("tenant reads name their owner by default", () => {
  const sites = applicationFiles().flatMap(readSites);

  it("scans the real application tree and sees tenant and global reads", () => {
    expect(sites.length).toBeGreaterThan(50);
    // Job is read throughout the app and must stay outside the tenant set.
    expect(
      applicationFiles().some((file) => {
        const source = readFileSync(file, "utf8");
        return /\b(?:prisma|tx)\.job\.(?:findMany|findFirst|findUnique)/.test(source);
      }),
    ).toBe(true);
  });

  it("has an owner predicate on every tenant read, or a reasoned exemption", () => {
    const violations = sites
      .filter((site) => !site.hasOwner && !ALLOWLIST.has(keyOf(site)))
      .map((site) => `${keyOf(site)} (line ${site.line})`);

    expect(
      violations,
      "Tenant reads must filter `where` by the owning column (userId/profileId/applicationId/actorUserId). If the read really spans accounts, add a reasoned exemption in this test.",
    ).toEqual([]);
  });

  it("does not leave stale exemptions behind", () => {
    const ownerless = new Set(sites.filter((site) => !site.hasOwner).map(keyOf));
    const stale = [...ALLOWLIST.keys()].filter((key) => !ownerless.has(key));
    expect(stale, "An exemption no longer matches an ownerless read; remove it.").toEqual([]);
  });

  it("keeps the global allowlist to Job", () => {
    expect([...GLOBAL_MODELS.keys()]).toEqual(["job"]);
  });
});
