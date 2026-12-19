import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

const ORT_WASM_FILES = [
  'ort-wasm-simd-threaded.asyncify.mjs',
  'ort-wasm-simd-threaded.asyncify.wasm',
];

/**
 * Ships the ONNX Runtime wasm backend inside the extension: Manifest V3 forbids loading
 * it from a CDN, which is where the library looks for it by default.
 */
function copyOnnxRuntimeWasm(): Plugin {
  return {
    name: 'copy-onnxruntime-wasm',
    apply: 'build',
    generateBundle(_options, bundle) {
      // The library also references the binary by a hashed asset URL it never uses once
      // the wasm paths are set: drop that second 27 MB copy.
      for (const fileName of Object.keys(bundle)) {
        if (/ort-wasm-[^/]*\.wasm$/.test(fileName)) {
          delete bundle[fileName];
        }
      }
    },
    closeBundle() {
      const transformers = createRequire(import.meta.url).resolve('@huggingface/transformers');
      const ortDist = dirname(createRequire(transformers).resolve('onnxruntime-web'));
      const target = resolve(__dirname, 'dist/ort');
      mkdirSync(target, { recursive: true });
      for (const file of ORT_WASM_FILES) {
        copyFileSync(join(ortDist, file), join(target, file));
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  if (mode === 'content') {
    return {
      publicDir: false,
      build: {
        outDir: 'dist',
        emptyOutDir: false,
        sourcemap: false,
        lib: {
          entry: resolve(__dirname, 'src/content/index.ts'),
          name: 'VstContentScript',
          formats: ['iife'],
          fileName: () => 'content.js',
        },
        rollupOptions: {
          output: {
            inlineDynamicImports: true,
          },
        },
      },
    };
  }

  return {
    publicDir: 'public',
    plugins: [copyOnnxRuntimeWasm()],
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      sourcemap: false,
      rollupOptions: {
        input: {
          background: resolve(__dirname, 'src/background/index.ts'),
          popup: resolve(__dirname, 'src/popup/index.html'),
          offscreen: resolve(__dirname, 'src/offscreen/index.html'),
        },
        output: {
          entryFileNames: (chunkInfo) => {
            if (chunkInfo.name === 'background') {
              return 'background.js';
            }
            return 'assets/[name]-[hash].js';
          },
          chunkFileNames: 'assets/[name]-[hash].js',
          assetFileNames: 'assets/[name]-[hash][extname]',
        },
      },
    },
  };
});
