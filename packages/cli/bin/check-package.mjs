import { payloadManifest } from '../dist/files.js';
import { fileURLToPath, URL } from 'node:url';
import { stat, readFile } from 'node:fs/promises';
const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
if (
  metadata.license !== 'MIT' ||
  !(await readFile(new URL('../LICENSE', import.meta.url), 'utf8')).startsWith('MIT License')
)
  throw new Error('The published package must include its MIT license.');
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
