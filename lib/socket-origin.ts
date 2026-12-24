/**
 * Whether a request to the socket server may proceed, on either transport. A
 * browser names its page in `Origin`; the native app sends none on a plain
 * request and the host it calls on a WebSocket. An origin passes from the
 * allow-list or from the host it is served by, and from nowhere else.
 */
export function socketOriginAllowed(origin: string | undefined, host: string | undefined, allowed: readonly string[]): boolean {
  if (!origin || allowed.includes(origin)) return true
  try {
    return !!host && new URL(origin).host === host
  } catch {
    return false
  }
}
