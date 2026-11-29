import { useLayoutEffect, useRef } from 'react';
import type { SetupTopic } from './capabilityRows';
import type { Capabilities } from '@brew/core/types/capabilities';
import { Badge } from '../components/Badge';
import { AgentPreferences } from './AgentPreferences';
import { agentPageHref } from '../agentLocation';
import { RelaySettings } from './RelaySettings';
import { AISettings } from './AISettings';
import { setupGuide } from '@brew/core/settings-pages';
import { dismissSettings } from './settingsNavigation';

export function SetupDialog({
  topic,
  capabilities,
}: {
  topic: SetupTopic;
  capabilities?: Capabilities;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const guide = setupGuide(topic, capabilities);
  const steps = guide.steps;
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const previous = document.activeElement as HTMLElement | null;
    dialog.showModal();
    return () => {
      dialog.close();
      if (previous?.isConnected && previous !== document.body && previous.getClientRects().length)
        previous.focus();
      else document.querySelector<HTMLElement>('main h1[tabindex]')?.focus({ preventScroll: true });
    };
  }, []);
  const close = () => {
    dismissSettings();
  };
  return (
    <dialog
      ref={ref}
      className="runs-setup-dialog"
      aria-labelledby="setup-title"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <div className="runs-dialog-heading">
        <h2 id="setup-title">{guide.title}</h2>
        <button type="button" onClick={close} aria-label="Close setup guide">
          ×
        </button>
      </div>
      <p>{guide.description}</p>
      {topic === 'newsletters' && capabilities?.feedPrivacy && (
        <p>
          For an email-to-feed URL, choose Private email-to-feed newsletter when adding it. For an
          existing subscription, choose Keep as private newsletter in its feed actions. The label
          protects older issues and is retained if you delete or re-add the source.{' '}
          <a href={agentPageHref('/feeds?privateNewsletter=1')}>Add a private newsletter feed</a>
        </p>
      )}
      {topic === 'data' && capabilities?.publicCopy && (
        <p>
          Enable Public page in Schedule &amp; delivery, then run brew publish against your SQLite
          library. Newsletters and private sections are excluded. Rebuild after changing privacy
          settings.{' '}
          <a href="https://github.com/tanzir71/brew/blob/main/docs/static-publishing.md">
            Static publishing guide
          </a>
        </p>
      )}
      {topic === 'agents' && <AgentPreferences />}
      {topic === 'apps' && (
        <a className="runs-button" href={agentPageHref('/settings/apps')}>
          Open Apps &amp; sync settings
        </a>
      )}
      {topic === 'agents' && (
        <a className="runs-button" href={agentPageHref('/settings/agents')}>
          Open Agent access settings
        </a>
      )}
      <ol>
        {steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      {topic === 'fetch' && capabilities?.fetch === 'relay' && <RelaySettings />}
      {topic === 'briefs' && capabilities && <AISettings ai={capabilities.ai} />}
      {topic === 'data' && capabilities?.readState === 'server' && (
        <a className="runs-button" href="/api/opml/export" download data-brew-action="export-opml">
          Export OPML
        </a>
      )}
      {topic === 'data' && capabilities?.libraryTransfer?.import && (
        <a className="runs-button" href={agentPageHref('/settings/runs#library-transfer')}>
          Open library transfer controls
        </a>
      )}
      {topic === 'newsletters' && (
        <a className="runs-button" href={agentPageHref('/letters')}>
          Open Newsletters
        </a>
      )}
      <p className="runs-guide-note">
        <Badge tone="neutral">Setup guide</Badge>Available connections appear in “What works here”.
      </p>
      <button type="button" className="runs-button runs-button--primary" onClick={close}>
        Done
      </button>
    </dialog>
  );
}
