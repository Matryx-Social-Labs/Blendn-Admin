/**
 * Whether a request to the socket server may proceed, on either transport. A
 * browser names its page in `Origin`; the native app sends none on a plain
 * request and the host it calls on a WebSocket. An origin passes from the
 * allow-list or from the host it is served by, and from nowhere else. The
 * same-host rule also compares the scheme: a request that came over https
 * (`forwardedProto`, the edge's `x-forwarded-proto`) is not from an http page.
 */
export function socketOriginAllowed(origin: string | undefined, host: string | undefined, allowed: readonly string[], forwardedProto?: string | string[]): boolean {
  if (!origin || allowed.includes(origin)) return true
  try {
    const page = new URL(origin)
    // Each proxy may add its own to the list: the first is the one the client used.
    const overHttps = String(forwardedProto).split(",")[0].trim().toLowerCase() === "https"
    return !!host && page.host === host && !(overHttps && page.protocol === "http:")
  } catch {
    return false
  }
}
