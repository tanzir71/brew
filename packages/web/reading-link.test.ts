import { expect, it } from 'vitest';
import { readingLink } from './src/readingLink';

it.each([
  'javascript:alert(1)',
  'java\tscript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:message',
  'file:///private/library',
  'blob:https://brew.test/unsafe',
])('does not expose restored active/local navigation metadata %s', (value) => {
  expect(readingLink(value)).toBeUndefined();
});
it('retains ordinary article, local and mail links without accepting credentialed URLs', () => {
  expect(readingLink('https://example.test/story?q=1#part')).toBe(
    'https://example.test/story?q=1#part',
  );
  expect(readingLink('/a/42')).toBe('/a/42');
  expect(readingLink('mailto:letter@example.test')).toBe('mailto:letter@example.test');
  expect(readingLink('https://user:secret@example.test/story')).toBeUndefined();
  expect(readingLink('')).toBeUndefined();
});
