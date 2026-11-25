import { createHash, randomBytes } from "node:crypto";
import { hash as argonHash, verify as argonVerify } from "@node-rs/argon2";
import { Prisma, PrismaClient } from "@prisma/client";
import { redactDeep } from "@jobpilot/llm";
import {
  DecryptionError,
  LOGIN_ATTEMPT_RETENTION_DAYS,
  LOGIN_FAILURE_WINDOW_MINUTES,
  buildFactIndex,
  decrypt,
  encrypt,
  isLoginLocked,
  loginThrottleScope,
  SESSION_RETENTION_DAYS,
  SESSION_TOUCH_INTERVAL_SECONDS,
  sessionExpiryFrom,
  sessionState,
  stepUpThrottleScope,
  type JsonResumeProfile,
  type LoginThrottleScope,
  type SessionState,
  type StepUpThrottleScope,
} from "@jobpilot/core";
import { EMBEDDING_MODEL, hashEmbedding, vectorLiteral } from "@jobpilot/core";
import {
  canonicalizeUrl,
  contentHashOf,
  type JobDraft,
} from "@jobpilot/sources";

import {
  assertTenantWriteScope,
  withSystemWrites,
} from "./tenant-writes.js";

export {
  TENANT_OWNERS,
  TenantScopeError,
  systemWriteReason,
  withSystemWrites,
} from "./tenant-writes.js";

/**
 * P2025 is "the filter matched no row". Checked by code rather than `instanceof`
 * because the extension below re-exports its own error classes.
 */
function isRecordNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "P2025"
  );
}

/** The product's only password hash: argon2id with the library defaults. */
export const hashPassword = argonHash;
export const verifyPassword = argonVerify;

/**
 * Every write on a tenant-owned model passes the guard first (gate 38), so a
 * route, worker or transaction that forgets `userId` fails closed with
 * `TenantScopeError` instead of touching a row it does not own. Reads are
 * already owner-scoped by their callers; this closes the write side.
 */
/**
 * An optional, explicit pool bound (gate 47's e2e follow-up).
 *
 * A second server on the same machine — the e2e suite's own, next to a running
 * `pnpm dev` — pushed the pool past Postgres `max_connections` (100) and a page
 * render failed with "make sure your database server is running", which reads like
 * a crash and is really exhaustion. When `PRISMA_POOL_LIMIT` is set the client gets
 * a bounded pool; unset (development, production) keeps Prisma's own default.
 */
function boundedDatasourceUrl(): string | undefined {
  const limit = process.env.PRISMA_POOL_LIMIT?.trim();
  const base = process.env.DATABASE_URL;
  if (!limit || !base) return undefined;
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}connection_limit=${limit}&pool_timeout=20&connect_timeout=10`;
}

export const prisma = new PrismaClient(
  boundedDatasourceUrl() ? { datasourceUrl: boundedDatasourceUrl() } : undefined,
).$extends({
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        assertTenantWriteScope(model, operation, args);
        return query(args);
      },
    },
  },
});

/**
 * Interactive transactions hold a pooled connection until they commit. Prisma's
 * default maxWait of 2s surfaces as "Unable to start a transaction in the given
 * time" when concurrent requests write the same profile row (two imports, or an
 * import racing a render), so the write paths give the pool room to queue.
 */
const TX_OPTIONS = { maxWait: 15_000, timeout: 30_000 } as const;

export interface AuditInput {
  actor: "SYSTEM" | "USER" | "LLM" | "BROWSER";
  action: string;
  entityType: string;
  entityId?: string;
  /**
   * The account the row is about. A per-account query filters this column
   * instead of inferring an owner from `entityId`, whose meaning depends on
   * `entityType` (gate 32.3).
   */
  actorUserId?: string;
  payload: Record<string, unknown>;
}

/**
 * Verifies the append-only audit chain in the database (gate 34). Returns the
 * number of rows checked and the first `seq` whose stored hash or previous link
 * does not match; `brokenSeq: null` means intact.
 */
export async function verifyAuditChain(): Promise<{
  checked: number;
  brokenSeq: string | null;
}> {
  const [row] = await prisma.$queryRaw<Array<{ checked: bigint; broken_seq: bigint | null }>>`
    SELECT checked, broken_seq FROM audit_chain_verify()
  `;
  return {
    checked: Number(row?.checked ?? 0),
    brokenSeq: row?.broken_seq == null ? null : String(row.broken_seq),
  };
}

/** Writes an AuditLog row; the payload passes through redaction first (I7/I8). */
export async function writeAudit(entry: AuditInput): Promise<void> {
  await prisma.auditLog.create({
    data: {
      actor: entry.actor,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      actorUserId: entry.actorUserId,
      payload: redactDeep(entry.payload) as object,
    },
  });
}

function toDate(date?: string): Date | null {
  if (!date) return null;
  const d = new Date(`${date.slice(0, 7)}-01T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export interface RenderedDocumentInput {
  userId: string;
  format: string;
  contentBase64: string;
  validationReport: Record<string, unknown>;
  metadata: Record<string, unknown>;
  auditPayload: Record<string, unknown>;
}

/**
 * Stores a rendered document and its audit row in one transaction (I8), so a
 * document can never exist without the record of who generated it.
 */
export async function saveRenderedDocument(
  input: RenderedDocumentInput,
): Promise<{ id: string; createdAt: Date }> {
  return prisma.$transaction(async (tx) => {
    const saved = await tx.document.create({
      data: {
        userId: input.userId,
        type: "RESUME",
        format: input.format,
        content: input.contentBase64,
        validationReport: input.validationReport as Prisma.InputJsonValue,
        metadata: input.metadata as Prisma.InputJsonValue,
      },
    });
    await tx.auditLog.create({
      data: {
        actor: "USER",
        action: "document.render",
        entityType: "Document",
        entityId: saved.id,
        actorUserId: input.userId,
        payload: redactDeep(input.auditPayload) as Prisma.InputJsonValue,
      },
    });
    return { id: saved.id, createdAt: saved.createdAt };
  }, TX_OPTIONS);
}

export interface SaveProfileResult {
  profileId: string;
  version: number;
  factCount: number;
}

/**
 * Persists the master profile and rebuilds the Fact table in one transaction
 * (gate 1.10). The fact rows are replaced atomically; any failure rolls back
 * both the profile JSON and the facts.
 */
export async function saveProfileWithFacts(
  userId: string,
  profile: JsonResumeProfile,
): Promise<SaveProfileResult> {
  const factRows = buildFactRows(profile);
  const result = await prisma.$transaction(async (tx) => {
    const existing = await tx.profile.findUnique({ where: { userId } });
    const version = (existing?.version ?? 0) + 1;
    const data = {
      jsonResume: profile as object,
      version,
      updatedAt: new Date(),
    };
    const saved = existing
      ? await tx.profile.update({ where: { userId }, data })
      : await tx.profile.create({ data: { ...data, userId } });

    // The profile was just upserted by `userId`, and the delete repeats that
    // ownership rather than trusting the id it read back (gate 38).
    await tx.fact.deleteMany({
      where: { profileId: saved.id, profile: { is: { userId } } },
    });
    await tx.fact.createMany({
      data: factRows.map((f) => ({ ...f, profileId: saved.id })),
    });

    await tx.auditLog.create({
      data: {
        actor: "USER",
        action: "profile.save",
        entityType: "Profile",
        entityId: saved.id,
        actorUserId: userId,
        payload: redactDeep({
          version,
          factCount: factRows.length,
          name: profile.basics.name,
        }) as object,
      },
    });

    return { profileId: saved.id, version, factCount: factRows.length };
  }, TX_OPTIONS);
  return result;
}

export interface SaveJobsResult {
  created: number;
  updated: number;
  total: number;
  ids: string[];
}

/**
 * Upserts normalized postings on their canonical URL, so the same role arriving
 * from a board, an email link or a manual paste updates one row instead of
 * creating duplicates (gates 3.10, 3.11). The `job.import` audit row is written
 * in the same transaction as the postings (I8).
 *
 * `actorUserId` says whose action this was (gate 46). The *job* row is global
 * content with no owner, but a person pasting a posting or fetching a board is
 * acting on their own account, and the audit page only shows rows attributed to
 * the signed-in account (gate 20j). Without this the owner's own import wrote a
 * row nobody could see — including the owner. A worker sweep passes no user and
 * the column stays null, which is the honest answer for a batch no single account
 * asked for.
 */
