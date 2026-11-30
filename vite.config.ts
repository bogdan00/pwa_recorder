import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

function formatUtcVersion(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
  ].join('_');
}

export default defineConfig(({ command, isPreview }) => {
  const rawBase =
    command === 'serve' && !isPreview
      ? '/'
      : process.env.VITE_BASE_PATH || '/pwa_recorder/';
  const base = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;
  const appVersion =
    process.env.VITE_APP_VERSION?.trim() || formatUtcVersion(new Date());

  return {
    base,
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
    },
    worker: {
      format: 'es',
    },
    plugins: [
      react(),
      VitePWA({
        registerType: 'prompt',
        injectRegister: false,
        includeAssets: [
          'icons/apple-touch-icon.png',
          'icons/favicon-32.png',
          'icons/icon-192.png',
          'icons/icon-512.png',
          'icons/icon-maskable-512.png',
          'audio/pcm-capture-worklet.js',
          'yoto-callback.html',
        ],
        manifest: {
          id: base,
          name: 'StoryTape — Audiobook Recorder',
          short_name: 'StoryTape',
          description:
            'Mobile audiobook recording studio and player with project covers, metadata, interactive waveform scrubbing, and Google Drive sync.',
          start_url: base,
          scope: base,
          display: 'standalone',
          orientation: 'portrait-primary',
          background_color: '#000000',
          theme_color: '#000000',
          categories: ['books', 'entertainment', 'utilities'],
          icons: [
            {
              src: 'icons/icon-192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: 'icons/icon-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: 'icons/icon-maskable-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2}'],
          globIgnores: ['**/whisperTitle.worker*.js', '**/transformers*.js'],
          navigateFallbackDenylist: [/\/yoto-callback\.html$/],
          cleanupOutdatedCaches: true,
          runtimeCaching: [
            {
              urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: 'google-fonts-stylesheets',
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'google-fonts-webfonts',
                expiration: {
                  maxEntries: 20,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
              },
            },
            {
              urlPattern:
                /\/assets\/(?:ort-wasm-.*\.wasm|transformers\.web-.*\.js|whisperTitle\.worker-.*\.js)$/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'on-device-ai-runtime',
                expiration: {
                  maxEntries: 20,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
              },
            },
            {
              urlPattern:
                /^https:\/\/cdn\.jsdelivr\.net\/npm\/(?:@huggingface\/transformers|onnxruntime-web)@.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'on-device-ai-runtime',
                expiration: {
                  maxEntries: 20,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
              },
            },
          ],
        },
      }),
    ],
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: ['./src/test/setup.ts'],
      css: true,
      exclude: [
        'e2e/**',
        'node_modules/**',
        'dist/**',
        '**/*.formal.test.ts',
        '**/*.eval.test.ts',
      ],
    },
  };
});
