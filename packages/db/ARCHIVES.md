# Portable library archive

The `.brew` format is a stored ZIP32 with exactly `manifest.json` and
`library.sqlite`. Version 1 uses UTF-8 JSON and a canonical SQLite file. The
manifest records the creation time, originating target, ordered SQL migration
names, database byte length and SHA-256, and optional local UI preferences.
The two ZIP entries also have CRC32 checksums. Keep the original export:
encrypted or recompressed ZIPs are unsupported.

`packages/core/src/archive.ts` validates the container, manifest and SQLite
header without platform dependencies. Checksums detect corruption; they do
not establish that an archive is trusted. A target must additionally admit
the exact canonical schema and migration prefix, check SQLite integrity and
foreign keys, and reconstruct rows using its own trusted migrations.

`archive-sql.ts` moves personal tables and SQLite sequence high-water marks.
FTS is rebuilt by canonical article triggers. Runtime identities, transfer
staging and migration-ledger rows are not personal data: the destination
creates them locally. The manifest still records the source migration prefix,
which must agree with the source SQLite ledger. Version 1 admits migration 19
and later known prefixes, and upgrades them before replacing current data.

Node's `inspectNodeArchive` and the dedicated browser `WasmArchives` worker
validate and normalize an archive independently of the live library. Inspection
never mutates the destination. Replacement is a private primitive requiring
exclusive owner admission. It checks the complete table/column layout, values
and sequences, then deletes and restores rows in one actual SQL transaction.
An import failure rolls back rows, FTS and the library identity together.
IndexedDB replacement also waits for its durable snapshot; a failed save
restores the last acknowledged SQLite image.

A successful replacement rotates the destination identity. Existing native
connections, cached statements and browser service scopes then reject access
until reopened. Native read admission and the query share one SQLite snapshot;
temporary triggers guard writes. A native iterator retains its checked snapshot
until exhausted or returned. Browser transactions check admission inside their
existing storage-worker queue. Reopening creates a fresh service scope.

Node and browser mode expose owner-only export, file review, confirmed replacement, durable Undo
and previous-library download through the shared capability-gated settings UI.
Before/after snapshots and receipts live in the private transfer tables. Reviews
expire after five minutes and reject changes since review. Import and Undo each
replace the full personal library and their receipt in the same transaction.
Undo lasts thirty seconds and refuses to overwrite newer changes; previous
libraries remain downloadable for a day. Retried confirmations reuse the saved
receipt, including after a process restart or page reload. A permanent local
namespace guard survives receipt cleanup, so expired backups cannot re-admit
obsolete browser writes.

Node swaps the entire service graph after replacement. HTTP requests retain
their original graph; old native connections and cached statements cannot act
on the new identity. The app's fetch transport also retains its library identity:
an old tab's requests cannot use reused IDs after import. Imported libraries
require that identity on browser writes. Scheduled processing pauses during the
Undo window. Target-owned activation settings join the after-snapshot before
the success response. Article/letter/Brew/preview reading surfaces sanitize HTML
again at the DOM; archived display content and raw originals stay unchanged.

Initial Node startup checks the current complete receipt's exact rows and
sequence high-water marks before constructing the runtime. In one native
transaction, reconcile legitimate host activation with its saved after image
only when that pre-startup comparison permits Undo. Never reconcile over a newer
personal write or a recovery-only/expired receipt, and never reset its deadline.
Activating an existing inbound address uses UPDATE rather than a conflicting
AUTOINCREMENT upsert, so repeated startup and Undo do not advance its sequence.

Browser transfer runs in the owning page, outside the worker whose HTTP and fetch
operations must drain. After admission it retires the old public database wrapper,
rebinds the connection identity while keeping its Web Lock, and opens a fresh
service graph. Its local Request adapter retains observed origin and fetch-site
headers for the same owner checks; those private objects never go to the network.
Initialization defers lease recovery and scheduling until Undo expires.

The actual Chromium/Firefox × OPFS/IndexedDB owner workflow and
storage-to-Node-to-storage round trip exist. The Cloudflare owner workflow also
exists in current source builds, including client-side file processing and reload
Undo. The remaining client-state portability audit is open. A raw SQLite download
or OPML export is not equivalent to this feature.

