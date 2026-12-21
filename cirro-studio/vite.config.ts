import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// The shared development registration on dev.cirro.bio lists http://localhost:5171 as
// this app's redirect URI. Sign-in only returns to the exact address registered, so the
// port is fixed rather than picked from whatever is free.
const DEV_PORT = 5171;

// The docs are the deployed site's About section (/about/, docs.yml), built from docs-site/
// with that path as their base. In development the app's links to them, and the pages' own
// assets and live reload, reach the docs dev server
// (`npm --prefix docs-site run docs:dev -- --port 5180`) through this one.
const DOCS_DEV = 'http://localhost:5180';

// Same single-copy rule as the Studio frontend: Viv pulls its own deck.gl/luma/math.gl
// peers, and a second instance breaks layer registration and instanceof checks.
const DEDUPE = ['@deck.gl/core', '@luma.gl/core', '@luma.gl/engine', '@luma.gl/webgl', '@math.gl/core'];

// The build for the Cirro App Gallery (`npm run build:gallery`) goes to its own folder,
// which is uploaded whole as the app's dataset, with the manifest the gallery reads at
// launch (cirro-app.json) at its root.
const GALLERY_MODE = 'gallery';
const GALLERY_OUT_DIR = 'dist-gallery';

const galleryManifest = (): Plugin => ({
  name: 'cirro-app-manifest',
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'cirro-app.json', source: readFileSync(resolve(__dirname, 'cirro-app.json'), 'utf8') });
  },
});

export default defineConfig(({ mode }) => ({
  // Relative asset URLs: the app is served under a path on GitHub Pages, and under its
  // session's folder in the gallery.
  base: './',
  plugins: mode === GALLERY_MODE ? [react(), galleryManifest()] : [react()],
  build: mode === GALLERY_MODE ? { outDir: GALLERY_OUT_DIR } : {},
  define: { __APP_VERSION__: JSON.stringify(process.env.npm_package_version ?? '0.0.0') },
  resolve: {
    dedupe: DEDUPE,
    alias: {
      // The canvas library is a workspace sibling, resolved to its sources as the Studio
      // frontend does, so neither dev nor typecheck needs packages/viewer/dist.
      '@cirrobio/spatial-viewer': resolve(__dirname, '../packages/viewer/src/index.ts'),
      // The Studio's own display settings, so the two apps show the same panel.
      '@cirrobio/studio-ui': resolve(__dirname, '../packages/studio-ui/src/index.ts'),
      // The gallery's script rules refuse numcodecs' Emscripten codecs, which call the
      // Function constructor (src/cirro/zstd.ts says more). Aliasing the modules covers Viv's
      // copy of zarrita too. Blosc and LZ4 come from the vendored zarr-codecs-js.
      ...(mode === GALLERY_MODE
        ? {
            'numcodecs/zstd': resolve(__dirname, 'src/cirro/zstd.ts'),
            'numcodecs/blosc': '@cirrobio/zarr-codecs-js/blosc',
            'numcodecs/lz4': '@cirrobio/zarr-codecs-js/lz4',
          }
        : {}),
    },
  },
  optimizeDeps: { include: ['@vivjs/loaders', '@vivjs/layers'] },
  worker: { format: 'es' },
  server: {
    port: DEV_PORT,
    strictPort: true,
    host: 'localhost',
    proxy: {
      '/about/': { target: DOCS_DEV, ws: true },
    },
  },
  preview: { port: DEV_PORT, strictPort: true, host: 'localhost' },
  test: {
    environment: 'happy-dom',
    include: ['src/**/*.test.ts'],
    // See frontend/vitest.config.ts: the viewer entry re-exports the canvases, and
    // @geoarrow/deck.gl-layers' extensionless imports only resolve through Vite.
    server: { deps: { inline: [/@geoarrow\/deck\.gl-layers/] } },
  },
}));
