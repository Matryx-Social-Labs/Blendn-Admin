-- A wave pushes the person waved at (SCRUM-1527, register D-060): the bell needs a kind for it.
-- Alone in its file: ADD VALUE commits on its own and nothing here uses the value. IF NOT EXISTS so a re-run is a no-op.
ALTER TYPE "notification_kind" ADD VALUE IF NOT EXISTS 'wave';
