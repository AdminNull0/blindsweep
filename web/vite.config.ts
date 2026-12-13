import { defineConfig } from 'vite'

export default defineConfig({
  build: { target: 'es2022', outDir: 'dist', assetsInlineLimit: 0 },
  optimizeDeps: { exclude: ['@zama-fhe/relayer-sdk'] },
  worker: { format: 'es' },
})
