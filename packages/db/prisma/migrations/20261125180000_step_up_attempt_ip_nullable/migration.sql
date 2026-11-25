-- Without a proxy header there is no address to record (gate 47). Storing NULL is
-- honest; the previous NOT NULL column forced a shared "unknown" value that every
-- anonymous caller then counted against.
ALTER TABLE "StepUpAttempt" ALTER COLUMN "ip" DROP NOT NULL;
