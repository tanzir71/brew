# Move a private library

In browser or Node mode, open **Settings → Where Brew runs**. **Export .brew file** downloads
the SQLite library and a versioned manifest together. The file includes feeds,
private letters and originals, rules, Brews, saved issues, read/star state,
settings and stored credentials. Supported browser preferences travel with it
when browser storage is available. Keep the export private.

Choose **Import**, select a `.brew` file, and review the current and incoming
counts. Nothing in the personal library changes until **Replace my library**.
Cancel discards the review. Reviews expire after five minutes; if the library
changes meanwhile, review the file again before replacing it.

After import, Brew reopens the library and reloads settings. **Undo import**
is available for thirty seconds while the library remains unchanged, including
after reloading the page or restarting Node. Scheduled processing pauses during
this window. A newer change prevents Undo from overwriting it. **Download
previous library** keeps an exact recovery copy available for a day. Recovery
records and snapshots expire locally and are excluded from later exports. A small
local namespace guard remains so an old tab cannot reuse imported article IDs
after recovery records expire.

Cloudflare still shows transfer controls as unavailable while its adapter is
being completed. The actual browser workflow works in Chromium and Firefox
with both OPFS and IndexedDB, including a browser-storage ↔ Node round trip;
this does not yet mean every target has a complete transfer workflow. OPML moves RSS
subscriptions and folders, rather than the entire private library.

Connections configured outside SQLite stay with their host. For example, SMTP,
IMAP, Access and Worker bindings may need setup after moving. Importing an
archive does not provision those services or create accounts.

Node accepts uploads up to 256 MiB by default. To change the limit, set
`BREW_ARCHIVE_MAX_UPLOAD_BYTES` to an integer from 512 to 4294967295 before
starting Node. Choose a limit that fits the host's available memory; archive
validation and normalization use in-memory SQLite images. The settings UI
checks the receiving instance's advertised limit before uploading.

Transfer endpoints use the existing owner deployment boundary: loopback or the
configured public host, same-origin mutations, no cross-site requests, and no
scoped Reader/MCP credentials. Downloads are private and uncached. Full details
for adapters are in [the archive contract](../packages/db/ARCHIVES.md).
