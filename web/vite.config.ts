import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  // the page of recorded runs, for GitHub Pages: the logs are its only static files
  ...(mode === 'recorded' && {
    base: '/pileup/',
    publicDir: 'recordings',
    build: { outDir: 'dist-recorded' },
  }),
}))
