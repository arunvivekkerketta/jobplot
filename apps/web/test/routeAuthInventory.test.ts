import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Gate 20q — route authorization inventory.
 *
 * A new route is the easiest place to reintroduce a cross-tenant hole: nothing
 * fails to compile when a handler forgets the session. This test enumerates every
 * `route.ts` under `src/app/api`, extracts the exported HTTP methods with the
 * TypeScript parser, and requires each one to call `requireUserRequest` (the
 * single guard that enforces the session, same-origin mutations and JSON bodies)
 * unless the route is on the explicit public allowlist below.
 *
 * The allowlist is deliberately tiny and every entry states why it is public.
 * A stale entry fails the last test, so removing a public route also removes its
 * exemption instead of leaving a hole open for a future route at the same path.
 */

const API_ROOT = fileURLToPath(new URL("../src/app/api", import.meta.url));
const REPO_KEY_PREFIX = "apps/web/src/app/api/";

const HTTP_METHODS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

const PUBLIC_ROUTES = new Map<string, string>([
  [
    "apps/web/src/app/api/auth/[...nextauth]/route.ts",
    "NextAuth's own sign-in/callback/session endpoints; it authenticates itself.",
  ],
  [
    "apps/web/src/app/api/password/reset/route.ts",
    "The single-use reset token is the credential; the caller has no session yet.",
  ],
]);

function walk(directory: string): string[] {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (entry.isFile() && entry.name === "route.ts") files.push(full);
  }
  return files;
}

function routeKey(file: string): string {
  return `${REPO_KEY_PREFIX}${path.relative(API_ROOT, file).split(path.sep).join("/")}`;
}

/** Exported declarations whose name is an HTTP method. */
function exportedMethods(source: ts.SourceFile): Map<string, ts.Node> {
  const methods = new Map<string, ts.Node>();

  for (const statement of source.statements) {
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    const exported = modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported) continue;

    if (ts.isFunctionDeclaration(statement) && statement.name && HTTP_METHODS.has(statement.name.text)) {
      methods.set(statement.name.text, statement);
      continue;
    }

    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && HTTP_METHODS.has(declaration.name.text)) {
        methods.set(declaration.name.text, statement);
      } else if (ts.isObjectBindingPattern(declaration.name)) {
        // `export const { GET, POST } = handlers;` (the NextAuth route).
        for (const element of declaration.name.elements) {
          if (ts.isIdentifier(element.name) && HTTP_METHODS.has(element.name.text)) {
            methods.set(element.name.text, statement);
          }
        }
      }
    }
  }

  return methods;
}

/** A real call, not the import or a comment naming it. */
function callsGuard(node: ts.Node): boolean {
  let found = false;
  const visit = (child: ts.Node): void => {
    if (found) return;
    if (
      ts.isCallExpression(child) &&
      ts.isIdentifier(child.expression) &&
      child.expression.text === "requireUserRequest"
    ) {
      found = true;
      return;
    }
    child.forEachChild(visit);
  };
  node.forEachChild(visit);
  return found;
}

function inventory(): Array<{ key: string; methods: Map<string, ts.Node> }> {
  return walk(API_ROOT)
    .map((file) => {
      const key = routeKey(file);
      const source = ts.createSourceFile(
        key,
        fs.readFileSync(file, "utf8"),
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
      );
      return { key, methods: exportedMethods(source) };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
}

describe("API route authorization inventory", () => {
  const routes = inventory();

  it("scans every route file below src/app/api", () => {
    // Sanity check that the walker found the real tree rather than an empty
    // directory; a rename of `route.ts` should not silently disable the gate.
    expect(routes.length).toBeGreaterThanOrEqual(20);
    expect(routes.map((route) => route.key)).toContain(
      "apps/web/src/app/api/applications/route.ts",
    );
  });

  it("finds at least one exported HTTP method in every route file", () => {
    const unparsed = routes
      .filter((route) => route.methods.size === 0)
      .map((route) => route.key);
    expect(
      unparsed,
      `These route files export no recognized HTTP method. Either the handler is named ` +
        `differently (update the inventory) or the file is not a route:`,
    ).toEqual([]);
  });

  it("requires every exported method to call requireUserRequest unless allowlisted", () => {
    const violations: string[] = [];
    for (const route of routes) {
      if (PUBLIC_ROUTES.has(route.key)) continue;
      for (const method of route.methods.keys()) {
        const node = route.methods.get(method);
        if (!node || !callsGuard(node)) violations.push(`${route.key}::${method}`);
      }
    }

    expect(
      violations,
      `Unguarded API methods. Call requireUserRequest(req) first, or add the route ` +
        `to PUBLIC_ROUTES with a reason:`,
    ).toEqual([]);
  });

  it("keeps the public allowlist exact: no stale entries", () => {
    const keys = new Set(routes.map((route) => route.key));
    const stale = [...PUBLIC_ROUTES.keys()].filter((key) => !keys.has(key));
    expect(stale, `PUBLIC_ROUTES names route files that no longer exist:`).toEqual([]);
  });
});
