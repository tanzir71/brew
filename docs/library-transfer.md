# Move a private library

In browser, Node or a current-source Cloudflare build, open **Settings → Where Brew runs**. **Export .brew file** downloads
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

Cloudflare uses the same file and review flow. SQLite file validation and construction
run in a dedicated client worker; bounded data pages move between the browser and D1.
The actual Cloudflare workflow works in Chromium and Firefox. Browser mode also
works with both OPFS and IndexedDB, including a browser-storage ↔ Node round trip.
The remaining client-state portability audit is open; other unavailable modes keep
their controls disabled. OPML moves RSS subscriptions and folders, rather than the
entire private library.

The published `brew-reader@0.1.1` package retains its original verified payload.
To deploy this Cloudflare checkpoint, use the current source checkout or the
repository's Deploy to Cloudflare button.

Connections configured outside SQLite stay with their host. For example, SMTP,
IMAP, Access and Worker bindings may need setup after moving. Importing an
archive does not provision those services or create accounts.

Node accepts uploads up to 256 MiB by default. To change the limit, set
`BREW_ARCHIVE_MAX_UPLOAD_BYTES` to an integer from 512 to 4294967295 before
starting Node. Choose a limit that fits the host's available memory; archive
validation and normalization use in-memory SQLite images. The settings UI
checks the receiving instance's advertised limit before uploading.
Browser and Cloudflare currently advertise a 256 MiB file limit. D1 also has its
own database, row and value limits; imports never truncate data to fit them. Keep
the archive and use Node or browser mode if the receiving D1 database cannot store it.

Transfer endpoints use the existing owner deployment boundary: loopback or the
configured public host, same-origin mutations, no cross-site requests, and no
scoped Reader/MCP credentials. Downloads are private and uncached. Full details
for adapters are in [the archive contract](../packages/db/ARCHIVES.md).
