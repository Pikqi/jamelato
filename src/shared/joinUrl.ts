const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

export function isLoopback(origin: string): boolean {
  return LOOPBACK.has(new URL(origin).hostname)
}

/** Origin a phone can reach: a loopback host is unreachable from another
 *  device, so it is swapped for the LAN address (protocol and port kept). */
export function joinOrigin(origin: string, lanHost: string | null): string {
  if (lanHost === null || !isLoopback(origin)) return origin
  const url = new URL(origin)
  url.hostname = lanHost
  return url.origin
}