export async function saveJobs(
  drafts: JobDraft[],
  options: { actor?: "SYSTEM" | "USER"; actorUserId?: string | null } = {},
): Promise<SaveJobsResult> {
  if (drafts.length === 0) {
    return { created: 0, updated: 0, total: 0, ids: [] };
  }

  return prisma.$transaction(async (tx) => {
    let created = 0;
    let updated = 0;
    const ids: string[] = [];
    const fetchedAt = new Date();

    for (const draft of drafts) {
      const canonicalUrl = canonicalizeUrl(draft.url);
      const parsed = {
        ...draft.parsed,
        ...(draft.keywords.length > 0 ? { keywords: draft.keywords } : {}),
      };
      const data = {
        source: draft.source,
        externalId: draft.externalId ?? null,
        url: draft.url,
        canonicalUrl,
        company: draft.company,
        title: draft.title,
        location: draft.location ?? null,
        remote: draft.remote,
        salaryMin: draft.salaryMin ?? null,
        salaryMax: draft.salaryMax ?? null,
        currency: draft.currency ?? null,
        descriptionText: draft.descriptionText,
        parsed: parsed as Prisma.InputJsonValue,
        postedAt: draft.postedAt ? new Date(draft.postedAt) : null,
        contentHash: contentHashOf(draft),
        fetchedAt,
      };

      const existing = await tx.job.findUnique({
        where: { canonicalUrl },
        select: { id: true },
      });

      if (existing) {
        const saved = await tx.job.update({
          where: { id: existing.id },
          data,
          select: { id: true },
        });
        updated += 1;
        ids.push(saved.id);
      } else {
        const saved = await tx.job.create({ data, select: { id: true } });
        created += 1;
        ids.push(saved.id);
      }
    }

    await tx.auditLog.create({
      data: {
        actor: options.actor ?? "USER",
        action: "job.import",
        entityType: "Job",
        actorUserId: options.actorUserId ?? null,
        payload: redactDeep({
          created,
          updated,
          total: drafts.length,
          sources: [...new Set(drafts.map((draft) => draft.source))],
        }) as Prisma.InputJsonValue,
      },
    });

    return { created, updated, total: drafts.length, ids };
  }, TX_OPTIONS);
}

interface FactRow {
  fid: string;
  path: string;
  kind: string;
  text: string;
  entities: string[];
  numbers: string[];
  startDate: Date | null;
  endDate: Date | null;
}

/** Builds Fact table rows from the canonical Fact Index so counts never drift. */
export function buildFactRows(profile: JsonResumeProfile): FactRow[] {
  return buildFactIndex(profile).facts.map((f) => ({
    fid: f.fid,
    path: f.path,
    kind: f.kind,
    text: f.text,
    entities: f.entities,
    numbers: f.numbers,
    startDate: toDate(f.startDate),
    endDate: toDate(f.endDate),
  }));
}

/** One browser action the executor performed; audited individually (I8). */
export interface ApplicationAction {
  kind: string;
  detail: string;
  field?: string;
}

/**
 * Queues an application for a job. `(userId, jobId)` is unique, so a second call
 * by the same account returns its existing row instead of creating a duplicate
 * (gate 4.6) — and another account's row is never returned.
 */
export async function createApplication(input: {
  userId: string;
  jobId: string;
  portal: string;
  mode?: "COPILOT" | "AUTOPILOT";
}): Promise<{ id: string; status: string }> {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.application.findUnique({
      where: { userId_jobId: { userId: input.userId, jobId: input.jobId } },
      select: { id: true, status: true },
    });
    if (existing) return existing;

    const created = await tx.application.create({
      data: {
        userId: input.userId,
        jobId: input.jobId,
        portal: input.portal,
        status: "QUEUED",
        mode: input.mode ?? "COPILOT",
        events: {
          create: { type: "CREATED", payload: { portal: input.portal, mode: input.mode ?? "COPILOT" } },
        },
      },
      select: { id: true, status: true },
    });

    await tx.auditLog.create({
      data: {
        actor: input.mode === "AUTOPILOT" ? "SYSTEM" : "USER",
        action: "application.create",
        entityType: "Application",
        entityId: created.id,
        actorUserId: input.userId,
        payload: redactDeep({
          userId: input.userId,
          jobId: input.jobId,
          portal: input.portal,
          mode: input.mode ?? "COPILOT",
        }) as object,
      },
    });

    return created;
  }, TX_OPTIONS);
}

/**
 * How long one run may hold an application before the claim is considered
 * abandoned. `claimApplication` lets another run take a claim older than this, and
 * `releaseStaleApplicationClaims` hands such a row back to the queue (H5).
 */
export const CLAIM_STALE_MS = 30 * 60_000;
/** Statuses a run may pick up: anything waiting for another attempt. */
const CLAIMABLE_STATUSES = ["QUEUED", "PAUSED_NEEDS_HUMAN", "BLOCKED"];

/**
 * Takes ownership of one application for one run (H5). A single conditional
 * UPDATE decides the winner, so two processes racing on the same row cannot both
 * be told they may open the browser.
 */
export async function claimApplication(
  applicationId: string,
  now = new Date(),
): Promise<boolean> {
  const staleBefore = new Date(now.getTime() - CLAIM_STALE_MS);
  // Cross-tenant by design: a worker claims a row the queue already selected for
  // it. This is the explicit system scope, not a missing predicate (gate 38).
  return withSystemWrites("auto-pilot claim of a queued row", async () => {
    const claimed = await prisma.application.updateMany({
    where: {
      id: applicationId,
      OR: [
        // Waiting for another attempt, and nobody holds it (or the holder died
        // long enough ago that its claim is stale).
        {
          AND: [
            { status: { in: CLAIMABLE_STATUSES } },
            { OR: [{ claimedAt: null }, { claimedAt: { lt: staleBefore } }] },
          ],
        },
        // A crashed run leaves the row RUNNING; a stale one must be recoverable,
        // otherwise the posting is locked out for ever (H5).
        { AND: [{ status: "RUNNING" }, { claimedAt: { lt: staleBefore } }] },
      ],
    },
      data: { status: "RUNNING", claimedAt: now },
    });
    return claimed.count === 1;
  });
}

/** Gives a claim back without recording a result: the browser never opened. */
export async function releaseApplication(applicationId: string): Promise<void> {
  // The same explicit system scope as the claim: a run gives back what it took.
  await withSystemWrites("auto-pilot release of a claimed row", () =>
    prisma.application.updateMany({
      where: { id: applicationId, status: "RUNNING" },
      data: { status: "QUEUED", claimedAt: null },
    }),
  );
}

/**
 * Releases applications a run claimed and never finished — a crashed process, a
 * killed container, a deploy in the middle of a batch.
 *
 * Releasing matters because nothing else would: `claimApplication` can only take a
 * claim that is *offered* to it, and candidate selection skips a row that is
 * RUNNING, so without this sweep that posting would be stranded for ever. Each
 * released row gets an ApplicationEvent and the sweep writes one audit row (I8).
 */
export async function releaseStaleApplicationClaims(input: {
  olderThan: Date;
}): Promise<{ released: number; ids: string[] }> {
  // A sweep is cross-tenant on purpose: it looks for claims left behind by a
  // crashed run across every account.
  return withSystemWrites("stale application claim sweep", () =>
  prisma.$transaction(async (tx) => {
    const stale = await tx.application.findMany({
      where: { status: "RUNNING", claimedAt: { lt: input.olderThan } },
      select: { id: true },
      orderBy: { claimedAt: "asc" },
      take: 200,
    });

    const released: string[] = [];
    for (const row of stale) {
      // Conditional again: a run may have recorded its result between the read and
      // this write, and a finished row must not be sent back to the queue.
      const updated = await tx.application.updateMany({
        where: {
          id: row.id,
          status: "RUNNING",
          claimedAt: { lt: input.olderThan },
        },
        data: { status: "QUEUED", claimedAt: null },
      });
      if (updated.count !== 1) continue;
      released.push(row.id);
      await tx.applicationEvent.create({
        data: {
          applicationId: row.id,
          type: "CLAIM_RELEASED",
          payload: {
            reason: "stale claim",
            claimedBefore: input.olderThan.toISOString(),
          },
        },
      });
    }

    if (released.length > 0) {
      await tx.auditLog.create({
        data: {
          actor: "SYSTEM",
          action: "application.claim.released",
          entityType: "Application",
          entityId: released[0] as string,
          payload: { released: released.length, ids: released },
        },
      });
    }

    return { released: released.length, ids: released };
  }, TX_OPTIONS),
  );
}

export interface RecordResultInput {
  /**
   * The account reporting the result. It is part of the UPDATE's own filter, not a
   * precondition a caller has to remember: a route or worker that forgets to check
   * first still cannot rewrite another account's row.
   */
  userId: string;
  applicationId: string;
  status: string;
  actions: ApplicationAction[];
  reason?: string;
  submissionText?: string;
  /** The questions the run could not answer: keys and reasons, never values. */
  needsHuman?: Array<{ key: string | null; reason: string }>;
}

