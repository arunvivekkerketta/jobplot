-- One step-up re-authentication attempt, counted per session and per address
-- (gate 39). The session key is a SHA-256 of the session cookie, never the cookie.
CREATE TABLE "StepUpAttempt" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionKey" TEXT NOT NULL,
    "ip" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ok" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "StepUpAttempt_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "StepUpAttempt_sessionKey_at_idx" ON "StepUpAttempt"("sessionKey", "at");

CREATE INDEX "StepUpAttempt_ip_at_idx" ON "StepUpAttempt"("ip", "at");

CREATE INDEX "StepUpAttempt_userId_at_idx" ON "StepUpAttempt"("userId", "at");

ALTER TABLE "StepUpAttempt" ADD CONSTRAINT "StepUpAttempt_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
