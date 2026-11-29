-- SCRUM-1269, register D-015: a window written under the 30-day rule gets the 60 days it is owed.
--
-- #1059 made a new window FREE_WINDOW_DAYS (90) after its first free event's end; windows written
-- before it kept 30 days. This moves every window not already 90 days from its event's end by 60 days.
-- It adds, it does not re-derive: an event's end can move after its window is written, and that window
-- is still owed exactly 60 days. Replaces
-- 20261126100000_free_window_ninety_days (taken off dev by #1115, applied nowhere), which moved every
-- window, a 90-day one included.
--
-- Hours, not days: `timestamptz + interval '90 days'` counts calendar days in the session time zone,
-- and the app counts 90 x 24 h, so across a DST change a 90-day window would read as owed. And the app
-- wrote the window from the end read back as a JS Date (milliseconds), while the column keeps microseconds.
-- A window whose first free event row is gone has nothing to compare with; the join skips it
-- (staging 2026-11-29: none). A window with no event id is skipped the same way.
--
-- Staging 2026-11-29 (read-only): this moves exactly two QA organisations, Pro Collective (QA)
-- 546d93f8 2026-09-29 17:00Z -> 2026-11-28 17:00Z, and Nightshift Collective 60bbb0ca
-- 2026-10-23 15:30Z -> 2026-12-22 15:30Z. No pilot row has a window.
--
-- Runs once (_prisma_migrations). It is not idempotent by hand: a row whose event's end moved is still
-- off 90 days after it and would move again. A row already at 90 days is never touched.
BEGIN;
SET LOCAL lock_timeout = '5s';

UPDATE organisations o
   SET analytics_free_until = o.analytics_free_until + interval '1440 hours'
  FROM events e
 WHERE e.id = o.first_free_event_id
   AND o.analytics_free_until <> date_trunc('milliseconds', e.end_time) + interval '2160 hours';

COMMIT;
