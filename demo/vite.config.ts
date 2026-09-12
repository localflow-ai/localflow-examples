import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'
import fs from 'node:fs'

// Inside the localflow workspace, resolve @localflow/core to the sibling
// source so the demo can use APIs not yet published to npm; a standalone
// checkout keeps the npm package.
const coreSrc = path.resolve(__dirname, '../../localflow-core/src/index.ts')

export default defineConfig({
  plugins: [react(), tailwindcss()],
  base: process.env.VITE_BASE_PATH ?? '/',
  resolve: {
    alias: fs.existsSync(coreSrc) ? { '@localflow/core': coreSrc } : {},
  },
})
