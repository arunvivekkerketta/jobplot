-- One password attempt now remembers where it came from, so a single address can
-- be throttled before it can spend an account's failure budget (gate 41).
ALTER TABLE "LoginAttempt" ADD COLUMN "ip" TEXT;

CREATE INDEX "LoginAttempt_ip_at_idx" ON "LoginAttempt"("ip", "at");

CREATE INDEX "LoginAttempt_email_ip_at_idx" ON "LoginAttempt"("email", "ip", "at");
