-- One-time repair after the ordering fix: recompute every link in seq order so a
-- database that already contained audit rows written under the old trigger (and
-- any rows backfilled before it existed) starts from a consistent chain. New
-- inserts are chained by audit_log_chain() from here on.
ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_immutable";

DO $$
DECLARE
  r RECORD;
  prev TEXT := '';
  computed TEXT;
BEGIN
  FOR r IN SELECT * FROM "AuditLog" ORDER BY "seq" LOOP
    computed := audit_log_hash(
      r."id", r."at", r."actor", r."actorUserId", r."action",
      r."entityType", r."entityId", r."payload", prev
    );
    UPDATE "AuditLog"
       SET "prevHash" = prev,
           "hash" = computed
     WHERE "id" = r."id";
    prev := computed;
  END LOOP;
END
$$;

ALTER TABLE "AuditLog" ENABLE TRIGGER "AuditLog_immutable";
