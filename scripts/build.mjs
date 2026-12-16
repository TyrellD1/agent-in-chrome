// Builds dist/extension (load it unpacked) and dist/aic.mjs (the CLI, MCP server and native host).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const ext = path.join(dist, 'extension');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

fs.rmSync(ext, { recursive: true, force: true });
fs.mkdirSync(path.join(ext, 'ui'), { recursive: true });
fs.mkdirSync(path.join(ext, 'content'), { recursive: true });

const common = { bundle: true, sourcemap: false, logLevel: 'warning', legalComments: 'inline', target: 'chrome125' };

await Promise.all([
  esbuild.build({ ...common, entryPoints: [path.join(root, 'extension/src/background/main.ts')], outfile: path.join(ext, 'background.js'), format: 'esm', platform: 'browser' }),
  ...['page-agent', 'indicator', 'recorder'].map(name => esbuild.build({ ...common, entryPoints: [path.join(root, `extension/src/content/${name}.ts`)], outfile: path.join(ext, `content/${name}.js`), format: 'iife', platform: 'browser' })),
  ...['popup', 'options', 'confirm', 'blocked', 'theme'].map(name => esbuild.build({ ...common, entryPoints: [path.join(root, `extension/src/ui/${name}.ts`)], outfile: path.join(ext, `ui/${name}.js`), format: 'iife', platform: 'browser' })),
  esbuild.build({
    ...common,
    entryPoints: [path.join(root, 'src/node/aic.ts')],
    outfile: path.join(dist, 'aic.mjs'),
    format: 'esm',
    platform: 'node',
    target: 'node20',
    banner: { js: '#!/usr/bin/env node' },
  }),
]);

for (const file of fs.readdirSync(path.join(root, 'extension/src/ui'))) {
  if (file.endsWith('.html') || file.endsWith('.css'))
    fs.copyFileSync(path.join(root, 'extension/src/ui', file), path.join(ext, 'ui', file));
}
fs.cpSync(path.join(root, 'extension/icons'), path.join(ext, 'icons'), { recursive: true });
// Inter (SIL Open Font License), bundled because MV3 pages may not load fonts from the web.
fs.mkdirSync(path.join(ext, 'ui/fonts'), { recursive: true });
const inter = path.join(root, 'node_modules/@fontsource-variable/inter');
fs.copyFileSync(path.join(inter, 'files/inter-latin-wght-normal.woff2'), path.join(ext, 'ui/fonts/inter-latin-wght-normal.woff2'));
fs.copyFileSync(path.join(inter, 'LICENSE'), path.join(ext, 'ui/fonts/LICENSE-Inter.txt'));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension/manifest.json'), 'utf8'));
manifest.version = pkg.version;
fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
fs.chmodSync(path.join(dist, 'aic.mjs'), 0o755);
console.log(`built ${path.relative(root, ext)} and dist/aic.mjs (v${pkg.version})`);
