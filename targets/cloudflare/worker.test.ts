import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createTestHarness } from 'wrangler';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { ProductEnv } from './test/product-worker.js';
import type { Capabilities } from '../../packages/core/src/types/capabilities.js';
import { defaultDelivery, newBrewSection } from '../../packages/core/src/composition-model.js';

const now = Date.parse('2026-11-27T12:00:00Z'),
  seconds = now / 1000;
const base = 'https://brew.example.test',
  issuer = 'https://brew-test.cloudflareaccess.com';
const pair = await generateKeyPair('RS256', { extractable: true });
const other = await generateKeyPair('RS256', { extractable: true });
const jwks = {
  keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'primary', alg: 'RS256', use: 'sig' }],
};
const token = (
  claims: Record<string, unknown> = {},
  key = pair.privateKey,
  header = { alg: 'RS256', kid: 'primary' },
) =>
  new SignJWT({
    sub: 'owner',
    iss: issuer,
    aud: 'owner-audience',
    exp: seconds + 3600,
    iat: seconds - 60,
    ...claims,
  })
    .setProtectedHeader(header)
    .sign(key);
const server = createTestHarness({
  workers: [
    {
      config: {
        name: 'brew-product-test',
        main: fileURLToPath(new URL('./test/product-worker.ts', import.meta.url)),
        compatibility_date: '2026-07-01',
        compatibility_flags: ['nodejs_compat'],
        workers_dev: false,
        rules: [{ type: 'CompiledWasm', globs: ['**/*.wasm', '**/wasm'], fallthrough: true }],
        assets: {
          directory: fileURLToPath(new URL('./test/assets', import.meta.url)),
          binding: 'ASSETS',
          run_worker_first: true,
          not_found_handling: 'single-page-application',
        },
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'product-test',
            database_id: '00000000-0000-0000-0000-000000000001',
            migrations_dir: fileURLToPath(
              new URL('../../packages/db/migrations/', import.meta.url),
            ),
          },
        ],
        r2_buckets: [{ binding: 'IMAGES', bucket_name: 'product-images-test' }],
        services: [
          { binding: 'UPSTREAM', service: 'brew-product-upstream' },
          { binding: 'PUBLIC_ASSETS', service: 'brew-product-public' },
        ],
        vars: {
          BREW_PUBLIC_URL: base,
          BREW_ACCESS_TEAM_DOMAIN: issuer,
          BREW_ACCESS_AUD: 'owner-audience',
          BREW_INBOUND_ADDRESS: 'brew@letters.example.test',
          BREW_MAX_FETCHES_PER_RUN: '40',
        },
      },
    },
    {
      config: {
        name: 'brew-product-upstream',
        main: fileURLToPath(new URL('./test/product-upstream.ts', import.meta.url)),
        compatibility_date: '2026-07-01',
        workers_dev: false,
        vars: { JWKS: JSON.stringify(jwks) },
      },
    },
    {
      config: {
        name: 'brew-product-public',
        main: fileURLToPath(new URL('./test/public-worker.ts', import.meta.url)),
        compatibility_date: '2026-07-01',
        workers_dev: false,
        assets: {
          directory: fileURLToPath(new URL('./test/public-assets', import.meta.url)),
          binding: 'ASSETS',
          run_worker_first: true,
        },
      },
    },
  ],
});
const worker = server.getWorker<ProductEnv>('brew-product-test');
let env: ProductEnv, owner: string;
beforeAll(async () => {
  await server.listen();
  await worker.applyD1Migrations('DB');
  env = await worker.getEnv();
  owner = await token();
}, 30_000);
afterAll(async () => {
  await server.close();
});
beforeEach(async () => {
  await worker.fetch(`${base}/__review/ai-config`, {
    method: 'POST',
    body: JSON.stringify({ mode: 'off' }),
  });
  await worker.fetch(`${base}/__review/mail-config`, {
    method: 'POST',
    body: JSON.stringify({ mode: 'off' }),
  });
  await env.DB.batch(
    [
      'DELETE FROM feeds',
      'DELETE FROM rules',
      'DELETE FROM brew_configs',
      'DELETE FROM brew_schedule_captures',
      'DELETE FROM settings',
      'DELETE FROM inbound_addresses',
      'DELETE FROM reader_sessions',
      'DELETE FROM reader_access',
      'DELETE FROM api_tokens',
      'DELETE FROM agent_actions',
    ].map((sql) => env.DB.prepare(sql)),
  );
  await env.UPSTREAM.fetch('https://source.test/__review/reset');
});
function request(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  credential: string | null = owner,
) {
  const headers = new Headers(init.headers);
  if (headers.has('host')) headers.set('x-review-host', headers.get('host')!);
  if (credential) headers.set('cf-access-jwt-assertion', credential);
  return worker.fetch(`${base}${path}`, { ...init, headers: Object.fromEntries(headers) });
}
async function stats(): Promise<string[]> {
  return (await env.UPSTREAM.fetch('https://source.test/__review/stats')).json() as Promise<
    string[]
  >;
}
const mime = (id = 'native-product') =>
  `From: Publisher <publisher@example.test>\r\nSubject: Native product letter\r\nMessage-ID: <${id}@example.test>\r\nContent-Type: text/html\r\n\r\n<p>Clean product letter.</p><script>unsafe()</script>`;

it('protects real owner HTML/assets and APIs before D1 writes; cookie/email headers do not substitute for a signed assertion', async () => {
  for (const path of ['/', '/owner.css', '/api/capabilities', '/settings/apps.json', '/llms.txt']) {
    const response = await request(
      path,
      {
        headers: {
          cookie: `CF_Authorization=${owner}`,
          'cf-access-authenticated-user-email': 'owner@example.test',
        },
      },
      null,
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.text()).not.toContain('Private Brew shell');
  }
  expect(await env.DB.prepare('SELECT count(*) AS n FROM settings').first()).toEqual({ n: 0 });
  expect(await stats()).toEqual([]);
  const [html, css] = await Promise.all([request('/'), request('/owner.css')]);
  expect(html.status, await html.clone().text()).toBe(200);
  expect(await html.text()).toContain('Private Brew shell');
  expect(css.status).toBe(200);
  const page = await request('/settings/apps', {
    headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate' },
  });
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('Private Brew shell');
  expect((await stats()).filter((path) => path === '/cdn-cgi/access/certs')).toHaveLength(1);
  expect(await env.DB.prepare('SELECT count(*) AS n FROM settings').first()).toEqual({ n: 0 });
});

it.each([
  ['wrong issuer', { iss: 'https://attacker.cloudflareaccess.com' }],
  ['wrong audience', { aud: 'different-application' }],
  ['expired', { exp: seconds }],
  ['not active', { nbf: seconds + 1 }],
  ['future issue time', { iat: seconds + 1 }],
  ['missing expiration', { exp: undefined }],
  ['malformed expiration', { exp: 'future' }],
])('rejects a genuinely signed Access JWT with %s', async (_name, claims) => {
  const credential = await token(claims);
  const response = await request('/api/capabilities', {}, credential);
  expect(response.status).toBe(401);
  expect(await response.text()).not.toContain(credential);
  expect(await env.DB.prepare('SELECT count(*) AS n FROM settings').first()).toEqual({ n: 0 });
});

it('rejects wrong signatures, unknown keys, unsigned/algorithm-confused and oversized assertions', async () => {
  const claims = Buffer.from(
    JSON.stringify({ iss: issuer, aud: 'owner-audience', exp: seconds + 3600 }),
  ).toString('base64url');
  for (const value of [
    await token({}, other.privateKey),
    await token({}, pair.privateKey, { alg: 'RS256', kid: 'unknown' }),
    `${Buffer.from('{"alg":"none","kid":"primary"}').toString('base64url')}.${claims}.invalid`,
    'a'.repeat(17000),
  ]) {
    expect((await request('/api/capabilities', {}, value)).status).toBe(401);
  }
  expect((await stats()).length).toBeLessThanOrEqual(1);
});

