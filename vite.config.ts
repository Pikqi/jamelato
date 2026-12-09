import { defineConfig } from 'vite'

// Dev: vite serves the pages on :5173 and proxies /sig to the signaling
// server (port 3001). Prod: `vite build` produces dist/, which the
// signaling server serves itself on :3001 (statics + signaling behind one
// origin).
export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        host: 'host.html',
        play: 'play.html',
        lan: 'lan.html',
      },
    },
  },
  server: {
    proxy: {
      '/sig': {
        target: 'ws://localhost:3001',
        ws: true,
      },
    },
  },
})
