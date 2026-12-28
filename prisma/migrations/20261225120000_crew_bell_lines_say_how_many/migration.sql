-- A crew's lines in the bell say how many of the crew are in, or that somebody
-- in it wants to go together (SCRUM-1816). The lines already stored take the
-- same words as the ones stored from now on (`storedBodyFor`,
-- lib/push-notifications.ts). Only the words: the title, the data and when a
-- line was read stay.
--
-- How many: the row's own `count`, else what its words say, else one.
--
-- Only a crew's line in other words than these is touched, so a second run
-- changes nothing.
BEGIN;
SET LOCAL lock_timeout = '5s';

UPDATE notifications AS t
SET body = CASE
  WHEN s.is_plan THEN 'Someone in your crew wants to go together. Open the crew to see the night.'
  ELSE s.how_many || ' of your crew ' || CASE WHEN s.how_many = 1 THEN 'is' ELSE 'are' END || ' in.'
    || CASE WHEN t.body LIKE '% Hold to Blend’n when you get there.' THEN ' Hold to Blend’n when you get there.' ELSE '' END
END
FROM (
  SELECT
    id,
    data->>'kind' = 'crew_plan'
      OR body LIKE '% wants to go together. Open the crew to see the night.' AS is_plan,
    CASE
      WHEN data->>'count' ~ '^[1-9][0-9]{0,3}$' THEN (data->>'count')::int
      WHEN body ~ ' and [0-9]{1,4} others are in\.' THEN substring(body FROM ' and ([0-9]{1,4}) others are in\.')::int + 2
      WHEN body ~ ', [^ ]+ and [^ ]+ are in\.' THEN 3
      WHEN body LIKE '% are in.%' THEN 2
      ELSE 1
    END AS how_many
  FROM notifications
  WHERE kind = 'crew_here'
    AND body !~ '^(Someone in your crew wants to go together\. Open the crew to see the night\.|[0-9]+ of your crew (is|are) in\.( Hold to Blend’n when you get there\.)?)$'
) AS s
WHERE t.id = s.id;

COMMIT;
