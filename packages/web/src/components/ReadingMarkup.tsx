import { memo, useMemo, type ComponentPropsWithoutRef } from 'react';
import { sanitizeArticleHtml } from '../../../../packages/core/src/html-sanitizer';

type Props = Omit<ComponentPropsWithoutRef<'div'>, 'children' | 'dangerouslySetInnerHTML'> & {
  html: string | null | undefined;
};
/** Archived bodies stay intact in storage; every reading surface admits HTML again at the DOM. */
export const ReadingMarkup = memo(function ReadingMarkup({ html, ...props }: Props) {
  const safe = useMemo(() => sanitizeArticleHtml(html) ?? '', [html]);
  return <div {...props} dangerouslySetInnerHTML={{ __html: safe }} />;
});