it('serves canonical private REST/twins/HEAD and real capabilities, while unknown APIs never fall back to the SPA', async () => {
  await worker.scheduled({ scheduledTime: new Date(now) });
  const response = await request('/api/capabilities');
  expect(response.status).toBe(200);
  const capabilities = (await response.json()) as Capabilities;
  expect(capabilities).toMatchObject({
    mode: 'cloudflare',
    inboundMail: 'cloudflare-email',
    emailDelivery: null,
    readerApi: false,
    mcp: 'http',
    agentAccess: true,
    publicCopy: false,
    limits: { maxFetchesPerRun: 40 },
  });
  const twin = await request('/settings/apps.json');
  expect(twin.status).toBe(200);
  expect(await twin.text()).not.toContain('Private Brew shell');
  const head = await request('/settings/apps.json', { method: 'HEAD' });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe('');
  expect(head.headers.get('cache-control')).toBe('private, no-store');
  expect(head.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  for (const section of ['general', 'reading', 'newsletters', 'data']) {
    const response = await request(`/settings/${section}.json?agent=1`);
    expect(response.status, section).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toMatchObject({
      state: { section },
      url: `${base}/settings/${section}?agent=1`,
    });
  }
  const missing = await request('/api/unknown');
  expect(missing.status).toBe(404);
  expect(await missing.text()).not.toContain('Private Brew shell');
  expect(
    (
      await worker.fetch('https://attacker.test/api/capabilities', {
        headers: { 'cf-access-jwt-assertion': owner },
      })
    ).status,
  ).toBe(421);
  expect((await request('/api/capabilities', { headers: { host: 'attacker.test' } })).status).toBe(
    421,
  );
});

it('requires same-origin owner changes and keeps shared scoped-token isolation behind Access', async () => {
  const origins: Array<Record<string, string>> = [
    {},
    { origin: 'https://attacker.test' },
    { origin: base, 'sec-fetch-site': 'cross-site' },
  ];
  for (const headers of origins) {
    expect(
      (
        await request('/api/reader-access', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: '{"username":"owner"}',
        })
      ).status,
    ).toBe(403);
  }
  expect(await env.DB.prepare('SELECT count(*) AS n FROM reader_access').first()).toEqual({ n: 0 });
  expect(
    (await request('/api/capabilities', { headers: { authorization: 'Bearer brew_r_private' } }))
      .status,
  ).toBe(403);
});

it('keeps authenticated saved metadata and HEAD reads pure on a database that has not bootstrapped background state', async () => {
  await request('/');
  const queries = ['settings', 'inbound_addresses', 'feeds', 'articles', 'agent_actions'].map(
    (table) => env.DB.prepare(`SELECT * FROM ${table} ORDER BY rowid`),
  );
  const before = (await env.DB.batch(queries)).map((result) => result.results);
  const network = await stats();
  for (const path of [
    '/settings/apps.json',
    '/settings/agents.json',
    '/feeds.json',
    '/api/capabilities',
  ]) {
    const read = await request(path);
    expect(read.status).toBe(200);
    expect(await read.text()).not.toContain(owner);
    const head = await request(path, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  }
  expect((await env.DB.batch(queries)).map((result) => result.results)).toEqual(before);
  expect(await stats()).toEqual(network);
});

it('keeps Reader and MCP on their real credentials without accepting Access as their app password', async () => {
  const configured = await request('/api/reader-access', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: '{"username":"owner"}',
  });
  expect(configured.status).toBe(200);
  const credentials = (await configured.json()) as { username: string; password: string };
  const login = await request(
    '/api/greader/accounts/ClientLogin',
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        Email: credentials.username,
        Passwd: credentials.password,
      }).toString(),
    },
    null,
  );
  expect(login.status).toBe(200);
  const auth = (await login.text()).match(/^Auth=(.+)$/m)![1]!;
  const subscriptions = await request(
    '/api/greader/reader/api/0/subscription/list?output=json',
    { headers: { authorization: `GoogleLogin auth=${auth}` } },
    null,
  );
  expect(subscriptions.status).toBe(200);
  expect((await request('/api/greader/reader/api/0/subscription/list?output=json')).status).toBe(
    401,
  );
  const mcp = await request(
    '/mcp',
    {
      method: 'POST',
      headers: { authorization: 'Bearer brew_r_missing', 'content-type': 'application/json' },
      body: '{}',
    },
    null,
  );
  expect([401, 403]).toContain(mcp.status);
  expect(await mcp.text()).not.toContain('Cloudflare Access');
  expect((await request('/api/capabilities')).status).toBe(200);
}, 15_000);

it('keeps independent published static artifacts public and read-only without forwarding owner credentials or queries', async () => {
  const response = await request('/share/issue.json?private=secret', {
    headers: { authorization: 'Bearer private', cookie: 'private=secret' },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ title: 'Published static Brew', items: [] });
  expect(response.headers.get('cache-control')).toBe('public, max-age=60');
  expect((await request('/share/issue.json', {}, null)).status).toBe(200);
  expect((await request('/share/issue.json', { method: 'POST' }, null)).status).toBe(405);
  expect((await request('/share/missing.json', {}, null)).status).toBe(404);
  expect(await env.DB.prepare('SELECT count(*) AS n FROM settings').first()).toEqual({ n: 0 });
});

it('uses the actual R2 image cache through the authenticated product API', async () => {
  const path = '/api/img?src=' + encodeURIComponent('https://source.test/image.png');
  for (let index = 0; index < 2; index++) {
    const response = await request(path);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));
  }
  expect((await stats()).filter((path) => path === '/image.png')).toHaveLength(1);
  expect((await env.IMAGES.list()).objects.length).toBeGreaterThan(0);
});

it('polls 200 feeds through the product scheduler within shared native D1 and external allowances', async () => {
  await env.DB.batch(
    Array.from({ length: 200 }, (_, index) =>
      env.DB.prepare("INSERT INTO feeds(url,title) VALUES(?,'Pending')").bind(
        `https://source.test/feed/${index}`,
      ),
    ),
  );
  const seen: string[] = [];
  for (let index = 0; index < 50 && seen.length < 200; index++) {
    await env.UPSTREAM.fetch('https://source.test/__review/reset');
    await worker.scheduled({ cron: '* * * * *', scheduledTime: new Date(now + index * 60_000) });
    const calls = await stats();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.length).toBeLessThanOrEqual(40);
    seen.push(...calls);
    const usage = await env.DB.prepare(
      "SELECT value FROM settings WHERE key='review:cron:queries'",
    ).first<{ value: string }>();
    expect(Number(usage!.value)).toBeLessThanOrEqual(50);
  }
  expect(seen).toEqual(Array.from({ length: 200 }, (_, index) => `/feed/${index}`));
  expect(await env.DB.prepare('SELECT count(*) AS n FROM articles').first()).toEqual({ n: 200 });
  expect(await env.DB.prepare('SELECT count(*) AS n FROM feed_poll_leases').first()).toEqual({
    n: 0,
  });
  expect(
    await env.DB.prepare('SELECT count(*) AS n FROM feeds WHERE last_status=200').first(),
  ).toEqual({ n: 200 });
}, 30_000);

it('receives a real Email Routing envelope, deduplicates it and serves the cleaned letter in Newsletters', async () => {
  await worker.email({
    from: 'bounce@sender.example.test',
    to: 'brew@letters.example.test',
    raw: mime(),
  });
  await worker.email({
    from: 'bounce@sender.example.test',
    to: 'brew@letters.example.test',
    raw: mime(),
  });
  const row = await env.DB.prepare('SELECT id,feed_id,content_html FROM articles').first<{
    id: number;
    feed_id: number;
    content_html: string;
  }>();
  expect(row!.content_html).toBe('<p>Clean product letter.</p>');
  expect(await env.DB.prepare('SELECT count(*) AS n FROM articles').first()).toEqual({ n: 1 });
  const letter = await request(`/api/newsletters/letters/${row!.id}`);
  expect(letter.status).toBe(200);
  expect(await letter.text()).toContain('Clean product letter.');
  const twin = await request(`/letters/${row!.feed_id}/${row!.id}.json`);
  expect(twin.status).toBe(200);
});

it('leaves the imported library unchanged during its Undo window before cron initialization or work begins', async () => {
  const response = await worker.fetch(base + '/__review/archive-quiet');
  expect(response.status).toBe(200);
  const result = (await response.json()) as { queries: number; before: unknown; after: unknown };
  expect(result.queries).toBe(1);
  expect(result.after).toEqual(result.before);
});