The client-state extension is under implementation. The file codec and isolated
native/WASM inspectors understand explicit format version 2, which adds a
versioned snapshot of app-owned local-storage strings. This includes saved
searches (without a per-search truncation limit), per-view density, Calm mode,
sidebar state, the last Brew and complete reading-preference JSON. Runtime
transfer markers, relay credentials and unrelated origin storage are excluded.
Session saved-search Undo is permitted only in a recovery snapshot, never in a
portable file. An empty snapshot is authoritative; an absent snapshot remains a
legacy version-one file. Raw JSON string values retain NUL, Unicode and lone
UTF-16 surrogates. The encoded snapshot limit is 32 MiB, with explicit rejection
rather than truncation. Version-one manifests retain their 64 KiB limit.

`ArchiveClientStateStore` stages this extension in the existing private archive
tables. It retains only bounded parser progress in the job manifest and stores
original encoded bytes in pieces of at most 32 KiB, with at most eight pieces
per operation. Native SQLite, WASM and D1 use the same admission logic; writes,
progress and completion commit together in one database transaction. Invalid,
out-of-order or changed retry pieces cannot complete a snapshot. Nonce retries
recover immutable results. Upload writes require the originating library
identity, while completed recovery copies remain readable after replacement.
Snapshots expire after a day and remain excluded from personal-library exports.
No imported SQL or new database migration is involved.

Browser capture fails on unreadable or changing storage instead of claiming a
successful empty snapshot. Application replaces only the owned keys, checks the
result, and attempts to restore the original values on failure. It returns the
original snapshot and both errors if rollback also fails. The caller must hold
the origin transfer lock and retain a durable recovery copy until client
acknowledgement. Current-source owner views opt into `clientProtocol: 1` and
export version two on Node, browser and Cloudflare. Older callers can continue
using version one; version-two import without the recovery protocol returns 501. The raw native replacement primitive also refuses version two, rather than
silently discarding client state.

`/api/archive/client-state/:id` provides bounded owner-only admission and paging.
Reviews retain a small descriptor and an immutable incoming-state reference;
no full client snapshot enters a D1 JSON cell. Confirmation binds a recovery
snapshot captured immediately before the mutation. Replacement, identity and
the pending receipt commit together. Persisted origin intent and the Web Lock
gate views and all product-owned browser writes until application and exact-byte
acknowledgement. Reload and lost responses use the same durable receipt. The
acknowledgement starts the thirty-second Undo window. Conditional Undo compares
both SQL and browser state, restores the confirmation-time snapshot and requires
another acknowledgement. Session Undo is recovery-only. Linked snapshots remain
available for the receipt recovery window; normal expiry still bounds retention.

Ordinary browser writes queue under the origin lock. A retained transfer
generation rejects an old queued write even after the applying tab removes its
intent. Preference inputs show the requested choice immediately and expose a
saving state; read-on-scroll and other behavior use confirmed storage values.

Cancel leaves a durable tombstone so lost DELETE responses can be retried and a
delayed Cloudflare upload cannot recreate its nonce. Cancelling an uncommitted
client Undo atomically checks that the import is still complete and invalidates
that attempt's state proof. A committed Undo must finish recovery instead.
The remaining target activation/profile audit still keeps the M15 all-target
archive criterion open.

`CloudflareArchiveSnapshots` captures the personal tables,
typed row descriptors, sequence high-water marks and text byte pieces in one
native D1 transaction. Migration 21 stores pieces in the private
`__brew_archive_cells` table; no piece exceeds 32 KiB. This avoids expanding a
large, quote-heavy original into a JSON storage row. The bounded row/cell readers
support later client-side construction of the same canonical SQLite archive.
Repeated snapshot nonces recover the existing immutable result.

The replacement primitive verifies its ready snapshot and row types, restores
personal rows and FTS, preserves personal sequence history and D1's own ledger
sequence, and rotates identity in one batch. `CloudflareArchiveJournal` adds
nonce-bound upload, immutable review, exact before/current comparison, confirmed
replacement, receipt recovery, thirty-second conditional Undo and a one-day
previous-library download. Concurrent retries recover the same saved result.
Late failures roll back personal rows, search, identity and receipt together.

The shared API exposes an owner-only staged transport. The existing settings
flow selects it through capabilities rather than target-name branches. The same
pinned client SQLite worker verifies checksum/schema/ledger/integrity, upgrades
older supported images and constructs the canonical portable file. Neither the
Worker nor D1 executes imported DDL or holds the full SQLite file in memory.
Chunks retain text bytes, including NUL and multibyte boundaries. Row pages have
at most 64 descriptors; byte pages span fields and rows, with at most 512 records
and 256 KiB of original bytes. Hex JSON requests are bounded to 600 KiB. Native
inserts bind at most 96 values per statement. The client checks page order,
contiguity, lengths and UTF-8 before creating a file. This avoids one HTTP request
per text field for larger libraries. Expired staging and recovery copies are
cleaned when the next export or upload begins; expired backups are not shown by
the recent-receipt endpoint.

