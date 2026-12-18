import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);
const BROTLI_FAST = { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } };

function precompressedAssets(): Plugin {
  return {
    name: 'uimori-precompressed-assets',
    apply: 'build',
    async writeBundle(options, bundle) {
      if (!options.dir) return;
      await Promise.all(
        Object.keys(bundle)
          .filter((name) => /^assets\/.+\.(?:js|css|svg|json|wasm)$/u.test(name))
          .map(async (name) => {
            const file = path.join(options.dir!, name);
            const source = await readFile(file);
            if (source.length < 1024) return;
            await Promise.all([
              writeFile(`${file}.br`, await brotli(source, BROTLI_FAST)),
              writeFile(`${file}.gz`, await gzipped(source, { level: 9 })),
            ]);
          })
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), precompressedAssets()],
  root: 'web',
  define: {
    __UIMORI_BUILD_ID__: JSON.stringify(process.env.UIMORI_WEB_BUILD_ID ?? ''),
  },
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      '/api': {
        target: process.env.UIMORI_API_ORIGIN ?? 'http://127.0.0.1:4310',
        changeOrigin: false,
      },
    },
  },
  worker: {
    format: 'es',
  },
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler|@tanstack)[\\/]/u,
              priority: 30,
            },
            {
              name: 'vendor-icons',
              test: /[\\/]node_modules[\\/]lucide-react[\\/]/u,
              tags: ['$initial'],
              priority: 25,
            },
            {
              name: 'vendor-icons-deferred',
              test: /[\\/]node_modules[\\/]lucide-react[\\/]/u,
              minShareCount: 2,
              priority: 24,
            },
            {
              name: 'vendor-markdown',
              test: /[\\/]node_modules[\\/](?:markdown-it|dompurify|entities|linkify-it|mdurl|uc\.micro)[\\/]/u,
              priority: 20,
            },
            {
              name: 'core-shared',
              test: /[\\/](?:core|packages)[\\/]/u,
              tags: ['$initial'],
              minShareCount: 2,
              priority: 15,
            },
            {
              name: 'app-shared',
              tags: ['$initial'],
              minShareCount: 2,
              priority: 10,
            },
          ],
        },
      },
    },
  },
});
