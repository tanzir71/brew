import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishLibrary, PublishError, type PublishRuntime } from './publish.js';
import type { PublishOptions } from './model.js';

export const publishHelp = `Publish a read-only Brew (only Brews with publicCopy enabled)

  brew publish --database data/brew.db --base-url https://you.github.io/brew/ [options]

  --out site                  Generated site directory (default: site)
  --brew ID                   Publish only this public Brew
  --title TEXT                Public site name
  --description TEXT          Public issue introduction
  --schedule TEXT             Public build-schedule label
  --private-section ID        Exclude a section from every issue (repeatable)

The SQLite library is read-only. Newsletters are never published. Public settings
apply to all retained issues. Rebuild after changing those settings to remove old
pages and search entries. Only an empty or previously generated site is replaced.
`;
export function parsePublishArgs(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): PublishOptions | null {
  if (args.includes('--help')) return null;
  const values = new Map<string, string>();
  const privateSections = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!;
    if (
      ![
        '--database',
        '--out',
        '--base-url',
        '--brew',
        '--title',
        '--description',
        '--schedule',
        '--private-section',
      ].includes(flag) ||
      (values.has(flag) && flag !== '--private-section') ||
      !args[index + 1] ||
      args[index + 1]!.startsWith('--')
    )
      throw new PublishError('Invalid or repeated publication option. Run brew publish --help.');
    const value = args[++index]!;
    if (flag === '--private-section') privateSections.add(value);
    else values.set(flag, value);
  }
  const brewId = values.has('--brew') ? Number(values.get('--brew')) : undefined;
  if (brewId !== undefined && (!Number.isSafeInteger(brewId) || brewId < 1))
    throw new PublishError('Choose a positive Brew ID.');
  const baseUrl = values.get('--base-url') ?? env.BREW_STATIC_PUBLIC_URL;
  if (!baseUrl)
    throw new PublishError('Set --base-url to the public site URL, including its repository path.');
  return {
    database: path.resolve(values.get('--database') ?? env.BREW_DB_PATH ?? 'data/brew.db'),
    output: path.resolve(values.get('--out') ?? 'site'),
    baseUrl,
    brewId,
    privateSections,
    title: values.get('--title'),
    description: values.get('--description'),
    schedule: values.get('--schedule'),
  };
}
export async function runPublish(
  args: string[],
  env = process.env,
  runtime: PublishRuntime = {
    assetsDirectory: fileURLToPath(new URL('../assets/', import.meta.url)),
    fontsDirectory: fileURLToPath(new URL('../assets/fonts/', import.meta.url)),
    tokensFile: fileURLToPath(new URL('../assets/tokens.css', import.meta.url)),
  },
) {
  try {
    const options = parsePublishArgs(args, env);
    if (!options) {
      process.stdout.write(publishHelp);
      return;
    }
    const result = await publishLibrary(options, runtime);
    process.stdout.write(
      `Published ${result.issues} public issues from ${result.brews} Brews to ${result.output}\n`,
    );
  } catch (error) {
    throw new Error(
      error instanceof PublishError
        ? error.message
        : 'Publication stopped. The private library is unchanged.',
      { cause: error },
    );
  }
}
