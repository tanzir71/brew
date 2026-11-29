import { afterEach, expect, it, vi } from 'vitest';
import { openDatabase } from './src/db/database.js';
import { createApp, nodeServices } from './src/app.js';
import { defaultDelivery, newBrewSection } from '../../packages/core/src/composition-model.js';
import type { BrewConfigDraft } from '../../packages/core/src/types/brew.js';
import { ScheduledBrewProcessor } from '../../packages/core/src/brew-scheduled-processing.js';
import { NodeScheduledBrewJobs } from './src/ports/brew-scheduled-jobs.js';
import { NodeBrewStorage } from './src/ports/brew-storage.js';
import { nodeRegex } from './src/ports/runtime.js';
import { renderBrewOutputs } from '../../packages/core/src/brew-outputs.js';
import { parseHTML } from 'linkedom';
import { marked } from 'marked';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});
async function setup(enabled = true) {
  const database = openDatabase(':memory:');
  database.sqlite
    .exec(`INSERT INTO feeds(id,url,title) VALUES(1,'https://source.test/feed','Database journal'),(2,'https://foreign.test/feed','Foreign feed');
 INSERT INTO articles(id,feed_id,guid,url,title,content_html,summary_html,published_at,hash) VALUES
 (11,1,'11','https://source.test/11','SQLite adds concurrent database writes','<p>SQLite adds concurrent database writes.</p>','<p>SQLite concurrent writes.</p>',1000,'11'),
 (12,1,'12','https://source.test/12','Concurrent database writes arrive in SQLite','<p>Concurrent database writes arrive in SQLite.</p>','<p>Concurrent writes.</p>',2000,'12'),
 (13,2,'13','https://foreign.test/13','Foreign private report','<p>Never supply this foreign report.</p>',NULL,3000,'13');`);
  const model = {
    reply: JSON.stringify({
      sentences: [{ text: 'SQLite adds concurrent database writes.', citations: [1, 2] }],
    }),
  };
  const calls: Array<Record<string, unknown>> = [];
  const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(JSON.parse(body.messages[1].content));
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content: model.reply } }],
    });
  });
  const app = await createApp({
    database,
    fetcher,
    logger: false,
    inbound: null,
    smtp: null,
    clock: { now: () => new Date('2026-11-29T07:00:00Z'), monotonic: () => performance.now() },
    ai: {
      BREW_AI_ENABLED: enabled ? '1' : '0',
      BREW_AI_PROVIDER: 'byo',
      BREW_AI_MODEL: 'test-model',
      BREW_AI_ENDPOINT: 'https://models.test/v1',
      BREW_AI_API_KEY: 'private-model-key',
    },
  });
  closers.push(() => app.close());
  const service = nodeServices(app).brews;
  const draft: BrewConfigDraft = {
    name: 'Morning',
    enabled: true,
    timezone: 'UTC',
    schedule: { kind: 'daily', time: '07:00' },
    delivery: defaultDelivery(),
    sections: [
      {
        ...newBrewSection('database'),
        sources: [{ kind: 'feed', id: 1 }],
        depth: 'brief',
        onlyUnread: false,
      },
    ],
  };
  const config = await service.createComposition(draft);
  const generate = () =>
    app.inject({
      method: 'POST',
      url: `/api/brew-configs/${config.id}/generate`,
      headers: { origin: 'http://localhost' },
    });
  return { database, app, service, draft, config, generate, calls, model, fetcher };
}
const processor = (
  f: Awaited<ReturnType<typeof setup>>,
  jobs = new NodeScheduledBrewJobs(f.database),
) =>
  new ScheduledBrewProcessor(
    jobs,
    new NodeBrewStorage(f.database),
    { now: () => new Date('2026-11-29T07:00:00Z'), monotonic: () => performance.now() },
    nodeRegex,
    { ai: nodeServices(f.app).ai },
  );