/**
 * Stores the outcome of one executor run: the status, one ApplicationEvent per
 * browser action and its own AuditLog row, plus a summary audit row, all in one
 * transaction (gate 4.9).
 *
 * `null` means the row does not exist *or* is not this account's — the caller
 * cannot tell the two apart, and no write happened either way.
 */
export async function recordApplicationResult(
  input: RecordResultInput,
): Promise<{ id: string; status: string; events: number } | null> {
  try {
    return await prisma.$transaction(async (tx) => {
      const updated = await tx.application.update({
        where: { id: input.applicationId, userId: input.userId },
        data: {
          status: input.status,
          // The run that owned this row is finished with it, whatever the outcome.
          claimedAt: null,
          ...(input.status === "SUBMITTED" ? { submittedAt: new Date() } : {}),
          ...(input.reason ? { notes: input.reason } : {}),
          ...(input.submissionText
            ? { answers: { confirmation: input.submissionText } as Prisma.InputJsonValue }
            : {}),
          events: {
            create: [
              {
                type: "STATUS",
                payload: { status: input.status, reason: input.reason ?? null },
              },
              ...(input.needsHuman ?? []).map((field) => ({
                type: "NEEDS_HUMAN",
                payload: { key: field.key, reason: field.reason },
              })),
              ...input.actions.map((action) => ({
                type: action.kind,
                payload: { detail: action.detail, field: action.field ?? null },
              })),
            ],
          },
        },
        select: { id: true, status: true, _count: { select: { events: true } } },
      });

      // One INSERT per action, not createMany: the chain trigger takes the tip
      // from rows already inserted, and a multi-row statement's BEFORE trigger
      // cannot see its sibling rows (gate 34).
      for (const action of input.actions) {
        await tx.auditLog.create({
          data: {
            actor: "BROWSER",
            action: `browser.${action.kind.toLowerCase()}`,
            entityType: "Application",
            entityId: input.applicationId,
            actorUserId: input.userId,
            payload: redactDeep({
              detail: action.detail,
              field: action.field ?? null,
            }) as Prisma.InputJsonValue,
          },
        });
      }

      await tx.auditLog.create({
        data: {
          actor: "BROWSER",
          action: "application.result",
          entityType: "Application",
          entityId: input.applicationId,
          actorUserId: input.userId,
          payload: redactDeep({
            status: input.status,
            reason: input.reason ?? null,
            actions: input.actions.length,
          }) as object,
        },
      });

      return { id: updated.id, status: updated.status, events: updated._count.events };
    }, TX_OPTIONS);
  } catch (error) {
    // P2025 is "no row matched the filter": a missing id and another account's id
    // are the same answer, so a caller can map both to 404 without a second read.
    if (isRecordNotFound(error)) {
      return null;
    }
    throw error;
  }
}

export interface SaveMatchScoreInput {
  /** The account the profile must belong to; verified before the write. */
  userId: string;
  jobId: string;
  profileId: string;
  score: number;
  breakdown: Record<string, unknown>;
  explanation: string;
  algoVersion: number;
}

/**
 * One MatchScore per (job, profile, algoVersion): recomputing overwrites the row
 * in place, and changing the algorithm creates a new version instead of
 * silently rewriting history (gate 5.5).
 */
export async function saveMatchScore(
  input: SaveMatchScoreInput,
): Promise<{ id: string; score: number } | null> {
  // MatchScore repeats no owner: its upsert is keyed by
  // (job, profile, algoVersion). Ownership is therefore proved before the write,
  // and a profile that is not this account's writes nothing (gate 38).
  const profile = await prisma.profile.findFirst({
    where: { id: input.profileId, userId: input.userId },
    select: { id: true },
  });
  if (!profile) return null;

  return prisma.matchScore.upsert({
    where: {
      jobId_profileId_algoVersion: {
        jobId: input.jobId,
        profileId: input.profileId,
        algoVersion: input.algoVersion,
      },
    },
    update: {
      score: input.score,
      breakdown: input.breakdown as Prisma.InputJsonValue,
      explanation: input.explanation,
    },
    create: {
      jobId: input.jobId,
      profileId: input.profileId,
      score: input.score,
      breakdown: input.breakdown as Prisma.InputJsonValue,
      explanation: input.explanation,
      algoVersion: input.algoVersion,
    },
    select: { id: true, score: true },
  });
}

/** Matches for one profile, best first, optionally above a threshold (gate 5.2). */
export async function listMatches(
  profileId: string,
  options: { threshold?: number; take?: number } = {},
) {
  return prisma.matchScore.findMany({
    where: {
      profileId,
      ...(options.threshold !== undefined ? { score: { gte: options.threshold } } : {}),
    },
    orderBy: [{ score: "desc" }, { id: "asc" }],
    take: options.take ?? 50,
    include: {
      job: {
        select: {
          id: true,
          title: true,
          company: true,
          location: true,
          remote: true,
          url: true,
          postedAt: true,
        },
      },
    },
  });
}

/** Stores a deterministic embedding for a posting, plus the model that made it. */
export async function saveJobEmbedding(
  jobId: string,
  text: string,
  model: string = EMBEDDING_MODEL,
): Promise<number[]> {
  const vector = hashEmbedding(text);
  await prisma.$executeRaw`
    UPDATE "Job"
       SET embedding = ${vectorLiteral(vector)}::vector,
           "embeddingModel" = ${model}
     WHERE id = ${jobId}
  `;
  return vector;
}

/** Reads a stored embedding back, with its dimensionality, for verification. */
export async function getJobEmbedding(
  jobId: string,
): Promise<{ vector: number[]; dims: number; model: string | null } | null> {
  const rows = await prisma.$queryRaw<
    Array<{ embedding: string | null; dims: number | null; model: string | null }>
  >`
    SELECT embedding::text AS embedding,
           vector_dims(embedding) AS dims,
           "embeddingModel" AS model
      FROM "Job"
     WHERE id = ${jobId}
  `;
  const row = rows[0];
  if (!row?.embedding) return null;
  return {
    vector: JSON.parse(row.embedding) as number[],
    dims: row.dims ?? 0,
    model: row.model,
  };
}

/** Nearest postings to a text, by cosine distance in pgvector (gate 5.6). */
export async function rankJobsBySimilarity(
  text: string,
  limit = 5,
): Promise<Array<{ id: string; title: string; similarity: number }>> {
  const literal = vectorLiteral(hashEmbedding(text));
  const rows = await prisma.$queryRaw<
    Array<{ id: string; title: string; similarity: number }>
  >`
    SELECT id, title, 1 - (embedding <=> ${literal}::vector) AS similarity
      FROM "Job"
     WHERE embedding IS NOT NULL
     ORDER BY embedding <=> ${literal}::vector
     LIMIT ${limit}
  `;
  return rows.map((row) => ({ ...row, similarity: Number(row.similarity) }));
}

export interface GapReportInput {
  userId: string;
  inputJobIds: string[];
  gaps: Array<{ keyword: string; jobs: string[]; severity: "high" | "medium" | "low" }>;
}

/** Stores the skill gaps found across the postings the user picked (gate 5.7). */
export async function saveGapReport(input: GapReportInput): Promise<{ id: string }> {
  return prisma.$transaction(async (tx) => {
    const report = await tx.gapReport.create({
      data: {
        userId: input.userId,
        inputJobIds: input.inputJobIds,
        gaps: input.gaps as unknown as Prisma.InputJsonValue,
      },
      select: { id: true },
    });
    await tx.auditLog.create({
      data: {
        actor: "SYSTEM",
        action: "match.gap",
        entityType: "GapReport",
        entityId: report.id,
        actorUserId: input.userId,
        payload: redactDeep({
          jobs: input.inputJobIds.length,
          gaps: input.gaps.length,
        }) as object,
      },
    });
    return report;
  }, TX_OPTIONS);
}

/**
 * Project plans start as SUGGESTED with no repository and no measured metrics,
 * so nothing can claim a result that was never built (gate 5.8).
 */
export async function saveProjectPlans(
  gapReportId: string,
  blueprints: Array<{ title: string; steps: string[] }>,
): Promise<number> {
  if (blueprints.length === 0) return 0;
  const result = await prisma.projectPlan.createMany({
    data: blueprints.map((blueprint) => ({
      gapReportId,
      blueprint: blueprint as unknown as Prisma.InputJsonValue,
      status: "SUGGESTED",
    })),
  });
  return result.count;
}

export interface SaveResumeVersionInput {
  profileId: string;
  jobId?: string | null;
  tailoredJson: unknown;
  validationReport: unknown;
  keywordReport: unknown;
}

/**
 * Stores a tailored version with its claim-check and keyword reports, plus the
 * `resume.tailor` audit row in the same transaction (I8, gate 6.3).
 */
