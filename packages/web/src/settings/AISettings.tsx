import { useEffect, useRef, useState } from 'react';
import type { Capabilities } from '@brew/core/types/capabilities';
import type { AIProvider } from '@brew/core/types/ai';
import { Badge } from '../components/Badge';
import { Button, Input, Checkbox } from '../components/controls';
import { useQueryClient } from '@tanstack/react-query';
import { aiConnection } from '../aiConnection';
import { providerNames } from './aiProviders';

export function AISettings({ ai }: { ai: Capabilities['ai'] }) {
  const client = useQueryClient();
  const [provider, setProvider] = useState(ai.provider ?? 'byo');
  const [model, setModel] = useState(ai.model ?? '');
  const [endpoint, setEndpoint] = useState(ai.endpoint ?? '');
  const [apiKey, setApiKey] = useState('');
  const [enabled, setEnabled] = useState(ai.enabled ?? ai.configured);
  const [progress, setProgress] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const pending = useRef<AbortController>();
  useEffect(() => () => pending.current?.abort(), []);
  const save = async () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setResult('');
    setError('');
    try {
      const response = await fetch('/api/browser/ai', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, provider, model, endpoint, apiKey }),
        signal: controller.signal,
      });
      const value = await response.json();
      if (!response.ok) throw new Error(value.error ?? 'Could not save the model connection.');
      if (controller.signal.aborted) return;
      setApiKey('');
      await client.invalidateQueries({ queryKey: ['capabilities'] });
      setEnabled(value.enabled ?? value.configured);
      setResult(
        value.configured
          ? 'Model connection saved. Briefs are enabled.'
          : value.enabled
            ? 'Model settings saved. Finish setup to use Briefs.'
            : 'Model connection saved. Briefs are off.',
      );
    } catch (failure) {
      if (!controller.signal.aborted)
        setError(
          failure instanceof Error ? failure.message : 'Could not save the model connection.',
        );
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const download = async () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError('');
    setResult('');
    setProgress(0);
    try {
      if (!aiConnection.prepare)
        throw new Error('Open this setup in a browser that supports the built-in model.');
      await aiConnection.prepare(controller.signal, (value) => {
        if (!controller.signal.aborted) setProgress(value);
      });
      if (controller.signal.aborted) return;
      await client.invalidateQueries({ queryKey: ['capabilities'] });
      setResult('Browser model downloaded.');
    } catch (failure) {
      if (!controller.signal.aborted)
        setError(
          failure instanceof Error ? failure.message : 'Could not download the browser model.',
        );
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
        setProgress(undefined);
      }
    }
  };
  const test = async () => {
    const controller = new AbortController();
    pending.current?.abort();
    pending.current = controller;
    setBusy(true);
    setResult('');
    setError('');
    try {
      const response = await fetch('/api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        signal: controller.signal,
      });
      const value = await response.json();
      if (!response.ok) throw new Error(value.error ?? 'Could not check this model.');
      if (!controller.signal.aborted) setResult('Model connection checked. No articles were sent.');
    } catch (failure) {
      if (!controller.signal.aborted)
        setError(failure instanceof Error ? failure.message : 'Could not check this model.');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return (
    <section className="relay-settings" aria-label="AI provider settings">
      <h3>Model connection</h3>
      <p>
        {ai.configured
          ? `${ai.provider ? providerNames[ai.provider] : 'Selected provider'}${ai.model ? ` · ${ai.model}` : ''}`
          : (ai.message ??
            'Briefs are off. Connect a model and explicitly enable it to use summaries.')}
      </p>
      <dl className="ai-provider-list">
        {(Object.entries(providerNames) as Array<[AIProvider, string]>).map(([id, name]) => (
          <div key={id}>
            <dt>{name}</dt>
            <dd>
              <Badge tone={ai.configured && ai.provider === id ? 'positive' : 'neutral'}>
                {ai.configured && ai.provider === id
                  ? 'Configured'
                  : ai.available.includes(id)
                    ? 'Available here'
                    : 'Needs another connection'}
              </Badge>
            </dd>
          </div>
        ))}
      </dl>
      {ai.manage && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <label>
            Provider
            <select
              aria-label="AI provider"
              value={provider}
              disabled={busy}
              onChange={(event) => {
                setProvider(event.target.value as AIProvider);
                setApiKey('');
              }}
            >
              {(Object.entries(providerNames) as Array<[AIProvider, string]>).map(([id, name]) => (
                <option key={id} value={id} disabled={!ai.available.includes(id)}>
                  {name}
                  {ai.available.includes(id) ? '' : ' · Needs another connection'}
                </option>
              ))}
            </select>
          </label>
          {provider === 'byo' && (
            <>
              <Input
                label="Model API base URL"
                value={endpoint}
                disabled={busy}
                onChange={(event) => setEndpoint(event.target.value)}
                placeholder="https://provider.example/v1"
                required
                maxLength={4096}
              />
              <Input
                label="Model identifier"
                value={model}
                disabled={busy}
                onChange={(event) => setModel(event.target.value)}
                required
                maxLength={200}
              />
              <Input
                label="Model API key"
                value={apiKey}
                disabled={busy}
                onChange={(event) => setApiKey(event.target.value)}
                type="password"
                placeholder={
                  ai.hasKey ? 'Saved key · leave blank to keep it' : 'API key, if required'
                }
                autoComplete="off"
                maxLength={8192}
              />
              <p className="compose-caption">
                A saved key is kept when the server URL stays the same. This browser’s private
                library and .brew exports include the saved key.
              </p>
            </>
          )}
          <Checkbox
            label="Enable Briefs with this model"
            checked={enabled}
            disabled={busy}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          <Button type="submit" disabled={busy}>
            Save model connection
          </Button>
        </form>
      )}
      {ai.manage && (
        <>
          <Button
            variant="secondary"
            disabled={busy || !ai.nativeDownload}
            onClick={() => void download()}
          >
            Download browser model
          </Button>
          {!ai.nativeDownload && (
            <p className="compose-caption">
              <Badge tone="locked">Needs browser support</Badge> Choose your own provider above or
              open Brew in a browser with built-in AI.
            </p>
          )}
          {progress !== undefined && (
            <p role="status">Downloading browser model · {Math.round(progress * 100)}%</p>
          )}
        </>
      )}
      {!ai.manage &&
        (ai.available.includes('byo') ||
          ai.available.includes('ollama') ||
          ai.available.includes('workers-ai')) && (
          <>
            <p>
              Set BREW_AI_PROVIDER, BREW_AI_MODEL and BREW_AI_ENABLED=1 on your instance, then
              restart or redeploy it. Removing the enabled flag turns Briefs off.
            </p>
            <p>
              For your own provider, set BREW_AI_ENDPOINT to its OpenAI-compatible API base and keep
              BREW_AI_API_KEY as a host secret. Only sections you choose for Briefs are sent to that
              provider.
            </p>
            {ai.available.includes('ollama') && (
              <p>
                Ollama uses http://127.0.0.1:11434 by default. BREW_AI_ENDPOINT can point to your
                Ollama server on a trusted local network or Docker network.
              </p>
            )}
            {ai.available.includes('workers-ai') && (
              <p>
                For Workers AI, add an AI binding named AI and select a text-generation model from
                its catalog.
              </p>
            )}
          </>
        )}
      <Button variant="secondary" disabled={!ai.configured || busy} onClick={() => void test()}>
        {busy ? 'Checking model…' : 'Test model connection'}
      </Button>
      <p className="compose-caption">
        The connection test sends a fixed test sentence, without library content.
      </p>
      <a
        className="runs-button"
        href="https://github.com/tanzir71/brew/blob/main/docs/ai-providers.md"
      >
        Model setup guide
      </a>
      {result && <p role="status">{result}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
