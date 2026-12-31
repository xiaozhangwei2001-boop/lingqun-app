import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';
import { rmSync } from 'node:fs';

const publicDir = resolve(__dirname, '../public');
const appAssetsDir = resolve(publicDir, 'app-assets');

export default defineConfig({
  root: resolve(__dirname),
  publicDir: false,
  plugins: [
    vue(),
    tailwindcss(),
    {
      name: 'clean-app-assets-only',
      buildStart() {
        rmSync(appAssetsDir, { recursive: true, force: true });
      }
    }
  ],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
        ws: true
      },
      '/avatars': 'http://127.0.0.1:3000'
    }
  },
  build: {
    outDir: publicDir,
    emptyOutDir: false,
    assetsDir: 'app-assets',
    sourcemap: false,
    rollupOptions: {
      input: resolve(__dirname, 'index.html')
    }
  }
});
