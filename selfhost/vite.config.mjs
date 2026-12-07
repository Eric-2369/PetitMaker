import { defineConfig } from 'vite';
export default defineConfig({
  publicDir: false,
  define: { 'import.meta.env.DEV': 'false' },
  ssr: { noExternal: true },
  build: { ssr: 'selfhost/engine.ts', outDir: 'dist-engine', minify: false },
});
