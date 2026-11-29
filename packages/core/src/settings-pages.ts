import type { Capabilities } from './types/capabilities.js';
export const settingsSections = [
  'general',
  'reading',
  'runs',
  'newsletters',
  'agents',
  'apps',
  'data',
] as const;
export type SettingsSection = (typeof settingsSections)[number];
export type SetupTopic =
  'newsletters' | 'delivery' | 'apps' | 'agents' | 'briefs' | 'data' | 'fetch' | 'outputs';
export const settingsTitles: Record<SettingsSection, string> = {
  general: 'General settings',
  reading: 'Reading settings',
  runs: 'Where Brew runs',
  newsletters: 'Newsletters by email',
  agents: 'Agent access',
  apps: 'Apps & sync',
  data: 'Data & backup',
};
export function settingsSection(path: string): SettingsSection | null {
  const name = path.startsWith('/settings/') ? path.slice(10) : '';
  return settingsSections.find((section) => section === name) ?? null;
}
export const settingsHref = (section: SettingsSection) => '/settings/' + section;
export const browserSettingsFields = {
  general: [
    { title: 'Theme', choices: ['System theme', 'Light theme', 'Dark theme'] },
    { title: 'Image privacy', choices: ['Private images', 'Load images directly'] },
    { title: 'Default landing page', choices: ['Start at Brew', 'Start at Reader'] },
  ],
  reading: [
    { title: 'Open articles', choices: ['Open in overlay', 'Open in pane'] },
    { title: 'Read on scroll', choices: ['Off', 'On'] },
    { title: 'Reader font', choices: ['Serif', 'Sans'] },
    { title: 'Reader width', choices: ['Narrow', 'Wide'] },
    { title: 'Reader line height', choices: ['Relaxed', 'Compact'] },
  ],
} as const;
const guides: Record<SetupTopic, { title: string; description: string; steps: string[] }> = {
  outputs: {
    title: 'Publishing outputs',
    description: 'Choose how to read and share a finished Brew.',
    steps: [
      'Read saved issues in Brew and use Compose to preview the Web, Email and Atom versions.',
      'Published feeds and webhook delivery are unavailable on this copy. Their controls keep your saved preferences.',
      'When a publishing connection is available, enable its channel in Schedule & delivery.',
    ],
  },
  newsletters: {
    title: 'Newsletters by email',
    description: 'Keep newsletters in your own library, beside your feeds.',
    steps: [
      'Use a dedicated mailbox, an inbound mail webhook, or Cloudflare Email Routing.',
      'For a browser or published copy, subscribe to a private email-to-feed URL.',
      'When mail is connected, your private address appears in Newsletters.',
    ],
  },
  delivery: {
    title: 'Emailing your Brew',
    description: 'Send a finished issue through a mail service you control.',
    steps: [
      'On a Node instance, set BREW_SMTP_HOST, BREW_SMTP_FROM and BREW_PUBLIC_URL, plus your SMTP TLS/authentication settings, then restart Brew. See the outbound delivery guide in the README.',
      'For Resend on Node or Cloudflare, set BREW_RESEND_API_KEY and BREW_RESEND_FROM, plus BREW_PUBLIC_URL. Store the key as a secret and restart Node or redeploy the Worker.',
      'Choose an email recipient in Compose → Schedule & delivery.',
      'Use “Send a test now” before turning on scheduled delivery.',
    ],
  },
  apps: {
    title: 'Apps & sync',
    description: 'Read your library in Reeder, NetNewsWire or Unread.',
    steps: [
      'Use an instance with Google Reader API or Fever support.',
      'Create an app password and enter this instance’s URL in your reader.',
      'In NetNewsWire, choose a FreshRSS account. Read and starred states stay in sync.',
    ],
  },
  agents: {
    title: 'Agent access',
    description: 'Give an agent scoped access to the same library you read.',
    steps: [
      'Use an instance with an MCP server.',
      'Create a read-only token first; add write access only when you need it.',
      'Connect your agent to /mcp. Review changes in the action log and use Undo when needed.',
      'For in-page tools, set BREW_WEBMCP=1 and restart your Node instance, then enable In-page tools in Agent access. Use HTTPS or localhost.',
    ],
  },
  briefs: {
    title: 'Briefs (AI summaries)',
    description:
      'Briefs are off by default. No articles are sent to a model until you turn them on.',
    steps: [
      'Choose an available model: your own provider, Ollama, Workers AI, or a browser model.',
      'Keep your provider key on your own instance.',
      'Choose Brief in a Compose section. Every summary links back to its sources.',
    ],
  },
  data: {
    title: 'Data & backup',
    description: 'Keep a copy of your data before moving Brew.',
    steps: [
      'Export OPML to move subscriptions and folders between readers.',
      'On a Node instance, run npm run backup to back up the SQLite database.',
      'A complete .brew export is unavailable on this copy. Keep your database backup and OPML file.',
    ],
  },
  fetch: {
    title: 'Fetching feeds',
    description: 'A browser needs help fetching sites that do not allow direct requests.',
    steps: [
      'Configure a relay URL or a compatible extension for browser fetching.',
      'Keep Brew open for background checks in a browser.',
      'For checks while your browser is closed, use a server instance or a scheduled published copy.',
    ],
  },
};

export function setupGuide(topic: SetupTopic, capabilities?: Capabilities) {
  const guide = guides[topic];
  const steps =
    topic === 'data' && capabilities?.libraryTransfer?.export
      ? [
          'Export one .brew file to keep your library, rules, Brews, settings and supported browser preferences together. The file includes private letters and credentials.',
          'Use the transfer controls in Where Brew runs to choose an archive, review the current and incoming content, then confirm replacing the library.',
          'Undo is available for 30 seconds while the restored library remains unchanged. The previous library can also be downloaded for a day.',
          'Connections tied to a host may need setup after moving. Other copies enable transfer only when they support it.',
        ]
      : topic === 'outputs'
        ? [
            capabilities?.outputs?.twins
              ? 'Open a saved issue and use its Markdown or JSON link in the Read rail.'
              : 'Issue text formats need a supported instance. Read saved issues in Brew or preview them in Compose.',
            capabilities?.outputs?.feed
              ? 'Enable Atom and JSON feed in Schedule & delivery, then subscribe using the Read rail’s Atom feed link. Turning the channel off disables the subscription.'
              : 'Issue feeds need a supported instance. You can preview an Atom issue in Compose.',
            capabilities?.outputs?.webhook
              ? 'Enable Webhook in Schedule & delivery and choose its destination.'
              : 'Webhook delivery needs setup on this instance.',
          ]
        : guide.steps;
  return { ...guide, steps };
}
