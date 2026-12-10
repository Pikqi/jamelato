import { networkInterfaces } from 'node:os'
import basicSsl from '@vitejs/plugin-basic-ssl'
import { defineConfig } from 'vite'

// Dev: vite serves the pages on :5173 and proxies /sig to the signaling
// server (port 3001, overridable via SIG_PORT — same env var the server
// reads, so a non-default dev setup stays consistent). Prod: `vite
// build` produces dist/, which the signaling server serves itself on
// :3001 (statics + signaling behind one origin).
const SIG_PORT = Number(process.env.SIG_PORT ?? process.env.PORT ?? 3001) || 3001

/** The address phones on the WiFi reach this machine at — the QR code
 *  carries it when the host page is opened at localhost. LAN_HOST
 *  overrides the guess (several NICs, VPNs). Virtual bridges are skipped. */
function lanHost(): string | null {
  if (process.env.LAN_HOST) return process.env.LAN_HOST
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    if (/^(docker|br-|veth|virbr|vboxnet|vmnet|tailscale|wg|tun)/.test(name)) continue
    const v4 = addrs?.find((a) => a.family === 'IPv4' && !a.internal)
    if (v4) return v4.address
  }
  return null
}

// HTTPS=1: a self-signed cert, so phones get a secure context — they only
// deliver devicemotion (the shaker) to https pages. Each phone must accept
// the certificate warning once.
const HTTPS = process.env.HTTPS === '1'

// TURN relay (opt-in, see README "TURN for hostile networks"): injected in
// dev AND baked into dist/ at build time — a build with TURN_URL set
// carries the relay (and its credentials) in the bundle.
const TURN: RTCIceServer | null = process.env.TURN_URL
  ? process.env.TURN_USERNAME
    ? {
        urls: process.env.TURN_URL,
        username: process.env.TURN_USERNAME,
        credential: process.env.TURN_PASSWORD ?? '',
      }
    : { urls: process.env.TURN_URL }
  : null

export default defineConfig(({ command }) => ({
  plugins: command === 'serve' && HTTPS ? [basicSsl()] : [],
  define: {
    __LAN_HOST__: JSON.stringify(command === 'serve' ? lanHost() : null),
    __TURN__: JSON.stringify(TURN),
  },
  build: {
    rollupOptions: {
      input: {
        host: 'host.html',
        play: 'play.html',
      },
    },
  },
  server: {
    proxy: {
      '/sig': {
        target: `ws://localhost:${SIG_PORT}`,
        ws: true,
      },
    },
  },
}))
