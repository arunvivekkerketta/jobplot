-- Gate 34: the audit trail is append-only and tamper-evident.
--
-- `seq` gives a stable insertion order, `prevHash`/`hash` form a SHA-256 chain
-- over every column, and triggers enforce the invariants in the database rather
-- than in application code:
--   * every insert is chained under an advisory lock (serialized writers);
--   * UPDATE and DELETE raise, so a compromised route cannot rewrite a row;
--   * audit_chain_verify() recomputes the chain and reports the first broken seq.

ALTER TABLE "AuditLog" ADD COLUMN "seq" BIGSERIAL NOT NULL,
ADD COLUMN "prevHash" TEXT,
ADD COLUMN "hash" TEXT;

CREATE UNIQUE INDEX "AuditLog_seq_key" ON "AuditLog"("seq");

-- One canonical hash shared by the backfill, the write trigger and the verifier,
-- so the three can never drift apart. Timestamps use epoch milliseconds and the
-- payload uses jsonb's canonical text form.
CREATE OR REPLACE FUNCTION audit_log_hash(
  p_id TEXT,
  p_at TIMESTAMP,
  p_actor TEXT,
  p_actor_user_id TEXT,
  p_action TEXT,
  p_entity_type TEXT,
  p_entity_id TEXT,
  p_payload JSONB,
  p_prev TEXT
) RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT encode(
    sha256(convert_to(concat_ws('|',
      p_id,
      (floor(extract(epoch FROM p_at) * 1000))::bigint::text,
      p_actor,
      coalesce(p_actor_user_id, ''),
      p_action,
      p_entity_type,
      coalesce(p_entity_id, ''),
      p_payload::text,
      coalesce(p_prev, '')
    ), 'UTF8')),
    'hex'
  )
$$;

-- Backfill existing rows before the immutability trigger exists.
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

CREATE OR REPLACE FUNCTION audit_log_chain() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  prev TEXT;
BEGIN
  -- Serializes writers so two concurrent inserts cannot claim the same tip.
  PERFORM pg_advisory_xact_lock(4815162);
  SELECT "hash" INTO prev FROM "AuditLog" ORDER BY "seq" DESC LIMIT 1;
  NEW."prevHash" := coalesce(prev, '');
  NEW."hash" := audit_log_hash(
    NEW."id", NEW."at", NEW."actor", NEW."actorUserId", NEW."action",
    NEW."entityType", NEW."entityId", NEW."payload", NEW."prevHash"
  );
  RETURN NEW;
END
$$;

CREATE TRIGGER "AuditLog_chain"
BEFORE INSERT ON "AuditLog"
FOR EACH ROW EXECUTE FUNCTION audit_log_chain();

CREATE OR REPLACE FUNCTION audit_log_immutable() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'AuditLog is append-only: % is not allowed', TG_OP;
END
$$;

CREATE TRIGGER "AuditLog_immutable"
BEFORE UPDATE OR DELETE ON "AuditLog"
FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

-- Returns (rows checked, first broken seq). A NULL broken_seq means the chain is
-- intact. Deleting the newest rows is only detectable if the caller anchors the
-- tip elsewhere; every interior edit or deletion breaks the link.
CREATE OR REPLACE FUNCTION audit_chain_verify()
RETURNS TABLE(checked BIGINT, broken_seq BIGINT)
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  r RECORD;
  prev TEXT := '';
  expected TEXT;
  seen BIGINT := 0;
BEGIN
  FOR r IN SELECT * FROM "AuditLog" ORDER BY "seq" LOOP
    seen := seen + 1;
    expected := audit_log_hash(
      r."id", r."at", r."actor", r."actorUserId", r."action",
      r."entityType", r."entityId", r."payload", prev
    );
    IF r."prevHash" IS DISTINCT FROM prev OR r."hash" IS DISTINCT FROM expected THEN
      RETURN QUERY SELECT seen, r."seq";
      RETURN;
    END IF;
    prev := r."hash";
  END LOOP;
  RETURN QUERY SELECT seen, NULL::BIGINT;
END
$$;
