-- A BIGSERIAL default is evaluated before the BEFORE INSERT trigger takes the
-- advisory lock, so two concurrent inserts could receive seq values in the
-- opposite order to the lock. Assign the real chain position inside the lock;
-- the default's earlier nextval is simply a gap.
CREATE OR REPLACE FUNCTION audit_log_chain() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  prev TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(4815162);
  NEW."seq" := nextval('"AuditLog_seq_seq"');
  SELECT "hash" INTO prev FROM "AuditLog" ORDER BY "seq" DESC LIMIT 1;
  NEW."prevHash" := coalesce(prev, '');
  NEW."hash" := audit_log_hash(
    NEW."id", NEW."at", NEW."actor", NEW."actorUserId", NEW."action",
    NEW."entityType", NEW."entityId", NEW."payload", NEW."prevHash"
  );
  RETURN NEW;
END
$$;
