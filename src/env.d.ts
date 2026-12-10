/** LAN address of the dev machine, injected by vite.config.ts (null in builds). */
declare const __LAN_HOST__: string | null

/** Opt-in TURN relay, injected by vite.config.ts from TURN_URL
 *  (+ TURN_USERNAME/TURN_PASSWORD); null without TURN_URL. */
declare const __TURN__: RTCIceServer | null