export async function saveResumeVersion(
  input: SaveResumeVersionInput,
): Promise<{ id: string; approvedAt: Date | null }> {
  return prisma.$transaction(async (tx) => {
    const version = await tx.resumeVersion.create({
      data: {
        profileId: input.profileId,
        jobId: input.jobId ?? null,
        tailoredJson: input.tailoredJson as Prisma.InputJsonValue,
        validationReport: input.validationReport as Prisma.InputJsonValue,
        keywordReport: input.keywordReport as Prisma.InputJsonValue,
      },
      // The version does not repeat its owner; the profile it belongs to does.
      select: { id: true, approvedAt: true, profile: { select: { userId: true } } },
    });

    const keywordReport = input.keywordReport as { finalCoverage?: number } | null;
    await tx.auditLog.create({
      data: {
        actor: "SYSTEM",
        action: "resume.tailor",
        entityType: "ResumeVersion",
        entityId: version.id,
        actorUserId: version.profile.userId,
        payload: redactDeep({
          jobId: input.jobId ?? null,
          finalCoverage: keywordReport?.finalCoverage ?? null,
        }) as object,
      },
    });

    return { id: version.id, approvedAt: version.approvedAt };
  }, TX_OPTIONS);
}

/**
 * Attaches the rendered files; `pdfPath`/`docxPath` are download URLs. A version
 * is addressed through its owner's predicate, so an id alone cannot attach files
 * to somebody else's version (gate 38).
 */
export async function setResumeVersionArtifacts(input: {
  id: string;
  userId: string;
  artifacts: { pdfPath?: string | null; docxPath?: string | null };
}): Promise<boolean> {
  const { count } = await prisma.resumeVersion.updateMany({
    where: { id: input.id, profile: { is: { userId: input.userId } } },
    data: {
      ...(input.artifacts.pdfPath !== undefined
        ? { pdfPath: input.artifacts.pdfPath }
        : {}),
      ...(input.artifacts.docxPath !== undefined
        ? { docxPath: input.artifacts.docxPath }
        : {}),
    },
  });
  return count === 1;
}

/**
 * Approval is explicit and audited; it is what the submit path checks (gate
 * 6.4). `null` means the version does not exist *or* is not this account's: the
 * caller cannot tell the two apart, and nothing was written either way.
 */
export async function approveResumeVersion(input: {
  id: string;
  userId: string;
}): Promise<{ id: string; approvedAt: Date | null } | null> {
  try {
  // `await` matters: without it the rejection escapes the catch below.
  return await prisma.$transaction(async (tx) => {
    const version = await tx.resumeVersion.update({
      where: { id: input.id, profile: { is: { userId: input.userId } } },
      data: { approvedAt: new Date() },
      select: { id: true, approvedAt: true, profile: { select: { userId: true } } },
    });
    await tx.auditLog.create({
      data: {
        actor: "USER",
        action: "resume.approve",
        entityType: "ResumeVersion",
        entityId: version.id,
        actorUserId: version.profile.userId,
        payload: { approvedAt: version.approvedAt?.toISOString() ?? null },
      },
    });
    return version;
  }, TX_OPTIONS);
  } catch (error) {
    // P2025 is "no row matched the filter": a missing id and another account's
    // id are the same answer, so a caller can map both to 404.
    if (isRecordNotFound(error)) {
      return null;
    }
    throw error;
  }
}

export async function listResumeVersions(profileId: string, take = 25) {
  return prisma.resumeVersion.findMany({
    where: { profileId },
    orderBy: { id: "desc" },
    take,
  });
}

export async function findResumeVersion(input: { id: string; profileId: string }) {
  return prisma.resumeVersion.findFirst({
    where: { id: input.id, profileId: input.profileId },
    select: {
      id: true,
      profileId: true,
      approvedAt: true,
      jobId: true,
      pdfPath: true,
      docxPath: true,
      keywordReport: true,
    },
  });
}

export interface AnswerInput {
  userId: string;
  key: string;
  questionPattern?: string | null;
  answer: string;
  sensitive: boolean;
}

/** User-scoped Answer Bank write; the unique key makes editing an upsert (gate 6.5). */
export async function upsertAnswer(
  input: AnswerInput,
): Promise<{ id: string; key: string }> {
  return prisma.$transaction(async (tx) => {
    const entry = await tx.answerBankEntry.upsert({
      where: { userId_key: { userId: input.userId, key: input.key } },
      update: {
        // Sensitive answers are encrypted at rest (I7); the column only ever holds
        // plaintext for non-sensitive entries.
        answer: input.sensitive ? encrypt(input.answer) : input.answer,
        sensitive: input.sensitive,
        ...(input.questionPattern !== undefined
          ? { questionPattern: input.questionPattern }
          : {}),
      },
      create: {
        userId: input.userId,
        key: input.key,
        questionPattern: input.questionPattern ?? null,
        answer: input.sensitive ? encrypt(input.answer) : input.answer,
        sensitive: input.sensitive,
        source: "USER",
      },
      select: { id: true, key: true },
    });
    await tx.auditLog.create({
      data: {
        actor: "USER",
        action: "answer.save",
        entityType: "AnswerBankEntry",
        entityId: entry.id,
        actorUserId: input.userId,
        // The answer text itself is never logged (I5/I7).
        payload: { key: entry.key, sensitive: input.sensitive },
      },
    });
    return entry;
  }, TX_OPTIONS);
}

/**
 * Records one password attempt (M7). The address is normalized so a differently
 * cased sign-in counts against the same account, and rows older than the
 * retention window are removed on the way through.
 */
export async function recordLoginAttempt(
  email: string,
  ok: boolean,
  ip?: string | null,
): Promise<void> {
  const normalized = email.trim().toLowerCase();
  await prisma.loginAttempt.create({
    data: { email: normalized, ip: ip?.slice(0, 64) ?? null, ok },
  });
  const cutoff = new Date(Date.now() - LOGIN_ATTEMPT_RETENTION_DAYS * 24 * 60 * 60_000);
  await prisma.loginAttempt.deleteMany({ where: { at: { lt: cutoff } } });
}

export interface SessionSummary {
  id: string;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  ip: string | null;
  userAgent: string | null;
  state: SessionState;
  current: boolean;
}

/**
 * Opens a device session at sign-in (gate 40). The absolute deadline is stamped
 * here and never extended; the JWT carries the returned id as `sid`.
 */
export async function createSession(input: {
  userId: string;
  ip?: string | null;
  userAgent?: string | null;
  now?: Date;
}): Promise<{ id: string; expiresAt: Date }> {
  const now = input.now ?? new Date();
  return prisma.session.create({
    data: {
      userId: input.userId,
      // Bounded: a hostile header must not grow a column without limit.
      ip: input.ip?.slice(0, 64) ?? null,
      userAgent: input.userAgent?.slice(0, 300) ?? null,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: sessionExpiryFrom(now),
    },
    select: { id: true, expiresAt: true },
  });
}

/**
 * Why a given token may not be used, or null when it names no session of this
 * account. Always scoped to the user, so another account's session id answers
 * exactly like an id that does not exist.
 */
export async function sessionStatus(input: {
  sessionId: string;
  userId: string;
  now?: Date;
}): Promise<SessionState | null> {
  // Asked through the same lookup the request path uses, so the two answers cannot
  // drift apart. Callers that also need the account's version use `readSession`
  // directly and skip this second call entirely.
  return (await readSession(input))?.state ?? null;
}

/**
 * Whether this session may still be used, and the account's current
 * `sessionVersion`, in one statement (gate 44).
 *
 * An authenticated read needs both answers on every request: the session row says
 * whether the device was revoked or timed out, the version says whether a password
 * change or reset has invalidated the token that named it. Asking for them as two
 * queries meant the common case — a healthy session — paid for the round trips
 * three times over, which is the dominant cost of serving a page.
 *
 * The join is written as SQL because that is the only way to get the session row
 * and the account column back from one statement: Prisma's `include` on a to-one
 * relation issues its own query unless the `relationJoins` preview is enabled. The
 * two tables share `userId`, so the join costs nothing the row lookup did not
 * already do.
 *
 * Returns null when the id names no session of this account — which is also what
 * an id belonging to somebody else answers, and what a missing account answers
 * (the inner join drops the row).
 */
export interface SessionCheck {
  state: SessionState;
  sessionVersion: number;
}

export async function readSession(input: {
  sessionId: string;
  userId: string;
  now?: Date;
}): Promise<SessionCheck | null> {
  const [row] = await prisma.$queryRaw<
    Array<{
      createdAt: Date;
      lastSeenAt: Date;
      expiresAt: Date;
      revokedAt: Date | null;
      sessionVersion: number;
    }>
  >`SELECT s."createdAt", s."lastSeenAt", s."expiresAt", s."revokedAt", u."sessionVersion"
      FROM "Session" s
      JOIN "User" u ON u."id" = s."userId"
     WHERE s."id" = ${input.sessionId} AND s."userId" = ${input.userId}`;

  if (!row) return null;
  return {
    state: sessionState({
      now: input.now ?? new Date(),
      createdAt: row.createdAt,
      lastSeenAt: row.lastSeenAt,
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt,
    }),
    sessionVersion: row.sessionVersion,
  };
}