it('ingests 120 articles in six native D1 calls including identity admission, then runs a bulk feed through the actual product scheduler', async () => {
  await env.DB.prepare(
    "INSERT INTO feeds(id,url,title) VALUES(1,'https://source.test/quiet','Batch fixture')",
  ).run();
  const response = await worker.fetch(`${base}/__review/ingest-batch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(
      Array.from({ length: 120 }, (_, id) => ({
        guid: `new-${id}`,
        url: `https://one.test/new/${id}`,
        title: `New story ${id}`,
        author: null,
        summaryHtml: null,
        contentHtml: '<p>Clean story.</p><script>unsafe()</script>',
        publishedAt: new Date(now).toISOString(),
      })),
    ),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    inserted: 120,
    calls: { first: 1, all: 0, run: 0, batch: 5 },
  });
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS count FROM articles WHERE feed_id=1 AND content_html='<p>Clean story.</p>' AND hidden=0",
    ).first(),
  ).toEqual({ count: 120 });
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO feeds(id,url,title) VALUES(2,'https://source.test/bulk','Bulk feed')",
    ),
    env.DB.prepare(`INSERT INTO rules(name,match_type,scope_json,conditions_json,actions_json)
      VALUES('Nonmatching batch rule','all','{}','[{"field":"title","operator":"contains","value":"no match here"}]','[{"type":"star"}]')`),
  ]);
  await worker.scheduled({ scheduledTime: new Date(now) });
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS count FROM articles WHERE feed_id=2 AND content_html='<p>Keep this.</p>' AND hidden=0",
    ).first(),
  ).toEqual({ count: 120 });
  expect(await env.DB.prepare('SELECT count(*) AS count FROM rule_logs').first()).toEqual({
    count: 0,
  });
  expect((await stats()).sort()).toEqual(['/bulk', '/quiet']);
});

