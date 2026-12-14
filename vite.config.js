import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

// Writes the list of built files into dist/sw.js, so the installed app saves them all on the
// first visit (opens instantly and works offline), and updates itself after each deploy.
function precache() {
  let files = [];
  return {
    name: 'kie-precache',
    apply: 'build',
    generateBundle(_, bundle) { files = Object.keys(bundle).filter((f) => !f.endsWith('.html')).map((f) => '/' + f); },
    writeBundle({ dir }) {
      const path = `${dir}/sw.js`;
      const version = createHash('sha1').update(files.join()).digest('hex').slice(0, 8);
      writeFileSync(path, readFileSync(path, 'utf8')
        .replace("'kie-app-v1'", `'kie-app-${version}'`)
        .replace('const SHELL = [', `const SHELL = [${files.map((f) => `'${f}'`).join(', ')}, `));
    },
  };
}

// During `npm run dev`, /api calls go to `npx wrangler pages dev dist` on port 8788 (optional).
export default defineConfig({
  plugins: [react(), precache()],
  // Preact is a 4 KB drop-in for React (React is ~45 KB): the app downloads and starts much faster.
  resolve: {
    alias: {
      react: 'preact/compat',
      'react-dom/client': 'preact/compat/client',
      'react-dom': 'preact/compat',
      'react/jsx-runtime': 'preact/jsx-runtime',
      'react/jsx-dev-runtime': 'preact/jsx-dev-runtime',
    },
  },
  server: { proxy: { '/api': 'http://127.0.0.1:8788' } },
});
