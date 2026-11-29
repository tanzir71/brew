import type { BrewDatabase } from '../db/database.js';
import type { NodeInboundConfig } from '../inbound-config.js';
import { normalizeNewsletterSender } from '../../../../packages/core/src/newsletter-mime.js';

export function activateInboundAddress(
  database: BrewDatabase,
  config?: NodeInboundConfig | null,
): void {
  database.sqlite.transaction(() => {
    database.sqlite.prepare('UPDATE inbound_addresses SET active=0 WHERE active<>0').run();
    if (config) {
      const address = normalizeNewsletterSender(config.address),
        mechanism = config.kind === 'imap' ? 'imap' : 'webhook';
      const existing = database.sqlite
        .prepare('UPDATE inbound_addresses SET mechanism=?,active=1 WHERE address=?')
        .run(mechanism, address);
      // A conflicting AUTOINCREMENT upsert still advances sqlite_sequence.
      if (!existing.changes)
        database.sqlite
          .prepare('INSERT INTO inbound_addresses(address,mechanism,active) VALUES(?,?,1)')
          .run(address, mechanism);
    }
  })();
}
