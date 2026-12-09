import { defineConfig } from 'vite'

// Dev: vite serves the pages on :5173 and proxies /sig to the signaling
// server (port 3001, overridable via SIG_PORT — same env var the server
// reads, so a non-default dev setup stays consistent). Prod: `vite
// build` produces dist/, which the signaling server serves itself on
// :3001 (statics + signaling behind one origin).
const SIG_PORT = Number(process.env.SIG_PORT ?? process.env.PORT ?? 3001) || 3001

export default defineConfig({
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
})