it('commits a matching rule with many tag actions in two native D1 write calls', async () => {
  const actions = [
    ...Array.from({ length: 24 }, (_, id) => ({ type: 'add_tag', tag: `Native ${id}` })),
    { type: 'remove_tag', tag: 'Native 0' },
    { type: 'star' },
    { type: 'mark_read' },
  ];
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO feeds(id,url,title) VALUES(1,'https://source.test/quiet','Batch fixture')",
    ),
    env.DB.prepare(
      `INSERT INTO rules(name,match_type,scope_json,conditions_json,actions_json)
      VALUES('Native local rule','all','{}','[]',?)`,
    ).bind(JSON.stringify(actions)),
  ]);
  const response = await worker.fetch(`${base}/__review/ingest-batch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify([
      {
        guid: 'native-effects',
        url: 'https://one.test/native-effects',
        title: 'Native effects',
        author: null,
        summaryHtml: null,
        contentHtml: '<p>Native rule.</p>',
        publishedAt: new Date(now).toISOString(),
      },
    ]),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    inserted: 1,
    calls: { first: 1, all: 0, run: 0, batch: 8 },
  });
  expect(await env.DB.prepare('SELECT starred_at,read_at FROM articles').first()).toEqual({
    starred_at: now,
    read_at: now,
  });
  expect(await env.DB.prepare('SELECT count(*) AS n FROM article_tags').first()).toEqual({ n: 23 });
  const result = await env.DB.prepare('SELECT actions_taken_json FROM rule_logs').first<{
    actions_taken_json: string;
  }>();
  expect(JSON.parse(result!.actions_taken_json)).toEqual(
    actions.map(({ type }) => ({ type, ok: true })),
  );
});

it('continues bounded newsletter retention across real scheduled invocations while still polling RSS', async () => {
  await env.DB.batch([
    env.DB.prepare(`WITH RECURSIVE numbers(id) AS
      (SELECT 1 UNION ALL SELECT id+1 FROM numbers WHERE id<501)
      INSERT INTO feeds(id,url,title,kind,retention_days)
      SELECT id,'mailto:sender'||id||'@example.test','Sender','newsletter',7 FROM numbers`),
    env.DB.prepare(`INSERT INTO articles(id,feed_id,guid,title,url,published_at,raw_html,hash)
      SELECT id,id,'letter-'||id,'Expired letter','/a/'||id,0,'Original','letter-hash-'||id FROM feeds`),
    env.DB.prepare(
      "INSERT INTO feeds(id,url,title) VALUES(502,'https://source.test/feed/502','Pending')",
    ),
  ]);
  await worker.scheduled({ cron: '* * * * *', scheduledTime: new Date(now) });
  expect(
    await env.DB.prepare(
      'SELECT count(*) AS count FROM articles WHERE raw_html IS NOT NULL',
    ).first(),
  ).toEqual({ count: 1 });
  expect(
    await env.DB.prepare('SELECT count(*) AS count FROM articles WHERE feed_id=502').first(),
  ).toEqual({ count: 1 });
  expect(await stats()).toHaveLength(1);
  await worker.scheduled({ cron: '* * * * *', scheduledTime: new Date(now + 60_000) });
  expect(
    await env.DB.prepare(
      'SELECT count(*) AS count FROM articles WHERE raw_html IS NOT NULL',
    ).first(),
  ).toEqual({ count: 0 });
  expect(
    await env.DB.prepare('SELECT count(*) AS count FROM articles WHERE feed_id=502').first(),
  ).toEqual({ count: 1 });
  expect(
    await env.DB.prepare(
      "SELECT key FROM settings WHERE key='maintenance:newsletter-retention:page'",
    ).first(),
  ).toBeNull();
});

it('continues a long rule across product cron invocations without fetching again or replaying its external effects', async () => {
  const actions = [
    ...Array.from({ length: 24 }, (_, id) => ({ type: 'add_tag', tag: `Durable ${id}` })),
    { type: 'webhook', url: 'https://source.test/webhook' },
    { type: 'star' },
    { type: 'notify' },
  ];
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO feeds(id,url,title) VALUES(1,'https://source.test/durable','Durable feed')",
    ),
    env.DB.prepare(
      "INSERT INTO rules(name,match_type,scope_json,conditions_json,actions_json) VALUES('Durable rule','all','{}','[]',?)",
    ).bind(JSON.stringify(actions)),
  ]);
  await worker.scheduled({ scheduledTime: new Date(now) });
  expect(await env.DB.prepare('SELECT count(*) AS n FROM ingest_jobs').first()).toEqual({ n: 1 });
  const initialTags = await env.DB.prepare('SELECT count(*) AS n FROM article_tags').first<{
    n: number;
  }>();
  expect(initialTags!.n).toBeGreaterThan(0);
  expect(initialTags!.n).toBeLessThan(24);
  expect(await env.DB.prepare('SELECT starred_at FROM articles').first()).toEqual({
    starred_at: null,
  });
  expect(await env.DB.prepare('SELECT count(*) AS n FROM rule_logs').first()).toEqual({ n: 0 });
  for (let invocation = 0; invocation < 3; invocation++)
    await worker.scheduled({ scheduledTime: new Date(now) });
  expect(await env.DB.prepare('SELECT count(*) AS n FROM ingest_jobs').first()).toEqual({ n: 0 });
  expect(await env.DB.prepare('SELECT count(*) AS n FROM article_tags').first()).toEqual({ n: 24 });
  expect(await env.DB.prepare('SELECT starred_at FROM articles').first()).toEqual({
    starred_at: now,
  });
  const logs = await env.DB.prepare('SELECT actions_taken_json FROM rule_logs').all<{
    actions_taken_json: string;
  }>();
  expect(logs.results).toHaveLength(1);
  expect(JSON.parse(logs.results[0]!.actions_taken_json)).toEqual(
    actions.map(({ type }) => ({ type, ok: true })),
  );
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM instance_events WHERE type='notification'",
    ).first(),
  ).toEqual({ n: 1 });
  expect(await stats()).toEqual(['/durable', '/webhook']);
});

it('keeps polling due feeds while a long rule job consumes its reserved share', async () => {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO feeds(id,url,title) VALUES(1,'https://source.test/backlog','Backlog')",
    ),
    env.DB.prepare(
      "INSERT INTO rules(name,match_type,scope_json,conditions_json,actions_json) VALUES('Long backlog','all','{}','[]',?)",
    ).bind(
      JSON.stringify(
        Array.from({ length: 120 }, (_, id) => ({ type: 'add_tag', tag: `Backlog ${id}` })),
      ),
    ),
  ]);
  await worker.scheduled({ scheduledTime: new Date(now) });
  const first = await env.DB.prepare('SELECT count(*) AS n FROM article_tags').first<{
    n: number;
  }>();
  expect(first!.n).toBeGreaterThan(0);
  await env.DB.prepare(
    "INSERT INTO feeds(id,url,title) VALUES(2,'https://source.test/fresh','Fresh')",
  ).run();
  await worker.scheduled({ scheduledTime: new Date(now) });
  expect(
    await env.DB.prepare('SELECT last_status,last_fetched_at FROM feeds WHERE id=2').first(),
  ).toEqual({ last_status: 200, last_fetched_at: now });
  const progressed = await env.DB.prepare(
    'SELECT count(*) AS n FROM article_tags t JOIN articles a ON a.id=t.article_id WHERE a.feed_id=1',
  ).first<{
    n: number;
  }>();
  expect(progressed!.n).toBeGreaterThan(first!.n);
  expect(progressed!.n).toBeLessThan(120);
  expect(await env.DB.prepare('SELECT count(*) AS n FROM ingest_jobs').first()).toEqual({ n: 2 });
  expect(
    await env.DB.prepare(
      'SELECT count(*) AS n FROM ingest_jobs WHERE runner IS NOT NULL OR expires_at!=0',
    ).first(),
  ).toEqual({ n: 0 });
  const usage = await env.DB.prepare(
    "SELECT value FROM settings WHERE key='review:cron:queries'",
  ).first<{ value: string }>();
  expect(Number(usage!.value)).toBeLessThanOrEqual(50);
  expect(await stats()).toEqual(['/backlog', '/fresh']);
});

it('accepts a queued Email Routing letter and completes its long rule on a later cron without redelivery', async () => {
  const actions = [
    ...Array.from({ length: 24 }, (_, id) => ({ type: 'add_tag', tag: `Mail ${id}` })),
    { type: 'star' },
  ];
  await env.DB.prepare(
    "INSERT INTO rules(name,match_type,scope_json,conditions_json,actions_json) VALUES('Queued mail','all','{}','[]',?)",
  )
    .bind(JSON.stringify(actions))
    .run();
  await worker.email({
    from: 'bounce@sender.example.test',
    to: 'brew@letters.example.test',
    raw: mime(),
  });
  const continued = await worker.fetch(`${base}/__review/resume-mail`);
  expect(continued.status).toBe(200);
  expect(await continued.json()).toMatchObject({
    before: { jobs: 1, starred: 0, timestamps: [{ starred_at: null }] },
    after: { jobs: 0, articles: 1, starred: 1, logs: 1, timestamps: [{ starred_at: now }] },
  });
});

it.each([1, 30])(
  'restores %i pending articles through the real owner deletion and Undo API, then resumes cron processing',
  async (count) => {
    const response = await request('/__review/queued-undo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count }),
    });
    expect(response.status).toBe(200);
    const report = (await response.json()) as {
      inserted: number;
      removed: number;
      restored: number;
      deleted: { jobs: number };
      recovered: { members: number; lease: { runner: string | null; expires_at: number } };
      after: { starred: number; logs: number };
    };
    expect(report).toMatchObject({
      inserted: 200,
      removed: 200,
      restored: 200,
      deleted: { jobs: 0 },
      recovered: { members: count, lease: { runner: null, expires_at: 0 } },
    });
    expect(report.after.starred).toBeGreaterThan(0);
    expect(report.after.logs).toBe(report.after.starred);
  },
);

it('sends a small captured RSS Brew before its first due poll within discovery admission', async () => {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO feeds(id,url,title,last_fetched_at) VALUES(1,'https://source.test/existing','Existing',?)",
    ).bind(now),
    env.DB.prepare(
      "INSERT INTO articles(feed_id,guid,hash,url,title,content_html,published_at) VALUES(1,'small','small','https://source.test/small','Small story','<p>Small body.</p>',?)",
    ).bind(now - 1000),
    env.DB.prepare("INSERT INTO feeds(url,title) VALUES('https://source.test/fresh','Due')"),
    env.DB.prepare(
      `INSERT INTO brew_configs(name,enabled,composition_version,timezone,schedule_json,sections_json,delivery_json)
      VALUES('Small due Brew',1,2,'UTC','{"kind":"daily","time":"12:00"}',?,?)`,
    ).bind(
      JSON.stringify([
        { ...newBrewSection('small'), onlyUnread: false, sources: [{ kind: 'feed', id: 1 }] },
      ]),
      JSON.stringify({ ...defaultDelivery(), webhook: { url: 'https://source.test/webhook' } }),
    ),
  ]);
  await worker.scheduled({ scheduledTime: new Date(now) });
  expect(await stats()).toEqual(['/webhook', '/fresh']);
  expect(
    Number(
      (await env.DB.prepare("SELECT value FROM settings WHERE key='review:cron:queries'").first<{
        value: string;
      }>())!.value,
    ),
  ).toBeLessThanOrEqual(50);
  expect(await env.DB.prepare('SELECT count(*) AS n FROM brew_schedule_jobs').first()).toEqual({
    n: 0,
  });
});

it('freezes and delivers a scheduled composition before polling, and never sends its claimed minute twice', async () => {
  await env.DB.prepare(
    `WITH RECURSIVE numbers(id) AS
    (SELECT 1 UNION ALL SELECT id+1 FROM numbers WHERE id<100)
    INSERT INTO brew_configs(name,composition_version,schedule_json)
    SELECT 'Later '||id,2,'{"kind":"daily","time":"23:00"}' FROM numbers`,
  ).run();
  await env.DB.prepare(
    "INSERT INTO feeds(id,url,title,last_fetched_at) VALUES(1,'https://source.test/existing','Existing',?)",
  )
    .bind(now)
    .run();
  await env.DB.prepare(
    "INSERT INTO articles(feed_id,guid,hash,url,title,content_html,published_at) VALUES(1,'story','story','https://source.test/story','Scheduled story','<p>Existing story.</p>',?)",
  )
    .bind(now - 60_000)
    .run();
  const created = await request('/api/brew-configs/composition', {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Scheduled product',
      enabled: true,
      timezone: 'UTC',
      schedule: { kind: 'daily', time: '12:00' },
      delivery: { ...defaultDelivery(), webhook: { url: 'https://source.test/webhook' } },
      sections: [
        { ...newBrewSection('stories'), sources: [{ kind: 'feed', id: 1 }], onlyUnread: false },
      ],
    }),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const config = (await created.json()) as { id: number };
  await env.DB.prepare(
    "INSERT INTO feeds(url,title) VALUES('https://source.test/fresh','Due source')",
  ).run();
  await env.UPSTREAM.fetch('https://source.test/__review/reset');
  const discovery = (await (await worker.fetch(`${base}/__review/discover-and-poll`)).json()) as {
    invocations: number;
    maxQueries: number;
  };
  expect(discovery.invocations).toBeGreaterThan(1);
  expect(discovery.invocations).toBeLessThan(24);
  expect(discovery.maxQueries).toBeLessThanOrEqual(50);
  expect(await stats()).toEqual(['/webhook', '/fresh']);
  const frozen = await env.DB.prepare('SELECT id FROM brews WHERE brew_config_id=?')
    .bind(config.id)
    .first<{ id: number }>();
  const issue = await request(`/api/brews/${frozen!.id}`);
  expect(issue.status).toBe(200);
  expect(await issue.text()).toContain('Scheduled story');
  const delivered = await request(`/api/brews/${frozen!.id}/delivery`);
  expect(delivered.status).toBe(200);
  expect(await delivered.json()).toMatchObject({ results: { webhook: { status: 'sent' } } });
  await worker.scheduled({ cron: '* * * * *', scheduledTime: new Date(now) });
  expect(await stats()).toEqual(['/webhook', '/fresh']);
  expect(
    await env.DB.prepare('SELECT count(*) AS n FROM brews WHERE brew_config_id=?')
      .bind(config.id)
      .first(),
  ).toEqual({ n: 1 });
});

it('restricts bounded Brew history maintenance to cron and continues across genuine scheduled invocations', async () => {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO brew_configs(id,name,enabled,composition_version) VALUES(1,'Paused archive',0,2)",
    ),
    env.DB.prepare(`WITH RECURSIVE numbers(id) AS
      (SELECT 1 UNION ALL SELECT id+1 FROM numbers WHERE id<501)
      INSERT INTO brews(brew_config_id,issue_number,generated_at,payload_json)
      SELECT 1,id,0,'{"configName":"Old","sections":[]}' FROM numbers`),
  ]);
  expect((await request('/api/brew-configs')).status).toBe(200);
  await worker.email({
    from: 'bounce@example.test',
    to: 'brew@letters.example.test',
    raw: mime('history-scope'),
  });
  expect(await env.DB.prepare('SELECT count(*) AS count FROM brews').first()).toEqual({
    count: 501,
  });
  await worker.scheduled({ scheduledTime: new Date(now) });
  expect(await env.DB.prepare('SELECT count(*) AS count FROM brews').first()).toEqual({ count: 1 });
  await worker.scheduled({ scheduledTime: new Date(now + 60_000) });
  expect(await env.DB.prepare('SELECT count(*) AS count FROM brews').first()).toEqual({ count: 0 });
  expect(
    await env.DB.prepare("SELECT value FROM settings WHERE key='brew_issue_number_1'").first(),
  ).toEqual({ value: '501' });
});

it('resumes more than fifty source reads across genuine product cron invocations after the due minute', async () => {
  const sections = Array.from({ length: 64 }, (_, index) => ({
    ...newBrewSection(`section-${index}`),
    sources: [{ kind: 'feed', id: 999 }],
  }));
  await env.DB.prepare(
    `INSERT INTO brew_configs(name,enabled,composition_version,timezone,schedule_json,sections_json,delivery_json)
    VALUES('Many source checkpoints',1,2,'UTC','{"kind":"daily","time":"12:00"}',?,?)`,
  )
    .bind(JSON.stringify(sections), JSON.stringify(defaultDelivery()))
    .run();
  let invocations = 0,
    total = 0;
  for (; invocations < 30; invocations++) {
    await worker.scheduled({
      cron: invocations ? 'review:advance' : '* * * * *',
      scheduledTime: new Date(now + (invocations ? 60_000 : 0)),
    });
    const row = await env.DB.prepare(
      `SELECT
      (SELECT count(*) FROM brew_schedule_jobs) AS pending,
      (SELECT count(*) FROM brew_schedule_jobs WHERE runner IS NOT NULL OR expires_at!=0) AS leased,
      (SELECT value FROM settings WHERE key='review:cron:queries') AS queries`,
    ).first<{ pending: number; leased: number; queries: string }>();
    expect(Number(row!.queries)).toBeLessThanOrEqual(50);
    expect(row!.leased).toBe(0);
    total += Number(row!.queries);
    if (!row!.pending) break;
  }
  expect(invocations).toBeGreaterThan(2);
  expect(invocations).toBeLessThan(30);
  expect(total).toBeGreaterThan(50);
  const issues = await env.DB.prepare('SELECT generated_at,payload_json,sent_json FROM brews').all<{
    generated_at: number;
    payload_json: string;
    sent_json: string;
  }>();
  expect(issues.results).toHaveLength(1);
  expect(issues.results[0]!.generated_at).toBe(now);
  expect(JSON.parse(issues.results[0]!.payload_json).sections).toHaveLength(64);
  expect(JSON.parse(issues.results[0]!.sent_json)).toMatchObject({
    email: { status: 'disabled' },
    webhook: { status: 'disabled' },
  });
}, 30_000);

it('drains a queued due minute with one send per frozen Brew while polling and ingestion retain capacity', async () => {
  const sections = [{ ...newBrewSection('note', 'note'), note: 'Captured note.' }];
  await env.DB.batch(
    Array.from({ length: 16 }, (_, index) =>
      env.DB.prepare(
        `INSERT INTO brew_configs(name,enabled,composition_version,timezone,schedule_json,sections_json,delivery_json)
    VALUES(?,1,2,'UTC','{"kind":"daily","time":"12:00"}',?,?)`,
      ).bind(
        `Captured ${index}`,
        JSON.stringify(sections),
        JSON.stringify({ ...defaultDelivery(), webhook: { url: 'https://source.test/webhook' } }),
      ),
    ),
  );
  await env.DB.prepare(
    "INSERT INTO feeds(url,title,fetch_interval_minutes) VALUES('https://source.test/during-queue','Due alongside Brews',1440)",
  ).run();
  await worker.scheduled({ scheduledTime: new Date(now) });
  expect((await stats()).slice(0, 2)).toEqual(['/webhook', '/during-queue']);
  expect(await env.DB.prepare('SELECT last_status FROM feeds').first()).toEqual({
    last_status: 200,
  });
  expect(
    (await env.DB.prepare('SELECT count(*) AS n FROM brew_schedule_jobs').first<{ n: number }>())!
      .n,
  ).toBeGreaterThan(0);
  await env.DB.prepare(
    "UPDATE brew_configs SET enabled=0,name='Changed after capture',sections_json='[]'",
  ).run();
  let invocations = 0;
  for (; invocations < 30; invocations++) {
    await worker.scheduled({ cron: 'review:advance', scheduledTime: new Date(now + 60_000) });
    const row = await env.DB.prepare(
      `SELECT (SELECT count(*) FROM brew_schedule_jobs) AS pending,
      (SELECT value FROM settings WHERE key='review:cron:queries') AS queries`,
    ).first<{ pending: number; queries: string }>();
    expect(Number(row!.queries)).toBeLessThanOrEqual(50);
    if (!row!.pending) break;
  }
  expect(invocations).toBeGreaterThan(1);
  expect(invocations).toBeLessThan(30);
  const deliveries = (await (
    await env.UPSTREAM.fetch('https://source.test/__review/deliveries')
  ).json()) as { key: string; body: string }[];
  expect(deliveries).toHaveLength(16);
  expect(new Set(deliveries.map((item) => item.key)).size).toBe(16);
  expect(deliveries.every((item) => JSON.parse(item.body).configName.startsWith('Captured '))).toBe(
    true,
  );
  expect(deliveries.every((item) => item.body.includes('Captured note.'))).toBe(true);
  expect(await env.DB.prepare('SELECT count(*) AS n FROM brews').first()).toEqual({ n: 16 });
  expect(
    await env.DB.prepare(
      'SELECT min(generated_at) AS first,max(generated_at) AS last FROM brews',
    ).first(),
  ).toEqual({ first: now, last: now });
  expect((await stats()).filter((path) => path === '/during-queue')).toHaveLength(1);
  expect(await env.DB.prepare('SELECT count(*) AS n FROM feed_poll_leases').first()).toEqual({
    n: 0,
  });
}, 30_000);

it('rejects ambiguous newsletter senders without creating a sender or storing letter content', async () => {
  await worker.email({
    from: 'bounce@example.test',
    to: 'brew@letters.example.test',
    raw: 'From: First <one@example.test>, Second <two@example.test>\r\nSender: one@example.test\r\nMessage-ID: <ambiguous@example.test>\r\nSubject: Ambiguous sender\r\n\r\nDo not admit this newsletter.',
  });
  expect(await env.DB.prepare('SELECT count(*) AS n FROM feeds').first()).toEqual({ n: 0 });
  expect(await env.DB.prepare('SELECT count(*) AS n FROM articles').first()).toEqual({ n: 0 });
});

it('rejects wrong recipients and revoked addresses without reactivating old environment configuration', async () => {
  await worker.scheduled({ scheduledTime: new Date(now) });
  await request('/api/capabilities');
  await worker.email({
    from: 'bounce@example.test',
    to: 'other@letters.example.test',
    raw: mime('other'),
  });
  expect(await env.DB.prepare('SELECT count(*) AS n FROM feeds').first()).toEqual({ n: 0 });
  await env.DB.prepare('UPDATE inbound_addresses SET active=0').run();
  await worker.email({
    from: 'bounce@example.test',
    to: 'brew@letters.example.test',
    raw: mime('revoked'),
  });
  expect(await env.DB.prepare('SELECT active FROM inbound_addresses').first()).toEqual({
    active: 0,
  });
  expect(await env.DB.prepare('SELECT count(*) AS n FROM articles').first()).toEqual({ n: 0 });
  expect(
    ((await (await request('/api/capabilities')).json()) as Capabilities).inboundMail,
  ).toBeNull();
});

it.each(['read', 'hash'])(
  'rejects address revocation during MIME %s before admitting article content',
  async (phase) => {
    await worker.scheduled({ scheduledTime: new Date(now) });
    await request('/api/capabilities');
    const response = await worker.fetch(`${base}/__review/revoke-during-${phase}`, {
      method: 'POST',
      body: mime(`race-${phase}`),
    });
    expect(await response.json()).toEqual({ rejected: 'This receiving address is not active.' });
    expect(await env.DB.prepare('SELECT count(*) AS n FROM articles').first()).toEqual({ n: 0 });
  },
);

it('exposes only generic health without owner admission and cannot turn it into a write', async () => {
  expect(await (await request('/api/health', {}, null)).json()).toEqual({ ok: true });
  expect((await request('/api/health', { method: 'POST' }, null)).status).toBe(405);
  expect(await env.DB.prepare('SELECT count(*) AS n FROM settings').first()).toEqual({ n: 0 });
});

it('pages a complete multi-megabyte captured source across real cron invocations after live deletion', async () => {
  await env.DB.prepare(
    "INSERT INTO feeds(id,url,title,last_fetched_at,fetch_interval_minutes) VALUES(1,'https://source.test/captured','Captured source',?,1440)",
  )
    .bind(now)
    .run();
  const body = `<p>${'x'.repeat(8192)}</p>`;
  await env.DB.batch(
    Array.from({ length: 600 }, (_, index) =>
      env.DB.prepare(
        'INSERT INTO articles(id,feed_id,guid,hash,url,title,content_html,published_at) VALUES(?,1,?,?,?,?,?,?)',
      ).bind(
        index + 1,
        String(index),
        String(index),
        `https://source.test/captured/${index}`,
        index % 2 ? 'Ignore' : `Keep ${index}`,
        body,
        now - index * 1000,
      ),
    ),
  );
  const sections = [
    {
      ...newBrewSection('captured'),
      onlyUnread: false,
      depth: 'title',
      maxItems: 3,
      sources: [{ kind: 'feed', id: 1 }],
      filter: {
        match: 'all',
        conditions: [{ field: 'title', operator: 'contains', value: 'Keep' }],
      },
    },
  ];
  await env.DB.prepare(
    `INSERT INTO brew_configs(name,enabled,composition_version,timezone,schedule_json,sections_json,delivery_json)
    VALUES('Large captured source',1,2,'UTC','{"kind":"daily","time":"12:00"}',?,?)`,
  )
    .bind(JSON.stringify(sections), JSON.stringify(defaultDelivery()))
    .run();
  let invocations = 0,
    reads = 0;
  for (; invocations < 40; invocations++) {
    await worker.scheduled({
      cron: invocations ? 'review:advance' : '* * * * *',
      scheduledTime: new Date(now + (invocations ? 60_000 : 0)),
    });
    const row = await env.DB.prepare(
      `SELECT
      (SELECT count(*) FROM brew_schedule_jobs) AS pending,
      (SELECT count(*) FROM brew_schedule_jobs WHERE runner IS NOT NULL OR expires_at!=0) AS leased,
      (SELECT max(length(CAST(state_json AS BLOB))) FROM brew_schedule_jobs) AS stateBytes,
      (SELECT sum(length(CAST(snapshot_json AS BLOB))) FROM brew_schedule_candidates) AS sourceBytes,
      (SELECT value FROM settings WHERE key='review:cron:queries') AS queries,
      (SELECT value FROM settings WHERE key='review:cron:candidate-pages') AS pages`,
    ).first<{
      pending: number;
      leased: number;
      stateBytes: number | null;
      sourceBytes: number | null;
      queries: string;
      pages: string;
    }>();
    const pages = JSON.parse(row!.pages) as { reads: number; maxRows: number; maxBytes: number };
    reads += pages.reads;
    expect(Number(row!.queries)).toBeLessThanOrEqual(50);
    expect(row!.leased).toBe(0);
    expect(row!.stateBytes ?? 0).toBeLessThan(65_536);
    expect(pages.maxRows).toBeLessThanOrEqual(4);
    expect(pages.maxBytes).toBeLessThan(65_536);
    if (invocations === 0) {
      expect(row!.sourceBytes).toBeGreaterThan(4_000_000);
      expect(pages.reads).toBeGreaterThan(0);
      await env.DB.prepare('DELETE FROM articles').run();
    }
    if (!row!.pending) break;
  }
  expect(invocations).toBeGreaterThan(2);
  expect(invocations).toBeLessThan(40);
  expect(reads).toBe(151);
  const issues = await env.DB.prepare('SELECT payload_json,generated_at FROM brews').all<{
    payload_json: string;
    generated_at: number;
  }>();
  expect(issues.results).toHaveLength(1);
  expect(issues.results[0]!.generated_at).toBe(now);
  const section = JSON.parse(issues.results[0]!.payload_json).sections[0];
  expect(section).toMatchObject({ eligibleItems: 600, matchingItems: 300 });
  expect(
    section.items.map((row: { id: number; title: string }) => ({ id: row.id, title: row.title })),
  ).toEqual([
    { id: 1, title: 'Keep 0' },
    { id: 3, title: 'Keep 2' },
    { id: 5, title: 'Keep 4' },
  ]);
  expect(
    await env.DB.prepare('SELECT count(*) AS n FROM brew_schedule_candidates').first(),
  ).toEqual({ n: 0 });
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM settings WHERE key LIKE 'brew_composed_%'",
    ).first(),
  ).toEqual({ n: 1 });
}, 30_000);

