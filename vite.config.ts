import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Relative base so the production build can be opened from any folder or
  // served from a sub-path without configuration.
  base: './',
  server: {
    port: 5173,
    strictPort: false,
    open: false,
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    // Source maps are a development convenience, not a shipping artefact: this is
    // a standalone local build and the map files roughly double the payload of
    // every script for a benefit nobody opens in production.
    sourcemap: false,
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        manualChunks: {
          three: ['three'],
        },
      },
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30000,
  },
});