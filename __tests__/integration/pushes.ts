/**
 * What leaves for the phones. A suite that reads it starts with
 * `jest.mock("expo-server-sdk", () => jest.requireActual("./pushes"))`.
 */
interface Sent {
  to: string
  title: string
  body: string
  data: { type?: string }
}
const sent: Sent[] = []

export class Expo {
  static isExpoPushToken() {
    return true
  }
  chunkPushNotifications(messages: Sent[]) {
    return [messages]
  }
  async sendPushNotificationsAsync(chunk: Sent[]) {
    sent.push(...chunk)
    return chunk.map(() => ({ status: "ok", id: "t" }))
  }
}

const tokenOf = (userId: string) => `ExponentPushToken[${userId}]`

/** A phone, as its `push_tokens` row: without one nothing leaves for this person. */
export const phone = (userId: string) => ({ user_id: userId, token: tokenOf(userId), platform: "ios" })

/** The pushes of one kind that left for this person, first to last. */
export const pushed = (userId: string, type: string) =>
  sent.filter((m) => m.to === tokenOf(userId) && m.data.type === type).map(({ title, body }) => ({ title, body }))
