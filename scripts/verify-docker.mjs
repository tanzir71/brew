/* global fetch */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { log } from 'node:console';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { chromium, expect } from '@playwright/test';

const output = process.env.BREW_DOCKER_REPORT_DIR ?? 'test-results/docker';
await mkdir(output, { recursive: true });
const id = randomUUID(),
  label = 'org.brew.verification',
  image = 'brew-verification:' + id,
  volume = 'brew-verification-' + id,
  containers = [];
const report = { id, image, volume, checks: [], containers, cleanup: [] };
async function docker(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '',
      err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      appendFile(output + '/docker.log', `$ docker ${args.join(' ')}\n${out}${err}\n`).then(() => {
        if (code === 0) resolve(out.trim());
        else
          reject(
            new Error(`docker ${args[0]} exited ${code}: ${err.slice(-5000)} ${out.slice(-3000)}`),
          );
      }, reject);
    });
  });
}
async function inspect(kind, name) {
  return JSON.parse(await docker([kind, 'inspect', name]))[0];
}
async function save() {
  await writeFile(output + '/report.json', JSON.stringify(report, null, 2));
}
async function removeOwned(kind, name) {
  const value = await inspect(kind, name).catch(() => null);
  if (!value) return;
  assert.equal(
    (value.Config?.Labels ?? value.Labels)?.[label],
    id,
    'Only remove this run’s resources.',
  );
  await docker([kind, 'rm', ...(kind === 'container' ? ['--force'] : []), name]);
  report.cleanup.push({ kind, name });
}
async function start(name, command = []) {
  containers.push(name);
  await save();
  await docker([
    'run',
    '--detach',
    '--name',
    name,
    '--label',
    label + '=' + id,
    '--publish',
    '127.0.0.1::4400',
    '--mount',
    `type=volume,source=${volume},target=/data`,
    image,
    ...command,
  ]);
  const value = await inspect('container', name);
  assert.equal(value.Config.User, 'node');
  assert.equal(value.Mounts.find((mount) => mount.Destination === '/data')?.Name, volume);
  const address = await docker(['port', name, '4400/tcp']);
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  const origin = 'http://' + address;
  await expect
    .poll(
      async () => {
        try {
          return (await fetch(origin + '/api/health')).status;
        } catch {
          return 0;
        }
      },
      { timeout: 30_000 },
    )
    .toBe(200);
  assert.notEqual(await docker(['exec', name, 'id', '-u']), '0');
  return origin;
}
async function api(origin, path, method = 'GET', body) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      origin,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, value: await response.json() };
}
let browser;
try {
  log('Building the Node container.');
  await docker(['build', '--progress=plain', '--label', label + '=' + id, '--tag', image, '.']);
  report.imageId = (await inspect('image', image)).Id;
  await save();
  await docker(['volume', 'create', '--label', label + '=' + id, volume]);
  const first = 'brew-verification-' + id + '-first';
  const origin = await start(first);
  const caps = await api(origin, '/api/capabilities');
  assert.equal(caps.status, 200);
  assert.equal(caps.value.mode, 'node');
  assert.deepEqual(
    [caps.value.libraryTransfer.export, caps.value.libraryTransfer.import],
    [true, true],
  );
  const created = await api(origin, '/api/brew-configs', 'POST', {
    name: 'Docker persistence check',
    scheduleCron: '0 7 * * *',
    enabled: false,
    sections: [],
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  report.savedBrew = { id: created.value.id, name: created.value.name };
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [],
    external = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (/^https?:/.test(request.url()) && !request.url().startsWith(origin + '/'))
      external.push(request.url());
  });
  await page.goto(origin + '/settings/general');
  const dialog = page.getByRole('dialog', { name: 'General settings', exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Theme', { exact: true }).selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-resolved-theme', 'dark');
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Where Brew runs', exact: true })).toBeVisible();
  await expect(page.locator('[data-capability="fetch"]')).toContainText('Works here');
  await page.screenshot({ path: output + '/settings.png', fullPage: true });
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  await browser.close();
  browser = null;
  report.checks.push(
    'non-root production UI, real Node capabilities, private transfer and native preferences',
  );
  await docker(['stop', '--time', '10', first]);
  assert.equal(
    (await inspect('container', first)).State.ExitCode,
    0,
    'SIGTERM shuts down cleanly.',
  );
  const restored = await start('brew-verification-' + id + '-restored', ['npm', 'start']);
  const saved = await api(restored, '/api/brew-configs');
  assert.equal(saved.status, 200);
  assert(
    saved.value.some((brew) => brew.id === created.value.id && brew.name === created.value.name),
  );
  report.checks.push(
    'same SQLite library survives container replacement and npm start through the named volume',
  );
  for (const path of ['/app/.env', '/app/.npmrc', '/app/CODEX_HANDOFF_V2.md'])
    assert.equal(
      await docker([
        'exec',
        containers.at(-1),
        'node',
        '-e',
        `process.stdout.write(String(require('node:fs').existsSync(${JSON.stringify(path)})))`,
      ]),
      'false',
    );
  report.checks.push('private environment, npm credentials and handoff excluded from the image');
  report.passed = true;
} finally {
  await browser?.close();
  for (const name of containers) await removeOwned('container', name);
  await removeOwned('volume', volume);
  await removeOwned('image', image);
  await save();
}
log(JSON.stringify(report));
