-- The answers asked for dating are cleared (SCRUM-1470, D-002).
--
-- Blend'n does not offer dating. The app no longer stores these answers, so
-- the ones already on file go too: gender, orientation, "interested in", the
-- switch to show orientation, and "dating" as an intent, on a profile, on one
-- event's preferences and on a crew. Values only: the columns and the enum
-- value stay, because installed builds still send them.
--
-- "Dating" in looking_for is free text. It goes by the word rule of migration
-- 20260929210000 and `isDating` (lib/age.ts, `isAgeGated` when that migration
-- was written), so an element such as "speed dating" goes as well. The other
-- elements keep their order and a NULL list stays NULL.
--
-- `profiles.interests` and the event category "Speed dating" are not touched:
-- a kind of night is not an answer about a person.
--
-- Each statement touches only rows with something to clear, so each may run
-- twice, or alone if the file stops half way: the second run changes nothing.
UPDATE profiles AS p
SET
  gender = NULL,
  orientations = '{}',
  interested_in = '{}',
  show_orientation = false,
  intent_default = array_remove(p.intent_default, 'dating'::connection_intent),
  looking_for = CASE
    WHEN p.looking_for IS NULL THEN NULL
    ELSE ARRAY(
      SELECT v FROM unnest(p.looking_for) WITH ORDINALITY AS t (v, n)
      WHERE lower(v) !~ '(^|[^a-z0-9_])dating([^a-z0-9_]|$)'
      ORDER BY n
    )
  END
WHERE p.gender IS NOT NULL
  OR cardinality(p.orientations) > 0
  OR cardinality(p.interested_in) > 0
  OR p.show_orientation
  OR 'dating'::connection_intent = ANY (p.intent_default)
  OR EXISTS (SELECT 1 FROM unnest(p.looking_for) AS v WHERE lower(v) ~ '(^|[^a-z0-9_])dating([^a-z0-9_]|$)');

UPDATE event_match_preferences
SET intent = array_remove(intent, 'dating'::connection_intent)
WHERE 'dating'::connection_intent = ANY (intent);

UPDATE crews
SET intent = array_remove(intent, 'dating'::connection_intent)
WHERE 'dating'::connection_intent = ANY (intent);
