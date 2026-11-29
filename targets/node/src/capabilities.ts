import type { Capabilities } from '../../../packages/core/src/types/capabilities.js';

export function nodeCapabilities(): Capabilities {
  return {
    mode: 'node',
    fetch: 'direct',
    // The scheduler checks adaptive per-feed due times once a minute.
    backgroundFetch: { kind: 'always', everyMinutes: 1 },
    inboundMail: null,
    emailDelivery: null,
    readerApi: false,
    mcp: 'stdio+http',
    agentAccess: true,
    webmcp: false,
    ai: { available: ['byo', 'ollama'], configured: false, enabled: false, state: 'off' },
    readState: 'server',
    publicCopy: true,
    feedPrivacy: true,
    outputs: { twins: true, feed: true, webhook: true },
    actions: { undo: true },
  };
}