it('does not infer or write on Compose previews, then freezes a cited section and reuses the real SQLite cache', async () => {
  const f = await setup();
  const before = f.database.sqlite.prepare('SELECT total_changes() n').get();
  for (let i = 0; i < 2; i++) {
    const preview = await f.service.previewBrew(f.config.id);
    expect(preview?.snapshot.sections[0]?.briefStatus?.state).toBe('pending');
    expect(preview?.snapshot.sections[0]?.brief).toBeUndefined();
  }
  expect(f.calls).toEqual([]);
  expect(f.database.sqlite.prepare('SELECT total_changes() n').get()).toEqual(before);
  const response = await f.generate();
  expect(response.statusCode, response.body).toBe(200);
  const issue = response.json();
  expect(issue.sections[0].brief.sentences).toEqual([
    { text: 'SQLite adds concurrent database writes.', citations: [1, 2] },
  ]);
  expect(
    issue.sections[0].brief.citations.map((citation: { articleId: number }) => citation.articleId),
  ).toEqual([12, 11]);
  expect(f.calls).toHaveLength(1);
  expect(JSON.stringify(f.calls)).not.toMatch(/Foreign|private-model-key/);
  expect(f.calls[0]?.clusters).toEqual([[1, 2]]);
  const cached = f.database.sqlite.prepare('SELECT * FROM briefs').all();
  expect(cached).toHaveLength(1);
  expect(cached[0]).toMatchObject({
    brew_id: issue.id,
    section_id: 'database',
    provider: 'byo',
    model: 'test-model',
  });
  const after = f.database.sqlite.prepare('SELECT total_changes() n').get();
  const preview = await f.service.previewBrew(f.config.id);
  expect(preview?.snapshot.sections[0]?.brief).toEqual(issue.sections[0].brief);
  expect(f.database.sqlite.prepare('SELECT total_changes() n').get()).toEqual(after);
  expect((await f.generate()).statusCode).toBe(200);
  expect(f.calls).toHaveLength(1);
  expect(f.database.sqlite.prepare('SELECT count(*) n FROM briefs').get()).toEqual({ n: 1 });
  expect(f.database.sqlite.prepare('SELECT count(*) n FROM brews').get()).toEqual({ n: 2 });
});
it('rejects a foreign citation before an issue, cache or delivery can commit', async () => {
  const f = await setup();
  f.model.reply = JSON.stringify({ sentences: [{ text: 'A foreign claim.', citations: [3] }] });
  const response = await f.generate();
  expect(response.statusCode, response.body).toBe(503);
  expect(response.body).not.toContain('private-model-key');
  expect(f.database.sqlite.prepare('SELECT count(*) n FROM brews').get()).toEqual({ n: 0 });
  expect(f.database.sqlite.prepare('SELECT count(*) n FROM briefs').get()).toEqual({ n: 0 });
  expect(f.calls).toHaveLength(1);
});

it('emits the same verified sentence and exact source links in web, email, Markdown, JSON and feeds', async () => {
  const f = await setup();
  const response = await f.generate();
  expect(response.statusCode, response.body).toBe(200);
  const outputs = renderBrewOutputs(response.json());
  for (const html of [outputs.web, outputs.email]) {
    const document = parseHTML(html).document;
    expect(document.querySelector('.brew-brief-output p')?.textContent).toContain(
      'SQLite adds concurrent database writes.',
    );
    expect(
      [...document.querySelectorAll('.brew-brief-output p a')].map((link) =>
        link.getAttribute('href'),
      ),
    ).toEqual(['https://source.test/12', 'https://source.test/11']);
  }
  const markdown = parseHTML(String(marked.parse(outputs.markdown))).document;
  const heading = [...markdown.querySelectorAll('h3')].find(
    (node) => node.textContent === 'Brief',
  )!;
  expect(
    [...heading.nextElementSibling!.querySelectorAll('a')].map((link) => link.getAttribute('href')),
  ).toEqual(['https://source.test/12', 'https://source.test/11']);
  const json = JSON.parse(outputs.json).sections[0];
  expect(json.brief.sentences[0].citations).toEqual([1, 2]);
  expect(json.brief.citations.map((citation: { articleId: number }) => citation.articleId)).toEqual(
    [12, 11],
  );
  for (const text of Object.values(outputs))
    expect(text).not.toMatch(/Foreign private report|private-model-key|needs a configured AI/);
  expect(outputs.feed).toContain('SQLite adds concurrent database writes.');
  expect(JSON.parse(outputs.jsonFeed).items[0].content_html).toContain('brew-brief-output');
});
it('commits a Brief cache and its frozen issue atomically and never hides a failed cache write', async () => {
  const f = await setup();
  f.database.sqlite.exec(
    "CREATE TRIGGER reject_brief BEFORE INSERT ON briefs BEGIN SELECT RAISE(ABORT,'Cache unavailable'); END",
  );
  const response = await f.generate();
  expect(response.statusCode).not.toBe(200);
  expect(f.database.sqlite.prepare('SELECT count(*) n FROM brews').get()).toEqual({ n: 0 });
  expect(f.database.sqlite.prepare('SELECT count(*) n FROM briefs').get()).toEqual({ n: 0 });
  expect(
    f.database.sqlite
      .prepare("SELECT value FROM settings WHERE key LIKE 'brew_issue_number_%'")
      .all(),
  ).toEqual([]);
});
it('keeps inference off and strips forged generated content from an editable composition', async () => {
  const f = await setup(false);
  const section = f.draft.sections[0]!;
  Object.assign(section, {
    brief: { sentences: [{ text: 'Forged claim.', citations: [99] }] },
    briefStatus: { state: 'ready' },
  });
  await f.service.updateComposition(f.config.id, f.draft);
  const response = await f.generate();
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().sections[0].brief).toBeUndefined();
  expect(response.json().sections[0].briefStatus.state).toBe('needs-model');
  expect(f.calls).toEqual([]);
  expect(f.database.sqlite.prepare('SELECT count(*) n FROM briefs').get()).toEqual({ n: 0 });
});