/**
 * Moves `lastSeenAt` forward, at most once a minute (see `shouldTouchSession`).
 *
 * One conditional update, not a read followed by a write (gate 44): the "was this
 * row seen recently enough to skip" question is the `lastSeenAt <= cutoff`
 * predicate, so the database answers it while it writes. A row that is unknown,
 * belongs to another account, is revoked or was already touched inside the window
 * matches nothing and returns false.
 */
export async function touchSession(input: {
  sessionId: string;
  userId: string;
  now?: Date;
}): Promise<boolean> {
  const now = input.now ?? new Date();
  const cutoff = new Date(now.getTime() - SESSION_TOUCH_INTERVAL_SECONDS * 1000);
  const updated = await prisma.session.updateMany({
    where: {
      id: input.sessionId,
      userId: input.userId,
      revokedAt: null,
      lastSeenAt: { lte: cutoff },
    },
    data: { lastSeenAt: now },
  });
  return updated.count === 1;
}

/**
 * Kills exactly one device. Idempotent: revoking twice answers with the same
 * timestamp, while another account's session id is indistinguishable from one
 * that does not exist (`null`).
 */
export async function revokeSession(input: {
  sessionId: string;
  userId: string;
  reason?: string;
  now?: Date;
}): Promise<{ id: string; revokedAt: Date } | null> {
  const now = input.now ?? new Date();
  const updated = await prisma.session.updateMany({
    where: { id: input.sessionId, userId: input.userId, revokedAt: null },
    data: { revokedAt: now, revokedReason: input.reason?.slice(0, 120) ?? "user" },
  });
  if (updated.count === 1) return { id: input.sessionId, revokedAt: now };

  const existing = await prisma.session.findFirst({
    where: { id: input.sessionId, userId: input.userId, revokedAt: { not: null } },
    select: { id: true, revokedAt: true },
  });
  return existing?.revokedAt ? { id: existing.id, revokedAt: existing.revokedAt } : null;
}

/** The device list: every session of this account, newest first. */
export async function listSessions(input: {
  userId: string;
  currentSessionId?: string | null;
  now?: Date;
}): Promise<SessionSummary[]> {
  const now = input.now ?? new Date();
  const rows = await prisma.session.findMany({
    where: { userId: input.userId },
    orderBy: { createdAt: "desc" },
    take: 100,
    select: {
      id: true,
      createdAt: true,
      lastSeenAt: true,
      expiresAt: true,
      ip: true,
      userAgent: true,
      revokedAt: true,
    },
  });

  return rows.map((row) => ({
    id: row.id,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    expiresAt: row.expiresAt,
    ip: row.ip,
    userAgent: row.userAgent,
    state: sessionState({ now, ...row }),
    current: row.id === input.currentSessionId,
  }));
}

/** Drops rows whose absolute deadline passed long ago, so the table stays bounded. */
export async function pruneSessions(before: Date): Promise<number> {
  return withSystemWrites("session retention sweep", async () => {
    const { count } = await prisma.session.deleteMany({ where: { expiresAt: { lt: before } } });
    return count;
  });
}

/**
 * The retention pass the worker runs on its cron tick (gate 43). `pruneSessions`
 * existed and was tested, but nothing called it, so dead rows accumulated for
 * ever. This keeps the cutoff policy in one place: a session is collected once its
 * absolute deadline is older than `SESSION_RETENTION_DAYS`.
 *
 * `now` is injectable so the sweep is deterministic in tests, and the boundary is
 * exclusive — a row exactly at the cutoff is kept.
 */
export async function sweepExpiredSessions(
  options: { now?: Date; retentionDays?: number } = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const retentionDays = options.retentionDays ?? SESSION_RETENTION_DAYS;
  return pruneSessions(new Date(now.getTime() - retentionDays * 24 * 60 * 60_000));
}

export type PasswordChangeResult =
  | { status: "UPDATED"; sessionVersion: number }
  | { status: "WRONG_PASSWORD" }
  | { status: "THROTTLED"; scope: StepUpThrottleScope; retryAfterSeconds: number }
  | { status: "LOCKED" }
  | { status: "UNKNOWN_USER" };

export type SignInResult =
  | {
      status: "OK";
      user: { id: string; email: string; sessionVersion: number };
    }
  | { status: "WRONG_PASSWORD" }
  | { status: "THROTTLED"; scope: LoginThrottleScope; retryAfterSeconds: number }
  | { status: "LOCKED" };

/**
 * A hash of a password nobody knows, compared against when the address has no
 * account so an unknown address costs the same argon2 work as a real one (M7).
 *
 * Built on the first such sign-in rather than at import: hashing eagerly meant
 * every process that merely imports this package — the worker, the seed script,
 * the test runners — paid for an argon2 hash it never used. The promise is kept
 * so a burst of unknown-address attempts hashes once, and a module-level
 * assignment cannot be observed half-built.
 */
let dummyPasswordHash: Promise<string> | null = null;

function getDummyPasswordHash(): Promise<string> {
  dummyPasswordHash ??= hashPassword("dummy-password-that-is-never-valid");
  return dummyPasswordHash;
}

/**
 * The one sign-in password check (gate 37). Counting, verifying and recording
 * happen inside a single transaction that takes an advisory lock per address and
 * then one per account, so parallel attempts on either dimension are serialized:
 * the sixth waiter sees the five recorded failures and is refused instead of
 * adding a sixth.
 *
 * The locks are advisory rather than the `FOR UPDATE` row lock that
 * `checkPassword` uses for step-up, because an address with no account has no row
 * to lock and those attempts have to be counted too. They are taken in one fixed
 * order — address, then account — so two sign-ins can never wait on each other in
 * opposite order. The retention delete stays outside the transaction so a global
 * cleanup cannot extend the serialized section.
 *
 * Since gate 41 the same transaction also counts the attempt per (account,
 * address) pair and per address, and refuses an address that has already spent its
 * allowance before the account counter is consulted. An attempt refused that way
 * is never verified and never recorded, so it cannot consume the account's five
 * failures — which is what stops one address from locking a real user out.
 */
export async function signInWithPassword(input: {
  email: string;
  password: string;
  /**
   * The address the request came from, or null when the deployment sent none
   * (gate 47). Null is stored as a fact and never counted as a shared bucket.
   */
  ip: string | null;
}): Promise<SignInResult> {
  const email = input.email.trim().toLowerCase();
  const ip = input.ip ? input.ip.slice(0, 64) : null;
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, passwordHash: true, sessionVersion: true },
  });
  const hash = user?.passwordHash ?? (await getDummyPasswordHash());
  const since = new Date(Date.now() - LOGIN_FAILURE_WINDOW_MINUTES * 60_000);

  const result = await prisma.$transaction(async (tx): Promise<SignInResult> => {
    // `pg_advisory_xact_lock` returns void, so these are executes (row count)
    // rather than queries: `$queryRaw` cannot deserialize a void column.
    // Gate 47: only an address that exists may be locked or counted. Counting
    // `ip: null` would rebuild the shared bucket this gate removes — every caller
    // without a proxy header colliding in one allowance — so the address dimension
    // is simply absent here and the account cap below is what bounds the guesses.
    if (ip !== null) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`login-ip:${ip}`}))`;
    }
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`login:${email}`}))`;

    const pairFailures =
      ip === null
        ? 0
        : await tx.loginAttempt.count({
            where: { email, ip, ok: false, at: { gte: since } },
          });
    const ipFailures =
      ip === null
        ? 0
        : await tx.loginAttempt.count({
            where: { ip, ok: false, at: { gte: since } },
          });
    const scope = loginThrottleScope({ pairFailures, ipFailures });
    // Refuse before verifying, so a throttled address is not an oracle either.
    if (scope) {
      return {
        status: "THROTTLED",
        scope,
        retryAfterSeconds: LOGIN_FAILURE_WINDOW_MINUTES * 60,
      };
    }

    const failures = await tx.loginAttempt.count({
      where: { email, ok: false, at: { gte: since } },
    });
    if (isLoginLocked(failures)) return { status: "LOCKED" };

    const ok = await verifyPassword(hash, input.password);
    await tx.loginAttempt.create({ data: { email, ip, ok } });

    if (!ok || !user) return { status: "WRONG_PASSWORD" };
    return {
      status: "OK",
      user: { id: user.id, email: user.email, sessionVersion: user.sessionVersion },
    };
  }, TX_OPTIONS);

  if (result.status !== "LOCKED" && result.status !== "THROTTLED") {
    const cutoff = new Date(
      Date.now() - LOGIN_ATTEMPT_RETENTION_DAYS * 24 * 60 * 60_000,
    );
    await prisma.loginAttempt.deleteMany({ where: { at: { lt: cutoff } } });
  }

  return result;
}

