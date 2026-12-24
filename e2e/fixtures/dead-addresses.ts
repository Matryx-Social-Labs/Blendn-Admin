/**
 * The addresses nobody called, deleted (SCRUM-663), and what the server answers
 * there now: 404 where the route file went, 405 where another method keeps it.
 */
export const DEAD_ADDRESSES: [method: string, path: string, status: number][] = [
  ["PATCH", "/api/mobile/events/[eventId]", 405],
  ["DELETE", "/api/mobile/events/[eventId]", 405],
  ["POST", "/api/mobile/events/[eventId]/announce", 404],
  ["GET", "/api/mobile/events/[eventId]/checkins", 404],
  ["POST", "/api/mobile/events/[eventId]/crews/[crewId]/like", 404],
  ["GET", "/api/mobile/events/[eventId]/interest", 405],
  ["GET", "/api/mobile/events/[eventId]/interested-users", 404],
  ["POST", "/api/mobile/events/[eventId]/matches/likes", 404],
  ["POST", "/api/mobile/events/interest-counts/batch", 404],
  ["POST", "/api/mobile/events/interests/batch", 404],
  // 400: `[eventId]` catches the word now, and refuses it as an id.
  ["GET", "/api/mobile/events/search", 400],
  ["POST", "/api/mobile/conversations", 405],
  ["DELETE", "/api/mobile/conversations/[conversationId]", 405],
  ["POST", "/api/mobile/crews/[crewId]/here", 404],
  ["GET", "/api/mobile/amenities", 404],
  ["GET", "/api/cron/archive-chats", 404],
  ["GET", "/api/cron/event-reminders", 404],
  ["GET", "/api/events/[id]/lobby-pin", 405],
  ["GET", "/api/events/[id]", 405],
  ["GET", "/api/events", 405],
  ["GET", "/api/mobile/v1/events", 404],
]