it('continues a complete multi-megabyte configuration snapshot after live edits with bounded native pages and polling', async () => {
  const big = JSON.stringify([{ ...newBrewSection('unused', 'note'), note: 'x'.repeat(65_536) }]);
  const small = JSON.stringify([{ ...newBrewSection('due', 'note'), note: 'Captured due note.' }]);
  await env.DB.batch(
    Array.from({ length: 80 }, (_, index) =>
      env.DB.prepare(
        `INSERT INTO brew_configs(id,name,enabled,composition_version,timezone,schedule_json,sections_json,delivery_json)
    VALUES(?, ?,1,2,'UTC',?,?,?)`,
      ).bind(
        index + 1,
        `Captured ${index}`,
        JSON.stringify({ kind: 'daily', time: index % 5 ? '23:00' : '12:00' }),
        index % 5 ? big : small,
        JSON.stringify(defaultDelivery()),
      ),
    ),
  );
  await env.DB.prepare(
    "INSERT INTO feeds(url,title,fetch_interval_minutes) VALUES('https://source.test/during-discovery','During discovery',1440)",
  ).run();
  let reads = 0,
    invocations = 0,
    captured = false;
  for (; invocations < 40; invocations++) {
    await worker.scheduled({
      cron: invocations ? 'review:advance' : '* * * * *',
      scheduledTime: new Date(now + (invocations ? 60_000 : 0)),
    });
    const row = await env.DB.prepare(
      `SELECT
      (SELECT count(*) FROM brew_schedule_jobs) AS jobs,
      (SELECT count(*) FROM brew_schedule_captures) AS captures,
      (SELECT sum(length(CAST(snapshot_json AS BLOB))) FROM brew_schedule_configs) AS bytes,
      (SELECT count(*) FROM brew_schedule_captures WHERE runner IS NOT NULL OR expires_at!=0) AS leased,
      (SELECT value FROM settings WHERE key='review:cron:config-pages') AS pages,
      (SELECT value FROM settings WHERE key='review:cron:queries') AS queries`,
    ).first<{
      jobs: number;
      captures: number;
      bytes: number | null;
      leased: number;
      pages: string;
      queries: string;
    }>();
    const pages = JSON.parse(row!.pages) as { reads: number; maxRows: number; maxBytes: number };
    reads += pages.reads;
    expect(pages.maxRows).toBeLessThanOrEqual(4);
    expect(pages.reads).toBeLessThanOrEqual(2);
    expect(pages.maxBytes).toBeLessThan(600_000);
    expect(row!.leased).toBe(0);
    expect(Number(row!.queries)).toBeLessThanOrEqual(50);
    if (!invocations) {
      expect(row!.bytes).toBeGreaterThan(4_000_000);
      expect(pages.reads).toBe(2);
      captured = true;
      await env.DB.prepare(
        "UPDATE brew_configs SET name='Changed after snapshot',enabled=0,sections_json='[]'",
      ).run();
    }
    if (!row!.captures && !row!.jobs) break;
  }
  expect(captured).toBe(true);
  expect(invocations).toBeGreaterThan(9);
  expect(invocations).toBeLessThan(40);
  expect(reads).toBeGreaterThanOrEqual(21);
  const issues = await env.DB.prepare(
    'SELECT generated_at,payload_json FROM brews ORDER BY brew_config_id',
  ).all<{ generated_at: number; payload_json: string }>();
  expect(issues.results).toHaveLength(16);
  expect(
    issues.results.every(
      (row) =>
        row.generated_at === now &&
        JSON.parse(row.payload_json).configName.startsWith('Captured ') &&
        row.payload_json.includes('Captured due note.'),
    ),
  ).toBe(true);
  expect(await env.DB.prepare('SELECT count(*) AS n FROM brew_schedule_configs').first()).toEqual({
    n: 0,
  });
  expect((await stats()).filter((path) => path === '/during-discovery')).toHaveLength(1);
}, 30_000);