/**
 * The one throttled step-up check, shared by every path that must prove the
 * password of an already-signed-in session: the settings/autopilot step-up
 * (gate 39) and the password change (gate 48).
 *
 * A stolen session used to be able to spend the whole account failure budget on
 * either path: five wrong passwords locked the real owner out for fifteen
 * minutes. The attempt is now counted on two narrower dimensions first:
 *
 * - **session**: a hash of the session cookie. Three failures refuse this session
 *   before the password is even checked, so the owner's other sessions are
 *   untouched.
 * - **address**: the address the request came from. A larger allowance, because a
 *   shared NAT can carry several people. When the deployment sent no address
 *   (gate 47) this dimension does not apply at all.
 *
 * The account lock is unchanged and stays last: it is only reached by failures
 * arriving from sessions and addresses no single throttle explains, so one stolen
 * session contributes at most three of them. A throttled attempt is refused before
 * verifying and records nothing, which is what keeps it from advancing that count.
 *
 * Count, verify and insert happen in one transaction that takes the two advisory
 * locks and then the user row, always in that order (gate 36). Without the user
 * row lock a burst of parallel attempts all read the same pre-limit count and every
 * one records a failure; it also serializes this check against a password change.
 */
async function checkStepUp(input: {
  user: { id: string; email: string; passwordHash: string };
  password: string;
  sessionKey: string;
  ip: string | null;
}): Promise<Exclude<ReauthResult, { status: "UNKNOWN_USER" }>> {
  const email = input.user.email.trim().toLowerCase();
  const since = new Date(Date.now() - LOGIN_FAILURE_WINDOW_MINUTES * 60_000);
  // Bounded so a hostile header cannot grow the index without limit.
  const sessionKey = input.sessionKey.slice(0, 128);
  const ip = input.ip ? input.ip.slice(0, 64) : null;

  type CheckedResult = Exclude<ReauthResult, { status: "UNKNOWN_USER" }>;

  const result = await prisma.$transaction(async (tx): Promise<CheckedResult> => {
    // `pg_advisory_xact_lock` returns void, so these are executes, not queries.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`stepup:${sessionKey}`}))`;
    // Gate 47: no address, no address lock and no address count. Counting
    // `ip: null` would turn every header-less caller into one throttled crowd.
    if (ip !== null) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`stepup-ip:${ip}`}))`;
    }
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${input.user.id} FOR UPDATE`;

    const sessionFailures = await tx.stepUpAttempt.count({
      where: { sessionKey, ok: false, at: { gte: since } },
    });
    const ipFailures =
      ip === null
        ? 0
        : await tx.stepUpAttempt.count({
            where: { ip, ok: false, at: { gte: since } },
          });
    const accountFailures = await tx.loginAttempt.count({
      where: { email, ok: false, at: { gte: since } },
    });

    const scope = stepUpThrottleScope({ sessionFailures, ipFailures });
    if (scope) {
      return {
        status: "THROTTLED" as const,
        scope,
        retryAfterSeconds: LOGIN_FAILURE_WINDOW_MINUTES * 60,
      };
    }
    if (isLoginLocked(accountFailures)) return { status: "LOCKED" as const };

    const ok = await verifyPassword(input.user.passwordHash, input.password);
    await tx.stepUpAttempt.create({
      data: { userId: input.user.id, sessionKey, ip, ok },
    });
    // Only a password that was actually checked counts toward the account lock.
    if (!ok) await tx.loginAttempt.create({ data: { email, ok: false } });

    return ok ? { status: "OK" as const } : { status: "WRONG_PASSWORD" as const };
  }, TX_OPTIONS);

  // Retention cleanup is unrelated to the caps and stays outside the lock.
  if (result.status === "OK" || result.status === "WRONG_PASSWORD") {
    const cutoff = new Date(
      Date.now() - LOGIN_ATTEMPT_RETENTION_DAYS * 24 * 60 * 60_000,
    );
    // Both tables are swept globally, which the tenant guard cannot express.
    await withSystemWrites("auth attempt retention sweep", async () => {
      await prisma.loginAttempt.deleteMany({ where: { at: { lt: cutoff } } });
      await prisma.stepUpAttempt.deleteMany({ where: { at: { lt: cutoff } } });
    });
  }

  return result;
}

export type ReauthResult =
  | { status: "OK" }
  | { status: "WRONG_PASSWORD" }
  | { status: "THROTTLED"; scope: StepUpThrottleScope; retryAfterSeconds: number }
  | { status: "LOCKED" }
  | { status: "UNKNOWN_USER" };

/**
 * Step-up re-authentication for a sensitive action in an already-signed-in
 * session (enabling submissions, switching to AUTOPILOT, unlocking a portal).
 *
 * A stolen session used to be able to spend the whole account failure budget:
 * five wrong passwords here locked the real owner out for fifteen minutes. The
 * attempt is now counted on two narrower dimensions first (gate 39):
 *
 * - **session**: a hash of the session cookie. Three failures refuse this session
 *   before the password is even checked, so the owner's other session is untouched.
 * - **address**: the address the request came from. A larger allowance, because a
 *   shared NAT can carry several people.
 *
 * The account lock is unchanged and stays last: it is only reached when failures
 * arrive from sessions and addresses no single throttle explains. Because a
 * throttled attempt is refused before verifying and records nothing, it cannot
 * advance the account count — one stolen session contributes at most three.
 *
 * All three counters are read and written inside one transaction that takes the
 * two advisory locks and then the user row, always in that order, so parallel
 * attempts cannot exceed a limit and cannot deadlock each other.
 */
export async function reauthenticate(input: {
  userId: string;
  password: string;
  /** Stable per-session id: a hash of the session cookie, never the cookie. */
  sessionKey: string;
  /**
   * Address the request came from, or null when the deployment sent none
   * (gate 47). Null is recorded as a fact, not treated as one shared bucket.
   */
  ip: string | null;
}): Promise<ReauthResult> {
  const user = await prisma.user.findUnique({
    where: { id: input.userId },
    select: { id: true, email: true, passwordHash: true },
  });
  if (!user) return { status: "UNKNOWN_USER" };

  const result = await checkStepUp({
    user,
    password: input.password,
    sessionKey: input.sessionKey,
    ip: input.ip,
  });

  if (result.status === "WRONG_PASSWORD") {
    await writeAudit({
      actor: "USER",
      action: "auth.reauthenticate.failed",
      entityType: "User",
      entityId: user.id,
      actorUserId: user.id,
      payload: { reason: "step-up reauthentication failed" },
    });
  }

  if (result.status === "THROTTLED") {
    // The caller gets an answer that says which limit was hit, but never whether
    // the password was right (nothing was verified).
    await writeAudit({
      actor: "USER",
      action: "auth.reauthenticate.throttled",
      entityType: "User",
      entityId: user.id,
      actorUserId: user.id,
      payload: { scope: result.scope },
    });
  }

  return result;
}

/**
 * Rotates a password after re-authenticating with the current one. The new value
 * is hashed with argon2 (never copied or encrypted), and `sessionVersion` is
 * bumped in the same transaction so every JWT issued earlier stops being
 * accepted on its next `auth()` read.
 *
 * The UPDATE is conditional on the hash that was verified, so a concurrent reset
 * cannot let an old password win a race. Neither the password nor its hash ever
 * reaches the audit row (I7).
 *
 * Re-authentication goes through the same throttled step-up check as the other
 * sensitive paths (gate 48): the attempt is counted on this session and this
 * address before the password is verified, and only a checked failure counts
 * toward the account lock. A stolen session can therefore spend its own three
 * attempts, not the owner's five, and the account lock stays the last resort for
 * failures no single session or address explains.
 */
