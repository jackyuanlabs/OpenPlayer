import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Dev: the UI runs on Vite (5173) and proxies /api (REST, WHEP and the WebSocket) to the manager.
// OPENPLAYER_MANAGER overrides the target, e.g. http://127.0.0.1:18443 for an insecure dev manager.
// Production: `npm run build` and OpenPlayerManager serves web/dist itself.
const target = process.env.OPENPLAYER_MANAGER ?? 'https://127.0.0.1:8443';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target, ws: true, secure: false },
    },
  },
  build: { sourcemap: true },
});
