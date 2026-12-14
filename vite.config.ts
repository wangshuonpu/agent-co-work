import { defineConfig } from 'vite';

export default defineConfig({
  // Keep application state out of the dev server's static files.
  server: { fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/data/**', '*.sqlite*', 'runner.json'] } },
  build: { target: 'es2023' },
});