const mailDraft = (delivery: Record<string, unknown> = {}) => ({
  name: 'Resend Worker',
  enabled: true,
  timezone: 'UTC',
  schedule: { kind: 'daily', time: '12:00' },
  delivery: { ...defaultDelivery(), email: { to: 'owner@example.test' }, ...delivery },
  sections: [
    { ...newBrewSection('mail', 'note'), note: 'A private **Worker note**. [Read](/all)' },
  ],
});
async function configureMail(mode = 'configured', limit = '40') {
  await worker.fetch(`${base}/__review/mail-config`, {
    method: 'POST',
    body: JSON.stringify({ mode, limit }),
  });
}
async function sentEmails() {
  return (await (await env.UPSTREAM.fetch('https://source.test/__review/emails')).json()) as {
    url: string;
    authorization: string;
    agent: string;
    key: string | null;
    assertion: string | null;
    body: { from: string; to: string[]; subject: string; html: string; text: string };
  }[];
}

it('keeps incomplete Resend setup unavailable and sends the actual unsaved preview through the native product API', async () => {
  for (const mode of ['off', 'partial', 'invalid']) {
    await configureMail(mode);
    expect(
      ((await (await request('/api/capabilities')).json()) as Capabilities).emailDelivery,
    ).toBeNull();
    expect(
      (
        await request('/api/brew-configs/1/test-email', {
          method: 'POST',
          headers: { origin: base, 'content-type': 'application/json' },
          body: JSON.stringify({ draft: mailDraft() }),
        })
      ).status,
    ).toBe(501);
  }
  expect(await sentEmails()).toHaveLength(0);
  await configureMail();
  expect(((await (await request('/api/capabilities')).json()) as Capabilities).emailDelivery).toBe(
    'resend',
  );
  const created = await request('/api/brew-configs/composition', {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify(mailDraft()),
  });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { id: number }).id;
  const preview = await request(`/api/brew-configs/${id}/test-email`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ draft: { ...mailDraft(), name: 'Unsaved Worker' } }),
  });
  expect(preview.status).toBe(200);
  expect(await preview.json()).toMatchObject({ sent: true, messageId: 'native-resend-1' });
  expect(await env.DB.prepare('SELECT count(*) AS n FROM brews').first()).toEqual({ n: 0 });
  const email = (await sentEmails())[0]!;
  expect(email).toMatchObject({
    url: 'https://api.resend.com/emails',
    authorization: 'Bearer re_native_fixture',
    agent: 'Brew/0.1',
    key: null,
    assertion: null,
    body: {
      from: 'brew@example.test',
      to: ['owner@example.test'],
      subject: 'Test · Unsaved Worker',
    },
  });
  expect(email.body.html).toContain(`${base}/all`);
  expect(email.body.text).toContain('A private Worker note.');
  await env.UPSTREAM.fetch('https://source.test/__review/mail-mode', {
    method: 'POST',
    body: JSON.stringify({ mode: 'reject' }),
  });
  const rejected = await request(`/api/brew-configs/${id}/test-email`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ draft: mailDraft() }),
  });
  expect(rejected.status).toBe(422);
  expect(await rejected.text()).not.toMatch(/sensitive upstream|re_native_fixture/);
  expect(await sentEmails()).toHaveLength(2);
});

