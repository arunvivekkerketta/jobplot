import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Models whose rows belong to one account, mapped to the predicate that proves
 * it. `userId` is a column on the row; the dotted paths are relation filters on
 * the owning parent, for tables that do not repeat their owner.
 *
 * MatchScore is deliberately absent: its upsert is keyed by
 * `jobId_profileId_algoVersion`, so it cannot carry a `userId` predicate, and it
 * is written only through `saveMatchScore`, which verifies the profile belongs
 * to the caller first.
 */
export const TENANT_OWNERS = {
  Profile: "userId",
  Settings: "userId",
  AnswerBankEntry: "userId",
  Document: "userId",
  Application: "userId",
  AutopilotRun: "userId",
  PasswordResetToken: "userId",
  Session: "userId",
  GapReport: "userId",
  Fact: "profile.userId",
  ResumeVersion: "profile.userId",
  ApplicationEvent: "application.userId",
  ProjectPlan: "gapReport.userId",
} as const;

export type TenantModel = keyof typeof TENANT_OWNERS;

/**
 * The operations that can change a row that already exists. Creates are not
 * listed: a create carries the owner it claims, and Prisma cannot point one at
 * somebody else's row.
 */
const GUARDED_OPERATIONS = new Set([
  "update",
  "updateMany",
  "delete",
  "deleteMany",
  "upsert",
]);

/** A write on a tenant-owned model that named no owner. */
export class TenantScopeError extends Error {
  constructor(
    readonly model: string,
    readonly operation: string,
    readonly owner: string,
  ) {
    super(
      `Refusing ${model}.${operation}: the where clause carries no "${owner}" predicate.`,
    );
    this.name = "TenantScopeError";
  }
}

/**
 * The one deliberate way past the guard: a sweeper that is cross-tenant by
 * design (a claim sweep, a stale-run sweep). It is scoped, named and only ever
 * entered from the data layer, never from a request handler.
 */
const systemScope = new AsyncLocalStorage<string>();

export function withSystemWrites<T>(
  reason: string,
  run: () => Promise<T> | T,
): Promise<T> {
  // Prisma's promises are lazy: the query only runs when something awaits it.
  // Awaiting inside the scope keeps the store alive for that execution, not just
  // for the synchronous call that built the promise.
  return systemScope.run(reason, async () => await run()) as Promise<T>;
}

/** The reason the current call is inside a system scope, or null. */
export function systemWriteReason(): string | null {
  return systemScope.getStore() ?? null;
}

function ownerValue(value: unknown): boolean {
  if (typeof value === "string") return value.length > 0;
  if (!value || typeof value !== "object") return false;
  const filter = value as Record<string, unknown>;
  if ("equals" in filter) return ownerValue(filter.equals);
  if ("in" in filter) return Array.isArray(filter.in) && filter.in.length > 0;
  // `not`, `notIn`, `contains` and an empty filter all still match other rows,
  // so none of them is an ownership predicate.
  return false;
}

function predicateAt(where: unknown, path: readonly string[]): boolean {
  let node: unknown = where;
  for (let index = 0; index < path.length; index += 1) {
    if (!node || typeof node !== "object") return false;
    const key = path[index] as string;
    const next = (node as Record<string, unknown>)[key];
    if (index === path.length - 1) return ownerValue(next);
    // `profile: { is: { userId } }` is the same predicate spelled out.
    node =
      next && typeof next === "object" && "is" in (next as Record<string, unknown>)
        ? (next as Record<string, unknown>).is
        : next;
  }
  return false;
}

function hasOwnerPredicate(where: unknown, owner: string): boolean {
  const path = owner.split(".");
  if (predicateAt(where, path)) return true;

  // A compound unique nests the owner one level down:
  // `{ userId_key: { userId, key } }`. Only single-column owners can appear that
  // way, and only inside an object that is itself part of `where`.
  if (path.length !== 1 || !where || typeof where !== "object") return false;
  return Object.values(where as Record<string, unknown>).some(
    (value) =>
      value !== null &&
      typeof value === "object" &&
      predicateAt(value, path),
  );
}

/**
 * Fails closed: an update, upsert or delete on a tenant-owned model throws
 * unless its `where` names the owning account. Called by the client extension
 * below, so it covers request handlers, workers and transactions alike.
 */
export function assertTenantWriteScope(
  model: string | undefined,
  operation: string,
  args: unknown,
): void {
  if (!model) return;
  const owner = TENANT_OWNERS[model as TenantModel];
  if (!owner) return;
  if (!GUARDED_OPERATIONS.has(operation)) return;
  if (systemScope.getStore()) return;

  const where =
    args && typeof args === "object"
      ? (args as { where?: unknown }).where
      : undefined;
  if (hasOwnerPredicate(where, owner)) return;
  throw new TenantScopeError(model, operation, owner);
}
