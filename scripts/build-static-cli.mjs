import { build } from 'esbuild';
import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(root, 'packages/cli/dist/static/publish.mjs');
await mkdir(path.dirname(output), { recursive: true });
await build({
  entryPoints: [path.join(root, 'targets/static/src/cli.ts')],
  outfile: output,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['better-sqlite3', 'pagefind'],
  banner: {
    js: "import { createRequire as __brewCreateRequire } from 'node:module';const require=__brewCreateRequire(import.meta.url);",
  },
});
const assets = path.join(root, 'packages/cli/dist/assets');
await cp(path.join(root, 'targets/static/assets'), assets, { recursive: true });
await cp(path.join(root, 'packages/web/public/fonts'), path.join(assets, 'fonts'), {
  recursive: true,
});
await cp(path.join(root, 'packages/web/src/styles/tokens.css'), path.join(assets, 'tokens.css'));