it('reserves one shared fetch for real scheduled Resend mail and continues polling on the next native cron', async () => {
  await configureMail('configured', '1');
  await env.DB.prepare(
    `INSERT INTO brew_configs(name,enabled,composition_version,timezone,schedule_json,sections_json,delivery_json)
    VALUES('Resend scheduled',1,2,'UTC','{"kind":"daily","time":"12:00"}',?,?)`,
  )
    .bind(JSON.stringify(mailDraft().sections), JSON.stringify(mailDraft().delivery))
    .run();
  await env.DB.prepare(
    "INSERT INTO feeds(url,title,fetch_interval_minutes) VALUES('https://source.test/after-mail','After mail',1440)",
  ).run();
  await worker.scheduled({ scheduledTime: new Date(now) });
  expect(await stats()).toEqual(['/emails']);
  expect(await sentEmails()).toHaveLength(1);
  expect(
    await env.DB.prepare(
      'SELECT last_fetched_at,last_status,consecutive_failures FROM feeds',
    ).first(),
  ).toEqual({ last_fetched_at: null, last_status: null, consecutive_failures: 0 });
  const issue = await env.DB.prepare('SELECT generated_at,sent_json FROM brews').first<{
    generated_at: number;
    sent_json: string;
  }>();
  expect(issue!.generated_at).toBe(now);
  expect(JSON.parse(issue!.sent_json).email).toMatchObject({
    status: 'sent',
    attempts: 1,
    messageId: 'native-resend-1',
  });
  expect((await sentEmails())[0]!.key).toMatch(/^brew\/[a-f\d]{64}$/);
  expect(
    Number(
      (await env.DB.prepare("SELECT value FROM settings WHERE key='review:cron:queries'").first<{
        value: string;
      }>())!.value,
    ),
  ).toBeLessThanOrEqual(50);
  await worker.scheduled({ cron: 'review:advance', scheduledTime: new Date(now + 60_000) });
  expect(await stats()).toEqual(['/emails', '/after-mail']);
  expect(await sentEmails()).toHaveLength(1);
  expect(await env.DB.prepare('SELECT last_status FROM feeds').first()).toEqual({
    last_status: 200,
  });
  expect(
    Number(
      (await env.DB.prepare("SELECT value FROM settings WHERE key='review:cron:queries'").first<{
        value: string;
      }>())!.value,
    ),
  ).toBeLessThanOrEqual(50);
  expect(await env.DB.prepare('SELECT count(*) AS n FROM brew_schedule_jobs').first()).toEqual({
    n: 0,
  });
});

it.each(['reject', 'malformed', 'redirect'])(
  'records a real Resend %s outcome while the webhook settles and never replays the occurrence',
  async (mode) => {
    await configureMail();
    await env.UPSTREAM.fetch('https://source.test/__review/mail-mode', {
      method: 'POST',
      body: JSON.stringify({ mode }),
    });
    const draft = mailDraft({ webhook: { url: 'https://source.test/webhook' } });
    await env.DB.prepare(
      `INSERT INTO brew_configs(name,enabled,composition_version,timezone,schedule_json,sections_json,delivery_json)
    VALUES('Both channels',1,2,'UTC','{"kind":"daily","time":"12:00"}',?,?)`,
    )
      .bind(JSON.stringify(draft.sections), JSON.stringify(draft.delivery))
      .run();
    await worker.scheduled({ scheduledTime: new Date(now) });
    expect(await sentEmails()).toHaveLength(1);
    expect((await stats()).filter((path) => path === '/webhook')).toHaveLength(1);
    expect(await stats()).not.toContain('/stolen-mail');
    const receipt = (await env.DB.prepare('SELECT sent_json FROM brews').first<{
      sent_json: string;
    }>())!.sent_json;
    expect(JSON.parse(receipt)).toMatchObject({
      email: { status: 'failed', attempts: 1, error: 'email' },
      webhook: { status: 'sent', attempts: 1, httpStatus: 204 },
    });
    expect(receipt).not.toMatch(/re_native_fixture|sensitive upstream/);
    await worker.scheduled({ scheduledTime: new Date(now) });
    expect(await sentEmails()).toHaveLength(1);
    expect((await stats()).filter((path) => path === '/webhook')).toHaveLength(1);
  },
);