it('summarizes captured scheduled sources after live deletion and freezes the same atomic cache', async () => {
  const f = await setup();
  class RemovedLiveSources extends NodeScheduledBrewJobs {
    override candidates(...args: Parameters<NodeScheduledBrewJobs['candidates']>) {
      const rows = super.candidates(...args);
      if (rows.length) f.database.sqlite.exec('DELETE FROM articles WHERE feed_id=1');
      return rows;
    }
  }
  const scheduled = processor(f, new RemovedLiveSources(f.database));
  await scheduled.capture();
  await scheduled.drain(100);
  expect(f.calls).toHaveLength(1);
  expect(
    (f.calls[0]!.sources as Array<{ excerpt: string }>).every((source) =>
      source.excerpt.includes('writes'),
    ),
  ).toBe(true);
  const issue = (await f.service.history(f.config.id))[0]!;
  const snapshot = await f.service.snapshot(issue.id);
  expect(snapshot && 'version' in snapshot ? snapshot.sections[0]?.brief?.sourceIds : []).toEqual([
    12, 11,
  ]);
  expect(f.database.sqlite.prepare('SELECT count(*) n FROM briefs').get()).toEqual({ n: 1 });
});
it('does not call a model for a scheduled issue below its unread-story threshold', async () => {
  const f = await setup();
  await f.service.updateComposition(f.config.id, {
    ...f.draft,
    schedule: { ...f.draft.schedule, skipIfFewerThan: 3 },
  });
  const scheduled = processor(f);
  await scheduled.capture();
  await scheduled.drain(100);
  expect(f.fetcher).not.toHaveBeenCalled();
  expect(f.database.sqlite.prepare('SELECT count(*) n FROM brews').get()).toEqual({ n: 0 });
  expect(f.database.sqlite.prepare('SELECT count(*) n FROM briefs').get()).toEqual({ n: 0 });
});
it('reuses an identical result across sections in the same scheduled issue without mistaking it for an interrupted request', async () => {
  for (const durable of [false, true]) {
    const f = await setup();
    await f.service.updateComposition(f.config.id, {
      ...f.draft,
      sections: [f.draft.sections[0]!, { ...f.draft.sections[0]!, id: 'duplicate' }],
    });
    if (durable) {
      const scheduled = processor(f);
      await scheduled.capture();
      await scheduled.drain(100);
    } else expect(await f.service.runCompositionScheduled()).toBe(1);
    const issue = (await f.service.history(f.config.id))[0]!;
    const snapshot = await f.service.snapshot(issue.id);
    expect(
      snapshot && 'version' in snapshot && snapshot.sections.every((section) => section.brief),
    ).toBe(true);
    expect(f.calls).toHaveLength(1);
    if (durable) {
      await processor(f).capture();
      await processor(f).drain(100);
    } else expect(await f.service.runCompositionScheduled()).toBe(0);
    expect(f.calls).toHaveLength(1);
  }
});
it('does not replay an uncertain scheduled model request when its result checkpoint is lost', async () => {
  const f = await setup();
  class LostBriefResult extends NodeScheduledBrewJobs {
    override checkpoint(...args: Parameters<NodeScheduledBrewJobs['checkpoint']>) {
      const state = args[1];
      if (state?.phase === 'composition' && state.sections.some((section) => section.brief))
        throw new Error('Lost model result checkpoint');
      return super.checkpoint(...args);
    }
  }
  const first = processor(f, new LostBriefResult(f.database));
  await first.capture();
  await expect(first.drain(100)).rejects.toThrow('Lost model result checkpoint');
  expect(f.calls).toHaveLength(1);
  await processor(f).drain(100);
  expect(f.calls).toHaveLength(1);
  const row = f.database.sqlite.prepare('SELECT payload_json FROM brews').get() as {
    payload_json: string;
  };
  const section = JSON.parse(row.payload_json).sections[0];
  expect(section.brief).toBeUndefined();
  expect(section.briefStatus).toMatchObject({
    state: 'failed',
    message: 'A previous model request did not finish. Make a new issue to try again.',
  });
});
