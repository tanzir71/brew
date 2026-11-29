import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { HtmlValidate, formatterFactory } from 'html-validate';

export async function verifyStaticOutput(directory) {
  const root = path.resolve(directory);
  const validator = new HtmlValidate({ extends: ['html-validate:recommended'] });
  let count = 0;
  async function visit(current) {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      assert(!entry.isSymbolicLink(), 'Generated output must not contain symlinks.');
      if (entry.isDirectory()) {
        await visit(file);
        continue;
      }
      const bytes = await fs.readFile(file);
      assert(
        !/\.(?:db|sqlite|brew)$/i.test(entry.name),
        'A private library must never enter the site.',
      );
      assert(
        !bytes.toString().includes('vaultsaffron'),
        'Private fixture data reached the output.',
      );
      if (!entry.name.endsWith('.html')) continue;
      const report = await validator.validateFile(file);
      assert(report.valid, formatterFactory('stylish')(report.results));
      const html = bytes.toString();
      assert(
        !/(?:src|href)=["']\/api\/|\bstyle=/.test(html),
        'Static pages must not require owner endpoints or inline styles.',
      );
      count++;
    }
  }
  await visit(root);
  assert(count > 0, 'A published site needs HTML pages.');
  assert((await fs.stat(path.join(root, 'pagefind/pagefind.js'))).size > 0);
  return { htmlPages: count };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(JSON.stringify(await verifyStaticOutput(process.argv[2] ?? 'site')) + '\n');
}
