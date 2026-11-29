-- The brand name a reviewer approved a sponsored creative under (SCRUM-1540). A room names the brand only while
-- it is still called this (`lib/sponsored-scheduler.ts`). Nullable with no default: a catalogue change, no table
-- rewrite, under a brief lock. A creative approved before this column has none, and sends no name.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "sponsored_creatives" ADD COLUMN IF NOT EXISTS "approved_sponsor_name" TEXT;
COMMIT;
