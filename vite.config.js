import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  worker: {
    format: 'es',
  },
  build: {
    target: 'esnext',
    outDir: 'dist',
  },
  server: {
    // Allow the Vercel sandbox proxy domain and any of its subdomains.
    // Vite 6 blocks unknown Host headers to prevent DNS rebinding.
    allowedHosts: ['.vercel.run'],
  },
  preview: {
    allowedHosts: ['.vercel.run'],
  },
  test: {
    environment: 'node',
  },
});