export async function changePassword(input: {
  userId: string;
  currentPassword: string;
  newPassword: string;
  /** Stable per-session id: a hash of the session cookie, never the cookie. */
  sessionKey: string;
  /** address the request came from, or null when the deployment sent none (gate 47) */
  ip: string | null;
}): Promise<PasswordChangeResult> {
  const user = await prisma.user.findUnique({
    where: { id: input.userId },
    select: { id: true, email: true, passwordHash: true },
  });
  if (!user) return { status: "UNKNOWN_USER" };

  const check = await checkStepUp({
    user,
    password: input.currentPassword,
    sessionKey: input.sessionKey,
    ip: input.ip,
  });

  if (check.status === "THROTTLED") {
    await writeAudit({
      actor: "USER",
      action: "password.change.throttled",
      entityType: "User",
      entityId: user.id,
      actorUserId: user.id,
      payload: { scope: check.scope },
    });
    return check;
  }
  if (check.status === "LOCKED") return { status: "LOCKED" };
  if (check.status === "WRONG_PASSWORD") {
    await writeAudit({
      actor: "USER",
      action: "password.change.failed",
      entityType: "User",
      entityId: user.id,
      actorUserId: user.id,
      payload: { reason: "reauthentication failed" },
    });
    return { status: "WRONG_PASSWORD" };
  }

  const passwordHash = await hashPassword(input.newPassword);
  return prisma.$transaction(async (tx) => {
    const updated = await tx.user.updateMany({
      where: { id: user.id, passwordHash: user.passwordHash },
      data: { passwordHash, sessionVersion: { increment: 1 } },
    });
    if (updated.count !== 1) return { status: "WRONG_PASSWORD" as const };

    const current = await tx.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { sessionVersion: true },
    });
    // Gate 51: the version bump already makes every existing token fail on its
    // next read, but the rows still read ACTIVE, so the device list showed devices
    // that were dead. Revoking them here keeps the list and the tokens telling the
    // same story, and inside this transaction a failed change revokes nothing.
    await tx.session.updateMany({
      where: { userId: user.id, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: "password-change" },
    });
    await tx.auditLog.create({
      data: {
        actor: "USER",
        action: "password.change",
        entityType: "User",
        entityId: user.id,
        actorUserId: user.id,
        payload: { sessionsRevoked: true, sessionVersion: current.sessionVersion },
      },
    });
    return { status: "UPDATED" as const, sessionVersion: current.sessionVersion };
  }, TX_OPTIONS);
}

/** How long an issued reset link stays usable. */
export const PASSWORD_RESET_TTL_MS = 60 * 60_000;

function hashResetToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Issues one reset link for an address. The raw token is returned exactly once
 * and is not recoverable afterwards: only its SHA-256 hash is stored. Issuing a
 * new link invalidates any unused link for the same account.
 *
 * `null` for an unknown address, so the caller (an operator CLI) learns nothing
 * an existing account would not also reveal.
 */
export async function createPasswordResetToken(input: {
  email: string;
}): Promise<{ token: string; expiresAt: Date; userId: string } | null> {
  const email = input.email.trim().toLowerCase();
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (!user) return null;

  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);

  await prisma.$transaction(async (tx) => {
    await tx.passwordResetToken.deleteMany({ where: { userId: user.id, usedAt: null } });
    await tx.passwordResetToken.create({
      data: { userId: user.id, tokenHash: hashResetToken(token), expiresAt },
    });
    await tx.auditLog.create({
      data: {
        actor: "SYSTEM",
        action: "password.reset.requested",
        entityType: "User",
        entityId: user.id,
        actorUserId: user.id,
        payload: { expiresAt: expiresAt.toISOString() },
      },
    });
  }, TX_OPTIONS);

  return { token, expiresAt, userId: user.id };
}

/**
 * Consumes a reset link and rotates the password. The token is claimed with a
 * conditional UPDATE before the password is written, so two submissions of the
 * same link cannot both succeed, and an expired or used link changes nothing.
 * A successful reset revokes every existing session as well (I7).
 */
export async function consumePasswordResetToken(input: {
  token: string;
  newPassword: string;
}): Promise<{ status: "UPDATED"; sessionVersion: number } | { status: "INVALID_TOKEN" }> {
  const tokenHash = hashResetToken(input.token);
  const candidate = await prisma.passwordResetToken.findUnique({
    where: { tokenHash },
    select: { id: true, userId: true, usedAt: true, expiresAt: true },
  });
  if (!candidate || candidate.usedAt || candidate.expiresAt.getTime() <= Date.now()) {
    return { status: "INVALID_TOKEN" };
  }

  const passwordHash = await hashPassword(input.newPassword);
  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const claimed = await tx.passwordResetToken.updateMany({
      where: {
        id: candidate.id,
        userId: candidate.userId,
        usedAt: null,
        expiresAt: { gt: now },
      },
      data: { usedAt: now },
    });
    if (claimed.count !== 1) return { status: "INVALID_TOKEN" as const };

    const updated = await tx.user.update({
      where: { id: candidate.userId },
      data: { passwordHash, sessionVersion: { increment: 1 } },
      select: { sessionVersion: true },
    });
    // Gate 51: the reset bumps the version, so every session is dead already;
    // marking the rows in the same transaction is what makes the device list say
    // so instead of listing live-looking devices nobody can use.
    await tx.session.updateMany({
      where: { userId: candidate.userId, revokedAt: null },
      data: { revokedAt: now, revokedReason: "password-reset" },
    });
    await tx.auditLog.create({
      data: {
        actor: "SYSTEM",
        action: "password.reset",
        entityType: "User",
        entityId: candidate.userId,
        actorUserId: candidate.userId,
        payload: { sessionsRevoked: true, sessionVersion: updated.sessionVersion },
      },
    });
    return { status: "UPDATED" as const, sessionVersion: updated.sessionVersion };
  }, TX_OPTIONS);
}

/** Failed attempts for one address inside the throttling window. */
export async function recentFailedLogins(email: string, minutes: number): Promise<number> {
  const since = new Date(Date.now() - minutes * 60_000);
  return prisma.loginAttempt.count({
    where: { email: email.trim().toLowerCase(), ok: false, at: { gte: since } },
  });
}

export async function listAnswers(userId: string) {
  const rows = await prisma.answerBankEntry.findMany({
    where: { userId },
    orderBy: { key: "asc" },
    select: { id: true, key: true, questionPattern: true, answer: true, sensitive: true },
  });

  return rows.map((row) => {
    if (!row.sensitive) return row;
    try {
      return { ...row, answer: decrypt(row.answer) };
    } catch (error) {
      if (!(error instanceof DecryptionError)) throw error;
      // A tampered or re-keyed value must not break the whole page, and the
      // warning carries the row id only, never the value (I7).
      console.warn(`answer.decrypt_failed id=${row.id}`);
      return { ...row, answer: "" };
    }
  });
}

/**
 * The audited Auto-Pilot stop notifications for one account (the Answer Bank
 * coverage loop's input). Scoped to the user twice over: `autopilot.notify` rows
 * record the account as their entity, and the account is the entity id.
 */
export async function listNotifyStops(input: {
  userId: string;
  since: Date;
  take?: number;
}): Promise<Array<{ code: string; delivered: boolean; at: Date }>> {
  const rows = await prisma.auditLog.findMany({
    where: {
      action: "autopilot.notify",
      actorUserId: input.userId,
      at: { gte: input.since },
    },
    orderBy: { at: "desc" },
    take: input.take ?? 200,
    select: { payload: true, at: true },
  });

  return rows.map((row) => {
    const payload = (row.payload ?? {}) as { code?: unknown; delivered?: unknown };
    return {
      code: typeof payload.code === "string" && payload.code.length > 0 ? payload.code : "UNKNOWN",
      delivered: payload.delivered === true,
      at: row.at,
    };
  });
}

/**
 * The questions the runs could not answer, taken from the application events
 * those runs recorded. Joined through the application so another account's rows
 * can never appear.
 */
export async function listMissingAnswerKeys(input: {
  userId: string;
  since: Date;
  take?: number;
}): Promise<Array<{ key: string | null; at: Date }>> {
  const rows = await prisma.applicationEvent.findMany({
    where: {
      type: "NEEDS_HUMAN",
      at: { gte: input.since },
      application: { userId: input.userId },
    },
    orderBy: { at: "desc" },
    take: input.take ?? 500,
    select: { payload: true, at: true },
  });

  return rows.map((row) => {
    const payload = (row.payload ?? {}) as { key?: unknown };
    return {
      key: typeof payload.key === "string" && payload.key.length > 0 ? payload.key : null,
      at: row.at,
    };
  });
}

export async function deleteAnswer(input: { userId: string; id: string }): Promise<boolean> {
  const existing = await prisma.answerBankEntry.findFirst({
    where: { id: input.id, userId: input.userId },
    select: { id: true },
  });
  if (!existing) return false;
  await prisma.$transaction(async (tx) => {
    await tx.answerBankEntry.delete({
      where: { id: existing.id, userId: input.userId },
    });
    await tx.auditLog.create({
      data: {
        actor: "USER",
        action: "answer.delete",
        entityType: "AnswerBankEntry",
        entityId: existing.id,
        actorUserId: input.userId,
        payload: {},
      },
    });
  }, TX_OPTIONS);
  return true;
}

export interface SubmissionCounts {
  total: number;
  byPortal: Record<string, number>;
  lastByPortal: Record<string, Date | undefined>;
}

/**
 * Caps are counted from stored submissions, not from memory, so a restart or a
 * second process cannot reset the budget (gate 7.3).
 */
