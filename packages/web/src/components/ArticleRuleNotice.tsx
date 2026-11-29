import type { ArticleRuleAttribution } from '@brew/core/types/api';
import { rulePageHref } from '@brew/core/app-pages';
import { agentPageHref } from '../agentLocation';
import { ExportedIcon } from './ExportedIcon';

export function ArticleRuleNotice({ attribution }: { attribution?: ArticleRuleAttribution }) {
  return (
    <div className="article-pane-rule" role="note" aria-label="Rule attribution">
      <ExportedIcon name="articleRule" />
      <span>
        {attribution ? (
          <>
            Rule “{attribution.name}” highlighted this
            {attribution.featuredInAllBrews
              ? ' and featured it in all Brews'
              : attribution.featuredBrews?.length
                ? ` and featured it in ${attribution.featuredBrews.map((brew) => brew.name).join(', ')}`
                : ' article.'}
          </>
        ) : (
          'A rule highlighted this article.'
        )}
      </span>
      <a
        data-brew-action={attribution ? 'edit-rule' : 'view-rules'}
        href={agentPageHref(attribution ? rulePageHref(attribution.id) : '/rules')}
      >
        {attribution ? 'Edit rule' : 'View rules'}
      </a>
    </div>
  );
}
