/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

// Backstep/app holds the shared contract (src/engine/types.ts) and the pure engine that the
// dev harness runs in the browser, so the dev server may read files there.
const appRoot = fileURLToPath(new URL('../..', import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { '@engine': fileURLToPath(new URL('../../src/engine', import.meta.url)) },
  },
  // Forge serves Custom UI from a sub-path, so every asset reference must be relative.
  base: './',
  build: {
    outDir: 'build',
    emptyOutDir: true,
    sourcemap: false,
    // Forge's CSP blocks inline scripts: keep the preload polyfill out of index.html.
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
  },
  server: {
    host: '127.0.0.1',
    port: 5180,
    strictPort: true,
    fs: { allow: [appRoot] },
  },
  test: {
    environment: 'jsdom',
    include: ['test/**/*.test.{ts,tsx}'],
    setupFiles: ['test/setup.ts'],
    restoreMocks: true,
    // Let the contrast test read styles.css as text (vitest blanks CSS by default).
    css: { include: [/styles\.css/] },
    // Laptop thermal policy: one worker, files in sequence.
    pool: 'forks',
    maxWorkers: 1,
    fileParallelism: false,
  },
});
