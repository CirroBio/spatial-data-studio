import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const PACKAGE_ROOT = /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+/;

// The license of every package bundled into the script, which each of them asks a copy to
// carry. It covers the library build too, whose few bundled packages are all in here.
function thirdPartyLicenses(): Plugin {
  return {
    name: 'third-party-licenses',
    generateBundle() {
      const roots = new Set<string>();
      for (const id of this.getModuleIds()) {
        const root = id.replace(/^\0/, '').match(PACKAGE_ROOT)?.[0];
        if (root && existsSync(join(root, 'package.json'))) roots.add(root);
      }
      // A set, since one version can be installed in several places.
      const notices = new Set([...roots].map((root) => {
        const { name, version, license } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
        const files = readdirSync(root).filter((f) => /^(licen[cs]e|notice|copying)/i.test(f)).sort();
        const texts = files.map((f) => readFileSync(join(root, f), 'utf8').trim());
        return [`---- ${name} ${version} (${license}) ----`, ...texts].join('\n\n');
      }));
      this.emitFile({
        type: 'asset',
        fileName: 'THIRD_PARTY_LICENSES.txt',
        source: `The files in dist/ include code from these packages.\n\n${[...notices].sort().join('\n\n')}\n`,
      });
    },
  };
}

// This package doesn't say that its modules only define layers, so a build would keep every
// layer for the one the canvases draw, and with them h3-js.
const UNMARKED_LAYERS = '/node_modules/@geoarrow/deck.gl-layers/';

// The <cirro-spatial-viewer> script: unlike the library (vite.config.ts), it carries React,
// deck.gl and the rest inside, because the page that loads it has nothing to supply them.
export default defineConfig({
  plugins: [react(), thirdPartyLicenses()],
  resolve: {
    // A page whose script rules forbid `eval` refuses numcodecs' own (src/data/zstd.ts).
    alias: {
      'numcodecs/zstd': resolve(__dirname, 'src/data/zstd.ts'),
      'numcodecs/blosc': resolve(__dirname, 'src/data/blosc.ts'),
      'numcodecs/lz4': resolve(__dirname, 'src/data/lz4.ts'),
    },
    dedupe: [
      'react', 'react-dom', '@deck.gl/core', '@luma.gl/core', '@luma.gl/engine', '@luma.gl/webgl',
      '@math.gl/core', 'apache-arrow',
    ],
  },
  // A library build leaves this for the consumer's bundler, and here there is none.
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    outDir: 'dist/element',
    lib: {
      entry: resolve(__dirname, 'src/element.tsx'),
      formats: ['es'],
      fileName: () => 'cirro-spatial-viewer.js',
    },
    // Named .js, which every static server sends as JavaScript; not all do for .mjs.
    rollupOptions: {
      output: { chunkFileNames: '[name]-[hash].js' },
      treeshake: { moduleSideEffects: (id) => !id.includes(UNMARKED_LAYERS) },
    },
  },
  base: './',
  worker: { format: 'es' },
});