Every adapter in a Cloudflare invocation shares one captured library identity.
A read-only JSON-path precondition and the actual queries run in the same atomic
batch through the primary binding. Cached statement reads/writes and statements
passed to another storage instance keep their originating scope. The unused
unfenced Drizzle handle is removed; direct statement `raw()` is unsupported—use
the guarded `all()` port. Reads do not write namespace markers. The initial
identity read is counted in the existing fifty-call budget, and its prepared
guard is reused. Cron checks the remaining Undo window before initialization or
processing and abandons obsolete invocations after replacement.

The native Worker tests cover byte-exact NUL/Unicode originals, a 1.2 MB text
cell whose JSON encoding would exceed 2 MB, a portable native SQLite round trip,
idempotent snapshot recovery, late rollback, FTS, expiry and stale scopes. D1
still needs space for staging and recovery copies; failures must leave the
personal library unchanged. No general Free-plan CPU claim follows from these
local runtime checks. The design relies on the documented
[D1 batch and primary-binding behavior](https://developers.cloudflare.com/d1/worker-api/d1-database/)
and [D1 limits](https://developers.cloudflare.com/d1/platform/limits/); `dump()`
is restricted to alpha-era databases and is not used.

The dedicated archive worker's asset policy permits WASM compilation. The app
and ordinary scripts retain their existing policy without JavaScript eval.
Network workers use their own response policy; see the browser documentation for
[worker CSP](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers#content_security_policy)
and [WASM script policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/script-src#unsafe_webassembly_execution).

After building the native app, run `npm run cloudflare:archive:verify` for the
actual Chromium/Firefox → owner Access → Worker → D1 → client SQLite flow.
It uses an isolated native test harness, records screenshots/downloads privately,
checks every request against the existing fifty-call ceiling, and never deploys
or changes an account. The published npm artifacts are unchanged; current-source
deployment is required for this checkpoint.

Run the independent runtime check after building Node and the browser module:

```powershell
npx tsc -p tsconfig.server.json
npm run build:browser
node scripts/verify-browser-archives.mjs
```

The check uses an isolated HTTP origin, actual dedicated workers and both
OPFS and IndexedDB. It writes its private test artifacts under
`test-results/browser-archives`; do not publish them.

### Browser-profile association

The frontend binds its browser values to the epoch reported with capabilities.
The importing profile binds only after exact client-state acknowledgement. A
different profile waits while server recovery is pending, then makes an explicit
choice before library views/tools mount: apply the imported portable local values,
or keep global display preferences and clear saved searches, densities, last Brew,
last export and session Undo. Never adopt another profile's session recovery data.
The shared library and its receipt are unchanged by this choice.

Application uses the same origin lock, generation fence and durable intent gate.
Before intent/application, a strict IndexedDB transaction commits a verified exact
before/after recovery copy on that device. An interrupted local application can
resume without rereading the server snapshot. Check the current server epoch
before and after application; bind only the verified epoch before clearing the
intent. If another replacement supersedes adoption, returning to the choice
restores the saved before image and retains the old association. Recovery copies
are retained locally and explicitly downloadable, not exported with a library.
No new server table, migration, account or shared-profile acknowledgement is used.

### Abandoning obsolete or rejected recovery

`GET /api/archive/client-state/identity` is an owner-only, private/no-store control
read with an empty JSON body and the current `X-Brew-Library-Epoch` header. Like
other archive-control reads, it reports current identity without upgrading an old
mounted view. It avoids building a full receipt or comparing personal rows just
to check identity. It uses the existing owner boundary on every target, including
Cloudflare, whose public health check deliberately does not open a library.

Before preparing a saved operation or applying its receipt, compare its namespace
to this control read. A completed receipt from a retired namespace cannot apply
old browser data. The user can retire the stale local intent with its current
browser values unchanged, then make the usual profile-data choice. If retention
already removed the receipt, a retained intent/profile epoch can still establish
that its namespace retired. Restart-required receipts remain gated; do not treat
an activation failure as a newer successful transfer. Missing current-namespace
receipts do not authorize blindly dropping an intent.

Cancellation of an uncommitted Undo proof requires a complete import and excludes
its linked before/incoming/after/acknowledgement references. It also works before
client acknowledgement and against a complete import in a retired namespace.
The proof tombstone, its compare-and-set guard and byte-piece deletion commit
atomically; a missing/partial proof is invalidated too. A committed Undo remains
uncancellable. Cloudflare retains the current invocation's namespace fence while
comparing the old parent job's exact state/epoch/manifest. No personal row, shared
receipt or library identity is replaced by proof cancellation.

When a newer personal-row write rejects pre-acknowledgement Undo, cancelling its
proof returns the local intent to confirmation/application of the same durable
receipt. Its idempotent confirmation does not write imported SQL again. Apply and
acknowledge browser data while preserving the newer SQL. A cancelled review whose
status returns 404 can still retry its idempotent DELETE after a lost response;
the cancelled parent nonce prevents its old confirmation from reviving.

### Session ownership during Undo

Before confirmation, the applying tab persists and verifies a session-only runtime
association between the import ID and its exact before-state reference. This
association is excluded from capture and portable exports. Only that tab restores
the session entry during Undo. Other tabs/profiles apply the exact local projection
of the before image and clear session Undo. A missing association defaults to local
values only; it never infers ownership from shared localStorage or server data.
When another tab resumes application it uses a new acknowledgement nonce, so a
previous partial full-state proof cannot be mixed with a portable proof.

Canonical state admission orders all local entries before the single supported
session entry. The shared SQLite/WASM/D1 comparison accepts an exact full image or
its exact local projection for an Undo acknowledgement, including idempotent
scope-equivalent acknowledgements after another tab finishes. It checks entry
counts, completed stream scopes, complete piece counts and every prefix byte via
indexed BLOB substrings, including an empty local image and split closing bytes.
It never assembles the whole snapshot in a Worker. A different local value, omitted
local key or foreign session entry is rejected. The same projection is allowed for
the before proof during pre-acknowledgement Undo recovery. Ordinary Undo after
acknowledgement keeps its existing exact comparison with the applied snapshot, so
newer local or session edits still prevent replacement. Linked full recovery copies
remain unchanged and retained.

### Explicit owner recovery

Targets advertise `libraryTransfer.recovery: 1` only when their owner ports
support recovery. `POST /api/archive/:id/recover` (or its staged counterpart)
requires the exact current epoch and complete/undone status. It atomically marks
the receipt recovery-only and retires reviews/uploads already admitted in that
namespace. It never replaces personal SQL or acknowledges browser application.
An acknowledgement racing the owner's backup is accepted, but its old Undo
window closes. An idempotent retry returns the same claim without cancelling
newer reviews. Exact application acknowledgement still follows the existing
stream comparison. Recovery-only receipts cannot Undo or gain another window.

`POST /api/archive/repair` (also staged) takes a fresh operation ID and current
epoch. It repairs origin coordination when no pending client application remains,
including legacy receipts or a missing receipt. It closes current import Undo,
retires admitted reviews and retains a nonce ledger atomically. It never writes
browser values, personal rows or library identity. The backend rejects repair
while client application is pending, so missing origin details cannot silently
acknowledge it. Native/WASM transactions and guarded D1 batches provide the same
contract; a failed WASM save restores the prior acknowledged image. Node/browser
activation failure rejects both operations until restart/reopen.

The UI obtains a fresh owner identity and saves/verifies this device's exact
before/after values, raw previous intent and tab association in IndexedDB before
persisting a small recovery intent or sending either mutation. A failed backup
or intent write sends no claim. Reload retries the saved operation; source backups
remain downloadable. A different tab/profile never receives the originating
tab's session data. No automatic recovery claims ownership of a missing intent.

Transfer actions queue on the origin Web Lock before reading/applying their
operation. A stale renderer never recreates a cleared intent; after admission it
reopens the current library if another tab already completed recovery. Live-peer
completion and interrupted recovery after closing the originating tab are both
covered, including exact session isolation and a durable reload.

Current-namespace cancellation and repair control nonces survive ordinary backup
expiry, preventing delayed confirmation/upload or a lost-response repair retry
from reviving old work or cancelling newly reviewed work. Their payloads do not
contain personal snapshots; obsolete namespaces may clean them up after the
permanent identity fence applies. New file reviews and staged-upload admission
require the observed library epoch, while existing recovery control reads and
mutations use their own durable guards. Backups retain their existing finite
download lifetime; retaining a control nonce does not retain an expired library.
