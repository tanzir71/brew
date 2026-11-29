import { payloadManifest } from '../dist/files.js';
import { fileURLToPath, URL } from 'node:url';
import { stat } from 'node:fs/promises';
await payloadManifest(fileURLToPath(new URL('../payload/', import.meta.url)));
for (const name of [
  'static/publish.mjs',
  'assets/published.css',
  'assets/published.js',
  'assets/lead.svg',
  'assets/fonts/newsreader-latin.woff2',
  'assets/tokens.css',
]) {
  if (!(await stat(fileURLToPath(new URL('../dist/' + name, import.meta.url)))).size)
    throw new Error('Missing static publisher file: ' + name);
}
