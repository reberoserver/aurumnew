import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import { resolveAllowedHosts, validateViteEnvironment } from './src/server/runtimeConfigCore.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function excludeAiStudioAssets(): Plugin {
  return {
    name: 'aurum-exclude-aistudio-assets',
    closeBundle() {
      const aistudioOut = path.resolve(__dirname, 'dist', 'assets', 'aistudio');
      if (fs.existsSync(aistudioOut)) {
        fs.rmSync(aistudioOut, { recursive: true, force: true });
      }
    },
  };
}

export default defineConfig(({ command }) => {
  validateViteEnvironment(command, process.env);
  return {
    plugins: [react(), tailwindcss(), excludeAiStudioAssets()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    build: {
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'vendor-react',
                test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
                priority: 20,
              },
              {
                name: 'vendor-lucide',
                test: /node_modules[\\/]lucide-react[\\/]/,
                priority: 15,
              },
              {
                name: 'locales-admin',
                test: /src[\\/]i18n[\\/]locales[\\/](admin|analytics|directory|referrals|wallet)/,
                priority: 12,
              },
              {
                name: 'locales-core',
                test: /src[\\/]i18n[\\/]/,
                priority: 10,
              },
            ],
          },
        },
      },
    },
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: resolveAllowedHosts(process.env),
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
