import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import baseConfig from '../vite.config.js';

// Keep the same React entry. Only this build substitutes the browser transport.
export default defineConfig({
  ...baseConfig,
  base: './',
  envDir: false,
  publicDir: false,
  plugins: [{
    name: 'static-playground',
    apply: 'build',
    transformIndexHtml(html) {
      return {
        html: html.replace('<title>AI Co-Worker</title>', '<title>AI Co-Worker · 在线演示</title>'),
        tags: [{ tag: 'meta', injectTo: 'head-prepend', attrs: {
          'http-equiv': 'Content-Security-Policy',
          content: "default-src 'self'; connect-src 'none'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'none'",
        } }],
      };
    },
  }],
  resolve: {
    alias: [{ find: /^\.\/client\.js$/, replacement: fileURLToPath(new URL('./client.ts', import.meta.url)) }],
  },
  build: { ...baseConfig.build, outDir: 'dist-demo' },
});
