import { Fragment, useState, type MouseEvent } from 'react';
import type { BrewSnapshotSection } from '@brew/core/types/brew';
import { briefForSection } from '@brew/core/briefs';
import { Button, Chip } from '../components/controls';
import { ExportedIcon } from '../components/ExportedIcon';
import { Badge } from '../components/Badge';
import { agentPageHref } from '../agentLocation';
import { providerNames } from '../settings/aiProviders';

function sourceHref(value: string): string | undefined {
  try {
    const url = new URL(value, window.location.origin);
    return ['https:', 'http:'].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}
export function BriefCard({
  section,
  onSource,
}: {
  section: BrewSnapshotSection;
  onSource?: (id: number) => void;
}) {
  const [hidden, setHidden] = useState(false);
  const brief = briefForSection(section);
  if (!section.items.length && !section.briefStatus) return null;
  if (!brief) {
    const state = section.briefStatus?.state ?? (section.brief ? 'failed' : 'needs-model');
    return (
      <p className="compose-brief-gate" role="status">
        <Badge tone={state === 'pending' ? 'neutral' : state === 'failed' ? 'warning' : 'locked'}>
          {state === 'pending'
            ? 'Brief pending'
            : state === 'failed'
              ? 'Brief unavailable'
              : 'Set up AI'}
        </Badge>
        {section.briefStatus?.message ??
          (section.brief
            ? 'This Brief could not be verified. Read its source stories below.'
            : 'Choose a model to generate a cited Brief.')}
        {state !== 'pending' && (
          <a href={agentPageHref('/settings/runs#setup-briefs')}>Configure Briefs</a>
        )}
      </p>
    );
  }
  if (hidden)
    return (
      <Button
        variant="ghost"
        size="sm"
        onClick={(event) => {
          event.stopPropagation();
          setHidden(false);
        }}
        aria-label={`Show Brief for ${section.title}`}
      >
        Show Brief
      </Button>
    );
  const sources = new Map(section.items.map((item) => [item.id, item]));
  const citation = (number: number, footer = false) => {
    const reference = brief.citations.find((citation) => citation.number === number)!;
    const item = sources.get(reference.articleId)!;
    const label = footer ? (
      <Chip icon={<ExportedIcon name={item.newsletter ? 'briefMail' : 'folder'} />}>
        <span className="brew-brief-source-label">
          {number} · {item.feedTitle}
        </span>
      </Chip>
    ) : (
      `[${number}]`
    );
    const className = footer ? 'brew-brief-source' : 'brew-brief-number';
    const ariaLabel = `Open source ${number} · ${item.title}`;
    const stop = (event: MouseEvent) => event.stopPropagation();
    return onSource ? (
      <Button
        key={number}
        variant="ghost"
        size="sm"
        className={className}
        aria-label={ariaLabel}
        data-brew-action="open-brief-source"
        data-brew-id={item.id}
        onClick={(event) => {
          stop(event);
          onSource(item.id);
        }}
      >
        {label}
      </Button>
    ) : (
      <a
        key={number}
        className={className}
        aria-label={ariaLabel}
        href={sourceHref(item.url) ?? `#compose-story-${section.id}-${item.id}`}
        target={sourceHref(item.url) ? '_blank' : undefined}
        rel="noreferrer"
        onClick={stop}
      >
        {label}
      </a>
    );
  };
  const letters = section.items.every((item) => item.newsletter);
  const noun = letters ? 'letter' : 'story';
  const count = section.items.length;
  const method =
    brief.provider === 'chrome-builtin'
      ? 'summarised on device (Chrome built-in)'
      : `summarised with ${brief.provider === 'byo' ? 'your own provider' : providerNames[brief.provider]}`;
  return (
    <section
      className="brew-brief"
      aria-label={`Brief for ${section.title}`}
      data-brief-id={brief.id}
    >
      <div className="brew-brief-heading">
        <span className="brew-brief-sparkle">
          <ExportedIcon name="briefSparkle" />
        </span>
        <h3 className="brew-brief-title">Brief</h3>
        <p className="brew-brief-caption">
          {count} {count === 1 ? noun : letters ? 'letters' : 'stories'} · {method}
        </p>
        <Button
          variant="ghost"
          size="sm"
          className="brew-brief-hide"
          aria-label={`Hide Brief for ${section.title}`}
          onClick={(event) => {
            event.stopPropagation();
            setHidden(true);
          }}
        >
          <ExportedIcon name="briefClose" />
        </Button>
      </div>
      <p className="brew-brief-prose">
        {brief.sentences.map((sentence, index) => (
          <Fragment key={index}>
            {index > 0 ? ' ' : null}
            {sentence.text}
            {sentence.citations.map((number) => citation(number))}
          </Fragment>
        ))}
      </p>
      <div className="brew-brief-sources" aria-label="Brief sources">
        {brief.citations.map((reference) => citation(reference.number, true))}
      </div>
    </section>
  );
}
