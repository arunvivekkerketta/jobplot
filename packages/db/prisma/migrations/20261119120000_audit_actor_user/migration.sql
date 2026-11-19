-- Every per-account audit query until now read `entityId` and trusted that the
-- writer had put a user id there; `Settings`, `Application`, `Profile` and the
-- rest each had their own version of that convention. The account becomes a
-- column, backfilled here from the entity each existing row points at.

ALTER TABLE "AuditLog" ADD COLUMN "actorUserId" TEXT;

-- backfill:start
-- Settings rows already wrote the account id as their entity id.
UPDATE "AuditLog" a
SET "actorUserId" = a."entityId"
WHERE a."actorUserId" IS NULL
  AND a."entityType" = 'Settings'
  AND a."entityId" IN (SELECT "id" FROM "User");

-- Everything else points at a row that knows its owner.
UPDATE "AuditLog" a
SET "actorUserId" = ap."userId"
FROM "Application" ap
WHERE a."actorUserId" IS NULL
  AND a."entityType" = 'Application'
  AND a."entityId" = ap."id";

UPDATE "AuditLog" a
SET "actorUserId" = p."userId"
FROM "Profile" p
WHERE a."actorUserId" IS NULL
  AND a."entityType" = 'Profile'
  AND a."entityId" = p."id";

UPDATE "AuditLog" a
SET "actorUserId" = p."userId"
FROM "ResumeVersion" v
JOIN "Profile" p ON p."id" = v."profileId"
WHERE a."actorUserId" IS NULL
  AND a."entityType" = 'ResumeVersion'
  AND a."entityId" = v."id";

UPDATE "AuditLog" a
SET "actorUserId" = d."userId"
FROM "Document" d
WHERE a."actorUserId" IS NULL
  AND a."entityType" = 'Document'
  AND a."entityId" = d."id";

UPDATE "AuditLog" a
SET "actorUserId" = e."userId"
FROM "AnswerBankEntry" e
WHERE a."actorUserId" IS NULL
  AND a."entityType" = 'AnswerBankEntry'
  AND a."entityId" = e."id";

UPDATE "AuditLog" a
SET "actorUserId" = r."userId"
FROM "AutopilotRun" r
WHERE a."actorUserId" IS NULL
  AND a."entityType" = 'AutopilotRun'
  AND a."entityId" = r."id";

UPDATE "AuditLog" a
SET "actorUserId" = g."userId"
FROM "GapReport" g
WHERE a."actorUserId" IS NULL
  AND a."entityType" = 'GapReport'
  AND a."entityId" = g."id";
-- backfill:end

-- Rows that describe a global row (`Job`, `LLM`) or a batch of rows across
-- accounts (a stale-claim sweep) are left NULL: there is no single owner to
-- claim, and guessing one would be worse than saying so.

CREATE INDEX "AuditLog_actorUserId_action_at_idx"
  ON "AuditLog"("actorUserId", "action", "at");
