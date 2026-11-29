-- The "Waves" switch under the master push_enabled (SCRUM-1527). Default on, as its siblings are. NOT NULL with a
-- constant default: a catalogue change on Postgres 11+, no table rewrite, under a brief lock.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "profiles" ADD COLUMN IF NOT EXISTS "push_waves" BOOLEAN NOT NULL DEFAULT true;
COMMIT;
