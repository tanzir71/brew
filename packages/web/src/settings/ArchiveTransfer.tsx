import { useId, useRef } from 'react';
import type { Capabilities } from '@brew/core/types/capabilities';
import { useArchiveTransfer } from '../hooks/useArchiveTransfer';
import { runAssets } from '../components/figmaAssets';
import { Badge } from '../components/Badge';
import { Button } from '../components/controls';
import { ModalSheet } from '../components/Sheet';
import { BrowserRecovery } from './BrowserRecovery';

const rows = [
  ['feeds', 'Feeds'],
  ['articles', 'Articles and letters'],
  ['rules', 'Rules'],
  ['brew_configs', 'Brews'],
  ['brews', 'Saved issues'],
] as const;
export function ArchiveTransfer({ capabilities }: { capabilities?: Capabilities }) {
  const flow = useArchiveTransfer(capabilities);
  const returnFocusRef = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null),
    id = useId();
  const changing = flow.busy === 'confirm' || flow.busy === 'undo';
  return (
    <>
      <div className="runs-transfer" id="library-transfer">
        <button
          type="button"
          className="runs-button runs-button--primary"
          disabled={!flow.canExport || Boolean(flow.busy) || Boolean(flow.pending)}
          onClick={() => void flow.exportFile()}
          data-brew-action="export-library"
        >
          <img src={runAssets.download} alt="" />
          Export .brew file
        </button>
        <button
          ref={returnFocusRef}
          type="button"
          className="runs-button"
          disabled={!flow.canImport || Boolean(flow.busy) || Boolean(flow.pending)}
          onClick={flow.show}
          data-brew-action="import-library"
        >
          <img src={runAssets.upload} alt="" />
          Import
        </button>
        {(!flow.canExport || !flow.canImport) && (
          <a href="#setup-data" className="runs-transfer-help brew-compact-control">
            <Badge tone="warning">Needs setup</Badge>Set up
          </a>
        )}
        <span>
          {flow.busy === 'export'
            ? 'Exporting…'
            : flow.lastExport && Number.isFinite(Date.parse(flow.lastExport))
              ? `Last export: ${new Date(flow.lastExport).toLocaleDateString()}`
              : 'No exports yet'}
        </span>
      </div>
      <BrowserRecovery />
      {flow.error && !flow.open && (
        <div role="alert" className="source-error">
          <p>{flow.error}</p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => (flow.pending ? flow.show() : void flow.retry())}
          >
            {flow.pending
              ? 'Check transfer result'
              : flow.name
                ? 'Retry archive review'
                : 'Retry export'}
          </Button>
        </div>
      )}
      {flow.pending && !flow.open && !flow.error && (
        <p role="status" className="source-message">
          A library transfer is still finishing.{' '}
          <Button size="sm" variant="secondary" onClick={flow.show}>
            View transfer
          </Button>
        </p>
      )}
      {flow.recovering && (
        <p role="status" className="source-message">
          Checking recent library transfers…
        </p>
      )}
      {flow.historyError && (
        <div role="alert" className="source-error">
          <p>{flow.historyError}</p>
          <Button size="sm" variant="secondary" onClick={flow.refresh}>
            Check transfers again
          </Button>
        </div>
      )}
      {flow.receipt && (
        <section className="source-message" aria-label="Library transfer result" aria-live="polite">
          <p>{flow.receipt.status === 'undone' ? 'Library import undone.' : 'Library imported.'}</p>
          {flow.canUndo && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void flow.undo()}
              disabled={Boolean(flow.busy)}
              data-brew-action="undo-library-import"
            >
              Undo import
            </Button>
          )}
          {flow.staged ? (
            <button
              type="button"
              className="brew-compact-control"
              onClick={() => void flow.previousFile()}
              disabled={Boolean(flow.busy) || Boolean(flow.pending)}
            >
              Download previous library
            </button>
          ) : (
            <a
              className="brew-compact-control"
              href={`/api/archive/${flow.receipt.id}/previous.brew`}
              download
            >
              Download previous library
            </a>
          )}
        </section>
      )}
      <ModalSheet
        open={flow.open}
        title={flow.receipt && !flow.review ? 'Library transfer' : 'Import .brew file'}
        description="A .brew file contains your private library, including letters and credentials. Keep it somewhere private."
        onClose={() => {
          if (flow.receipt && !flow.review && !flow.pending) flow.reopen();
          else void flow.cancel();
        }}
        returnFocusRef={returnFocusRef}
        initialFocusRef={input}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() =>
                flow.receipt && !flow.review && !flow.pending ? flow.reopen() : void flow.cancel()
              }
            >
              {flow.pending ? 'Close' : flow.receipt && !flow.review ? 'Open library' : 'Cancel'}
            </Button>
            {flow.review && (
              <Button
                onClick={() => void flow.confirm()}
                disabled={Boolean(flow.busy)}
                data-brew-action="confirm-library-import"
              >
                {changing ? 'Replacing library…' : 'Replace my library'}
              </Button>
            )}
          </>
        }
      >
        {!flow.pending && !flow.receipt && (
          <div className="mb-4">
            <label htmlFor={id} className="block text-sm font-semibold">
              Brew archive
            </label>
            <input
              ref={input}
              id={id}
              type="file"
              accept=".brew,application/vnd.brew+zip,application/zip"
              className="brew-input mt-2 min-h-10 w-full max-w-full text-sm"
              disabled={Boolean(flow.busy)}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                if (file) void flow.preview(file);
              }}
            />
          </div>
        )}
        {flow.name && <p className="break-words text-sm">{flow.name}</p>}
        {flow.busy && (
          <p role="status" className="source-message">
            {flow.busy === 'review'
              ? 'Reading the archive…'
              : flow.busy === 'confirm'
                ? 'Replacing the library. Keep this page open…'
                : flow.busy === 'undo'
                  ? 'Restoring the previous library…'
                  : flow.busy === 'previous'
                    ? 'Downloading the previous library…'
                    : 'Exporting the library…'}
          </p>
        )}
        {flow.review && (
          <>
            <p className="mt-3 text-sm">
              Replace this library with the archive from{' '}
              {new Date(flow.review.createdAt).toLocaleDateString()}.
            </p>
            <table
              className="mt-4 w-full text-left text-sm"
              aria-label="Library replacement review"
            >
              <thead>
                <tr>
                  <th scope="col" className="py-2">
                    Content
                  </th>
                  <th scope="col">Current</th>
                  <th scope="col">Archive</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(([key, label]) => (
                  <tr key={key} className="border-t border-line">
                    <th scope="row" className="py-2 font-normal">
                      {label}
                    </th>
                    <td>{flow.review!.current[key] ?? 0}</td>
                    <td>{flow.review!.incoming[key] ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-4 text-sm">
              Undo is available for 30 seconds while the library stays unchanged. Your previous
              library can be downloaded for a day. Scheduled work pauses during the Undo window.
            </p>
            <p className="mt-2 text-sm text-soft">
              Connections tied to this host may need setup after moving.
            </p>
          </>
        )}
        {flow.error && (
          <div role="alert" className="source-error">
            <p>{flow.error}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              {flow.receipt && !flow.pending ? (
                <>
                  <Button size="sm" variant="secondary" onClick={flow.applyPreferences}>
                    Retry preferences
                  </Button>
                  <Button size="sm" onClick={flow.reopen}>
                    Open library
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={Boolean(flow.busy)}
                  onClick={() => void flow.retry()}
                >
                  {flow.pending ? 'Retry same operation' : 'Retry archive review'}
                </Button>
              )}
              {flow.pending && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={Boolean(flow.busy)}
                  onClick={() => void flow.check()}
                >
                  Check transfer result
                </Button>
              )}
            </div>
          </div>
        )}
      </ModalSheet>
    </>
  );
}
