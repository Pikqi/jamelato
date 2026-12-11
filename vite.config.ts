import { networkInterfaces } from 'node:os'
import basicSsl from '@vitejs/plugin-basic-ssl'
import { defineConfig, type Plugin } from 'vite'
import { attachSignaling } from './src/server/signaling.ts'

// Dev: one process, one port — vite serves the pages and the signaling
// rides its HTTP server on /sig. signaling.ts is a config dependency, so
// editing it restarts the dev server (rooms reset; clients re-join).
// Prod: `vite build` produces dist/, served by src/server/serve.ts with
// the same signaling behind one origin.
const signaling = (): Plugin => ({
  name: 'elato-signaling',
  apply: 'serve',
  configureServer(server) {
    if (server.httpServer) attachSignaling(server.httpServer)
    // `/` serves the host page, as in serve.ts.
    server.middlewares.use((req, _res, next) => {
      if (req.url === '/' || req.url?.startsWith('/?')) req.url = '/host.html' + req.url.slice(1)
      next()
    })
  },
})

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
  plugins: [signaling(), ...(command === 'serve' && HTTPS ? [basicSsl()] : [])],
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
    host: true,
  },
}))
