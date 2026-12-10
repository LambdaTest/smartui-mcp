import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'tsup';

const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };

// The built file contains other packages' code, so their licence texts ship beside it.
const thirdPartyLicenses = {
  name: 'third-party-licenses',
  setup(build: { initialOptions: { metafile?: boolean }; onEnd(callback: (result: { metafile?: { inputs: Record<string, unknown> } }) => void): void }) {
    build.initialOptions.metafile = true;
    build.onEnd((result) => {
      const roots = new Set<string>();
      for (const input of Object.keys(result.metafile?.inputs ?? {})) {
        const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
        if (match) roots.add(match[1]!);
      }
      const sections = [...roots].sort().map((root) => {
        const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { name: string; version: string; license?: string };
        const file = readdirSync(root).find((name) => /^(licen[sc]e|notice)/i.test(name));
        if (!file) throw new Error(`${pkg.name} is bundled but ships no licence file`);
        return `${pkg.name} ${pkg.version} (${pkg.license ?? 'see below'})\n\n${readFileSync(path.join(root, file), 'utf8').trim()}`;
      });
      // unpdf carries a build of PDF.js inside its own files, with no notice of its own.
      if (roots.has('node_modules/unpdf')) {
        const apache = readFileSync('node_modules/typescript/LICENSE.txt', 'utf8').trim();
        if (!apache.startsWith('Apache License')) throw new Error('Expected the Apache 2.0 text in node_modules/typescript/LICENSE.txt');
        sections.push(`PDF.js, included in unpdf (Apache-2.0)\nCopyright Mozilla Foundation, https://github.com/mozilla/pdf.js\n\n${apache}`);
      }
      if (!existsSync('dist')) mkdirSync('dist');
      writeFileSync('dist/THIRD_PARTY_LICENSES.txt', `${sections.join(`\n\n${'-'.repeat(80)}\n\n`)}\n`);
    });
  },
};

export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  clean: true,
  sourcemap: false,
  splitting: false,
  banner: { js: '#!/usr/bin/env node' },
  define: { __PACKAGE_VERSION__: JSON.stringify(version) },
  // Everything but sharp, which is native, is built into the file: a user's install then resolves only sharp's
  // own packages instead of the whole dependency tree.
  noExternal: [/^(?!sharp$|node:)/],
  external: ['sharp'],
  esbuildPlugins: [thirdPartyLicenses],
});