export async function submissionCounts(input: {
  userId: string;
  since: Date;
}): Promise<SubmissionCounts> {
  const rows = await prisma.application.findMany({
    where: {
      userId: input.userId,
      status: "SUBMITTED",
      submittedAt: { gte: input.since },
    },
    select: { portal: true, submittedAt: true },
  });

  const byPortal: Record<string, number> = {};
  const lastByPortal: Record<string, Date | undefined> = {};
  let total = 0;

  for (const row of rows) {
    total += 1;
    byPortal[row.portal] = (byPortal[row.portal] ?? 0) + 1;
    const at = row.submittedAt ?? undefined;
    if (at) {
      const previous = lastByPortal[row.portal];
      if (!previous || at > previous) lastByPortal[row.portal] = at;
    }
  }

  return { total, byPortal, lastByPortal };
}

/**
 * Lifetime Co-Pilot approvals per portal: the trust ladder's only input (4.2).
 *
 * `submissionCounts` is scoped to today and to every mode, so it cannot answer
 * this; a portal earned last month must stay earned, and an Auto-Pilot submission
 * must never count as the user's own approval.
 */
export async function approvedCoPilotByPortal(
  userId: string,
): Promise<Record<string, number>> {
  const rows = await prisma.application.groupBy({
    by: ["portal"],
    where: { userId, mode: "COPILOT", status: "SUBMITTED" },
    _count: { _all: true },
  });

  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.portal] = row._count._all;
  return counts;
}

/**
 * One application, only if it belongs to the caller. Every route and service that
 * takes an application id from outside goes through this, so another account's id
 * is indistinguishable from one that does not exist.
 */
export async function findApplicationForUser(input: {
  id: string;
  userId: string;
}): Promise<{ id: string; status: string } | null> {
  return prisma.application.findFirst({
    where: { id: input.id, userId: input.userId },
    select: { id: true, status: true },
  });
}

/** Bytes of a stored document, scoped to its owner, for attaching to a form. */
export async function readDocumentBytes(input: {
  id: string;
  userId: string;
}): Promise<{ bytes: Buffer; format: string } | null> {
  const document = await prisma.document.findFirst({
    where: { id: input.id, userId: input.userId },
    select: { content: true, format: true },
  });
  if (!document) return null;
  return { bytes: Buffer.from(document.content, "base64"), format: document.format };
}

/**
 * Unlocks (mode AUTOPILOT) or locks one portal in Settings.perPortalMode. The
 * JSON merge is transactional with the `portal.unlock`/`portal.lock` audit row,
 * so a policy can never change without the record of who changed it (gate 7.5).
 */
export async function setPortalPolicy(input: {
  userId: string;
  portal: string;
  mode: "AUTOPILOT" | "COPILOT";
}): Promise<Record<string, unknown>> {
  return prisma.$transaction(async (tx) => {
    const settings = await tx.settings.upsert({
      where: { userId: input.userId },
      update: {},
      create: { userId: input.userId },
    });
    const current = (settings.perPortalMode ?? {}) as Record<string, unknown>;
    const next: Record<string, unknown> = { ...current };
    if (input.mode === "AUTOPILOT") {
      next[input.portal] = { mode: "AUTOPILOT", unlockedAt: new Date().toISOString() };
    } else {
      delete next[input.portal];
    }

    await tx.settings.update({
      where: { userId: input.userId },
      data: { perPortalMode: next as Prisma.InputJsonValue },
    });
    await tx.auditLog.create({
      data: {
        actor: "USER",
        action: input.mode === "AUTOPILOT" ? "portal.unlock" : "portal.lock",
        entityType: "Settings",
        entityId: input.userId,
        actorUserId: input.userId,
        payload: { portal: input.portal, mode: input.mode },
      },
    });
    return next;
  }, TX_OPTIONS);
}

/**
 * Settings rows for the Auto-Pilot scheduler. `perPortalMode` is returned raw so
 * the caller's pure predicate decides who is due (gate 8.2).
 *
 * `userId` narrows the read to one account in the query itself: a tick asked for
 * by a signed-in user must never even load another tenant's settings, so the
 * scope cannot be lost by filtering afterwards (gate 20g).
 */
export async function listSchedulingSettings(
  options: { userId?: string } = {},
): Promise<
  Array<{
    userId: string;
    mode: string;
    allowSubmit: boolean;
    killSwitch: boolean;
    perPortalMode: unknown;
  }>
> {
  return prisma.settings.findMany({
    where: options.userId ? { userId: options.userId } : {},
    select: {
      userId: true,
      mode: true,
      allowSubmit: true,
      killSwitch: true,
      perPortalMode: true,
    },
    orderBy: { userId: "asc" },
  });
}

/** 4.6: the row a queued run is tracked by, created before the job is sent. */
/** One audited run, as the Auto-Pilot page shows it. */
export interface AutopilotRunHistoryRow {
  at: Date;
  queued: number;
  submitted: number;
  paused: number;
  stopReason: string | null;
  portals: string[];
}

/**
 * The last N runs for one account, newest first, read from the `autopilot.run`
 * audit rows the run itself writes. The audit trail is the record, so the history
 * can never disagree with what was submitted (I8).
 */
export async function listAutopilotRunHistory(input: {
  userId: string;
  take?: number;
}): Promise<AutopilotRunHistoryRow[]> {
  const rows = await prisma.auditLog.findMany({
    where: { action: "autopilot.run", actorUserId: input.userId },
    orderBy: { at: "desc" },
    take: input.take ?? 20,
    select: { at: true, payload: true },
  });

  return rows.map((row) => {
    const payload = (row.payload ?? {}) as {
      queued?: unknown;
      submitted?: unknown;
      paused?: unknown;
      stopReason?: unknown;
      portals?: unknown;
    };
    const count = (value: unknown): number =>
      typeof value === "number" && Number.isFinite(value) ? value : 0;
    return {
      at: row.at,
      queued: count(payload.queued),
      submitted: count(payload.submitted),
      paused: count(payload.paused),
      stopReason: typeof payload.stopReason === "string" ? payload.stopReason : null,
      portals: Array.isArray(payload.portals)
        ? payload.portals.filter((portal): portal is string => typeof portal === "string")
        : [],
    };
  });
}

export async function createAutopilotRun(input: {
  userId: string;
  limit?: number;
  jobIds?: string[];
}): Promise<{ id: string; status: string }> {
  return prisma.autopilotRun.create({
    data: {
      userId: input.userId,
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.jobIds !== undefined ? { jobIds: input.jobIds } : {}),
    },
    select: { id: true, status: true },
  });
}

/**
 * Marks a run RUNNING. Conditional on the current status, so a duplicate delivery
 * of the same job cannot run the batch twice.
 */
export async function startAutopilotRun(id: string): Promise<boolean> {
  // A run transition is made by the worker that owns the queued job, addressed by
  // run id: the explicit system scope, never a request handler (gate 38).
  return withSystemWrites("auto-pilot run transition", async () => {
    const { count } = await prisma.autopilotRun.updateMany({
      where: { id, status: "QUEUED" },
      data: { status: "RUNNING", startedAt: new Date() },
    });
    return count === 1;
  });
}

export async function finishAutopilotRun(input: {
  id: string;
  result: Record<string, unknown>;
}): Promise<void> {
  await withSystemWrites("auto-pilot run transition", () =>
    prisma.autopilotRun.update({
      where: { id: input.id },
      data: {
        status: "DONE",
        finishedAt: new Date(),
        result: input.result as Prisma.InputJsonValue,
      },
    }),
  );
}

export async function failAutopilotRun(input: { id: string; error: string }): Promise<void> {
  await withSystemWrites("auto-pilot run transition", () =>
    prisma.autopilotRun.update({
      where: { id: input.id },
      data: { status: "FAILED", finishedAt: new Date(), error: input.error.slice(0, 1000) },
    }),
  );
}

/** Owner-scoped read: a run id from another account is simply not found. */
export async function getAutopilotRun(input: {
  id: string;
  userId: string;
}): Promise<{
  id: string;
  status: string;
  requestedAt: Date;
  finishedAt: Date | null;
  result: unknown;
  error: string | null;
} | null> {
  return prisma.autopilotRun.findFirst({
    where: { id: input.id, userId: input.userId },
    select: {
      id: true,
      status: true,
      requestedAt: true,
      finishedAt: true,
      result: true,
      error: true,
    },
  });
}

/** A run that a worker never picked up must not stay QUEUED for ever. */
export async function failStaleAutopilotRuns(before: Date): Promise<number> {
  // Cross-tenant sweep by design: any account's run can be stranded.
  return withSystemWrites("stale auto-pilot run sweep", async () => {
    const { count } = await prisma.autopilotRun.updateMany({
      where: { status: { in: ["QUEUED", "RUNNING"] }, requestedAt: { lt: before } },
      data: { status: "FAILED", finishedAt: new Date(), error: "No worker picked the run up." },
    });
    return count;
  });
}
