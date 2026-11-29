# Move a private library

In a current-source browser, Node or Cloudflare build, open **Settings → Where Brew runs**. **Export .brew file** downloads
the SQLite library and a versioned manifest together. The file includes feeds,
private letters and originals, rules, Brews, saved issues, read/star state,
settings and stored credentials. Current-source exports also include complete
app-owned browser preferences, saved searches, per-view densities, Calm mode,
sidebar choice and last Brew. Raw values are preserved, including unknown fields
in reading preferences. Unrelated origin data and session Undo never travel in a
file. Unreadable browser storage fails export explicitly. Keep the export private.

Choose **Import**, select a `.brew` file, and review the current and incoming
counts. Nothing in the personal library changes until **Replace my library**.
Cancel discards the review. Reviews expire after five minutes; if the library
changes meanwhile, review the file again before replacing it.

After import, Brew reopens the library, applies the browser data and reloads
settings. Library views stay closed during recovery. The thirty-second
**Undo import** window starts when browser application is acknowledged. Undo
requires both the library and the browser data to remain unchanged, including
after reloading the page or restarting Node. Scheduled processing pauses during
this window. A newer change prevents Undo from overwriting it. A rejected Undo
offers **Keep current library**; cancellation invalidates its proof so an older
request cannot restore later. **Download
previous library** keeps an exact recovery copy available for a day. Recovery
records and snapshots expire locally and are excluded from later exports. A small
local namespace guard remains so an old tab cannot reuse imported article IDs
after recovery records expire.

Cloudflare uses the same file and review flow. SQLite file validation and construction
run in a dedicated client worker; bounded data pages move between the browser and D1.
The actual Cloudflare workflow works in Chromium and Firefox. Browser mode also
works with both OPFS and IndexedDB, including a browser-storage ↔ Node round trip.
Other unavailable modes keep their controls disabled. OPML moves RSS subscriptions and folders, rather than the
entire private library.

Use `brew-reader@0.1.3` or later, or a current source checkout, for the complete
format-two transfer workflow. Older published packages retain their original
payloads and supported file formats. Upgrade the receiving instance before
importing a newer format. For Cloudflare, redeploy with the current installer,
source checkout or the repository's Deploy to Cloudflare button.

Connections configured outside SQLite stay with their host. For example, SMTP,
IMAP, Access and Worker bindings may need setup after moving. Importing an
archive does not provision those services or create accounts.

Node keeps host activation and a pending import's Undo consistent across restart.
It updates that recovery snapshot only if the complete library still matches the
saved import before startup. A newer personal-data edit still prevents Undo, and
restart never extends the original Undo deadline. If activation fails after the
import commits, owner recovery and previous-library downloads remain available.

If an older transfer is still open after the library changes again, **Open current
library** retires that browser's stale recovery step and preserves its current
browser values. Choose which browser data to use before library views reopen.
Retired namespaces cannot restore SQL through a delayed confirmation or Undo.
This also works after the old receipt is cleaned up when the browser retains its
original library identity.

If newer SQL changes prevent Undo before browser application finishes, **Keep
current library** invalidates that Undo proof and completes the already-committed
import's browser settings. It retains the newer SQL. Lost cancellation responses
can be retried using the same saved operation. A transfer that requires a server
restart stays in recovery until it can reopen or be undone.

Transfers coordinate browser writes across tabs with Web Locks. If application
fails, keep browser storage and use recovery, retry after reload, or download the
previous library. Before replacement, Cancel removes the unused review durably.
An import's previous browser data is captured at confirmation, including the
applying tab's session Undo for recovery. Importing a legacy version-one file
applies its supported preferences and clears library-bound saved searches,
densities and last Brew; Undo restores their exact previous values.

Only the tab that captured the original recovery snapshot restores its session
Undo. Undo from another tab or browser profile restores the previous local
settings and clears session Undo. It never copies the original tab's session
data. Newer browser settings or session edits still prevent ordinary Undo from
overwriting them.

A different browser profile without the saved transfer intent can choose
**Recover in this browser**. Brew first saves and verifies this profile's own
browser data. This explicit recovery keeps the current SQL library, cancels
pending import reviews and closes the old Undo window. It then applies the
committed transfer's browser data, without copying another tab's session Undo.
It can resume after reload or a lost response. Once recovery completes, another profile
chooses whether to use the imported saved searches and browser settings, or keep
its display preferences and clear settings tied to the previous library. Session
Undo is never copied from another profile. Existing profiles stay closed if Brew
cannot verify the library before making this choice.

Before changing a profile, Brew saves and verifies an exact browser-data recovery
copy in this device's IndexedDB storage. An interrupted application resumes from
that copy after reload. A failed backup leaves current data unchanged. Previous
copies remain on this device and can be downloaded as JSON from **Where Brew
runs → Download previous browser data**. They are separate from the shared SQL
library and do not change its import or consume its Undo window. These local
copies contain app-owned browser values, including that tab's session Undo, and
exclude unrelated storage and credentials. Runtime library bindings and these
recovery copies are excluded from portable .brew files.

The same recovery choice repairs missing or unreadable local transfer details.
It preserves those raw details in the verified device backup before replacing
them. If no current transfer remains, repair keeps this browser's values and the
SQL library unchanged. A restart-required server must restart first. Storage
failures leave recovery open: download current browser data, the previous browser
copy or the previous portable library, then free space or restore storage access
and retry. Brew does not delete unrelated origin data to make room. Browser-data
downloads require readable browser storage; the previous library download remains
available when session storage cannot be read.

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