it('keeps AI off and owner-only, then uses the actual Worker graph for each explicit provider without disclosing credentials', async () => {
  const invoke = (headers: Record<string, string> = {}, credential: string | null = owner) =>
    request(
      '/api/ai/test',
      {
        method: 'POST',
        headers: { origin: base, 'content-type': 'application/json', ...headers },
        body: '{}',
      },
      credential,
    );
  const configure = (mode: string) =>
    worker.fetch(`${base}/__review/ai-config`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    });
  const calls = async () => (await worker.fetch(`${base}/__review/ai-calls`)).json();
  expect((await invoke({}, null)).status).toBe(401);
  expect((await invoke()).status).toBe(503);
  expect(((await (await request('/api/capabilities')).json()) as Capabilities).ai).toMatchObject({
    available: ['byo', 'workers-ai'],
    configured: false,
    enabled: false,
    state: 'off',
  });
  expect(await calls()).toEqual([]);
  for (const mode of ['workers', 'byo']) {
    await configure(mode);
    const ai = ((await (await request('/api/capabilities')).json()) as Capabilities).ai;
    expect(ai).toMatchObject({
      configured: true,
      enabled: true,
      state: 'ready',
      provider: mode === 'byo' ? 'byo' : 'workers-ai',
    });
    expect(JSON.stringify(ai)).not.toMatch(/private-model-fixture|source\.test/);
    expect((await invoke({ origin: 'https://attacker.test' })).status).toBe(403);
    expect((await invoke({ 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await invoke({ 'content-type': 'text/plain' })).status).toBe(400);
    expect(await calls()).toEqual([]);
    const result = await invoke();
    expect(result.status, await result.clone().text()).toBe(200);
    expect(result.headers.get('cache-control')).toBe('private, no-store');
    expect(await result.json()).toEqual({ ok: true, provider: ai.provider, model: ai.model });
    const messages = [
      { role: 'system', content: 'Return only the sentence: Brew model ready.' },
      { role: 'user', content: 'Check this model connection. No articles are included.' },
    ];
    if (mode === 'workers')
      expect(await calls()).toEqual([
        { model: ai.model, input: { messages, stream: false, temperature: 0, max_tokens: 32 } },
      ]);
    else {
      const requests = await (
        await env.UPSTREAM.fetch('https://source.test/__review/emails')
      ).json();
      expect(requests).toMatchObject([
        {
          authorization: 'Bearer private-model-fixture',
          assertion: null,
          body: {
            model: 'owner-model',
            messages,
            stream: false,
            store: false,
            max_completion_tokens: 32,
          },
        },
      ]);
    }
  }
  await configure('missing');
  expect(((await (await request('/api/capabilities')).json()) as Capabilities).ai).toMatchObject({
    configured: false,
    state: 'needs-setup',
    message: 'Add a Workers AI binding named AI and redeploy.',
  });
  expect((await invoke()).status).toBe(503);
  await configure('error');
  const rejected = await invoke();
  expect(rejected.status).toBe(503);
  expect(await rejected.text()).not.toContain('private-model-fixture');
  expect(
    (
      await env.DB.prepare(
        "SELECT key,value FROM settings WHERE key LIKE '%ai%' OR value LIKE '%private-model-fixture%'",
      ).all()
    ).results,
  ).toEqual([]);
});

it('freezes source-scoped Briefs through the real Worker graph and reuses the D1 cache for both providers', async () => {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO feeds(id,url,title) VALUES(101,'https://source.test/feed','Database journal'),(102,'https://foreign.test/feed','Foreign')",
    ),
    env.DB
      .prepare(`INSERT INTO articles(id,feed_id,guid,url,title,content_html,published_at,hash) VALUES
      (201,101,'201','https://source.test/201','SQLite adds concurrent database writes','<p>SQLite adds concurrent database writes.</p>',1000,'201'),
      (202,101,'202','https://source.test/202','Concurrent database writes arrive in SQLite','<p>Concurrent database writes arrive in SQLite.</p>',2000,'202'),
      (203,102,'203','https://foreign.test/203','Foreign private report','<p>Never supply this report.</p>',3000,'203')`),
  ]);
  const post = (path: string, value: unknown) =>
    request(path, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify(value),
    });
  for (const mode of ['byo', 'workers']) {
    await worker.fetch(`${base}/__review/ai-config`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    });
    const created = await post('/api/brew-configs/composition', {
      name: 'Morning',
      enabled: false,
      timezone: 'UTC',
      schedule: { kind: 'daily', time: '07:00' },
      delivery: defaultDelivery(),
      sections: [
        {
          ...newBrewSection('database'),
          depth: 'brief',
          onlyUnread: false,
          sources: [{ kind: 'feed', id: 101 }],
        },
      ],
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const { id } = (await created.json()) as { id: number };
    const preview = await post(`/api/brew-configs/${id}/preview`, {});
    expect(preview.status, await preview.clone().text()).toBe(200);
    expect(JSON.stringify(await preview.json())).toContain('pending');
    const calls = async () =>
      mode === 'workers'
        ? ((await (await worker.fetch(`${base}/__review/ai-calls`)).json()) as unknown[])
        : ((await (
            await env.UPSTREAM.fetch('https://source.test/__review/emails')
          ).json()) as unknown[]);
    expect(await calls()).toHaveLength(0);
    const generated = await post(`/api/brew-configs/${id}/generate`, {});
    expect(generated.status, await generated.clone().text()).toBe(200);
    const issue = (await generated.json()) as {
      sections: Array<{
        brief: { sourceIds: number[]; citations: Array<{ number: number; articleId: number }> };
      }>;
    };
    expect(issue.sections[0]!.brief.sourceIds).toEqual([202, 201]);
    expect(issue.sections[0]!.brief.citations).toEqual([
      { number: 1, articleId: 202 },
      { number: 2, articleId: 201 },
    ]);
    expect(JSON.stringify(await calls())).not.toMatch(/Foreign private|Never supply this report/);
    expect(await calls()).toHaveLength(1);
    const again = await post(`/api/brew-configs/${id}/generate`, {});
    expect(again.status, await again.clone().text()).toBe(200);
    expect(await calls()).toHaveLength(1);
    expect(await env.DB.prepare('SELECT count(*) n FROM briefs').first()).toEqual({ n: 1 });
    const frozen = await env.DB.prepare(
      'SELECT rendered_json FROM brews ORDER BY id DESC LIMIT 1',
    ).first<{ rendered_json: string }>();
    expect(frozen!.rendered_json).toContain('SQLite adds concurrent database writes.');
    expect(frozen!.rendered_json).not.toContain('private-model-fixture');
    await env.DB.prepare('DELETE FROM brew_configs').run();
  }
  await worker.fetch(`${base}/__review/ai-config`, {
    method: 'POST',
    body: JSON.stringify({ mode: 'workers' }),
  });
  const scheduled = await post('/api/brew-configs/composition', {
    name: 'Scheduled cited reading',
    enabled: true,
    timezone: 'UTC',
    schedule: { kind: 'daily', time: '12:00' },
    delivery: defaultDelivery(),
    sections: [
      {
        ...newBrewSection('database'),
        depth: 'brief',
        onlyUnread: false,
        sources: [{ kind: 'feed', id: 101 }],
      },
    ],
  });
  expect(scheduled.status, await scheduled.clone().text()).toBe(201);
  for (let invocation = 0; invocation < 8; invocation++) {
    await worker.scheduled({ scheduledTime: new Date(now) });
    const queries = await env.DB.prepare(
      "SELECT value FROM settings WHERE key='review:cron:queries'",
    ).first<{ value: string }>();
    expect(Number(queries!.value)).toBeLessThanOrEqual(50);
    if ((await env.DB.prepare('SELECT count(*) n FROM brews').first<{ n: number }>())!.n) break;
  }
  expect(await env.DB.prepare('SELECT count(*) n FROM briefs').first()).toEqual({ n: 1 });
  expect(await env.DB.prepare('SELECT count(*) n FROM brews').first()).toEqual({ n: 1 });
  expect(await (await worker.fetch(`${base}/__review/ai-calls`)).json()).toHaveLength(1);
  await worker.scheduled({ scheduledTime: new Date(now) });
  expect(await (await worker.fetch(`${base}/__review/ai-calls`)).json()).toHaveLength(1);
});
