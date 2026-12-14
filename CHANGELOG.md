# Changelog

## v0.2.1 — unreleased

- **DSH 0.3.0-rc.1 compatibility**: `engines.dsh` is now `^0.3.0-rc.1`, so the
  profile no longer refuses the bundle with `incompatible-version`. The check
  was stale, not the code: the host half uses only the slot, locale and
  web-server seams, and the client half keeps `react` external, uses no removed
  React 19 APIs (`ReactDOM.render`, `findDOMNode`, string refs, legacy context,
  `defaultProps`), and reads `useRef` with an argument.
- **React 19 toolchain**: `react`/`@types/react`/`@types/react-dom` move to
  19.3 so `tsc` checks the same types the browser provides.
- **Fixed in the same release**: 0.2.0 wired the Attachments header button but
  never mounted the drawer component, so the button did nothing. The live GUI
  test now opens the drawer, deletes an attachment, deletes a message and sends
  a file by host path against the running 0.3.0-rc.1 instance.
- No runtime API migration was needed; the guides `react-19-client-runtime`,
  `client-packages-dynamic-plugins`, `responsive-standard-props`,
  `hoc-slot-children-outlet` and `cordis-emit-error-isolation` were checked
  against this plugin and none reaches a surface it uses.

## v0.2.0 — unreleased

- **Attachment manager**: a drawer off the chat header lists every file across
  every peer — sent and received — with direction/name search, time/size sorting,
  totals and a jump back to the message. Received rows offer Save a copy, Show
  folder and Delete file; sent rows offer the original location when the host
  knows it (see below) and Delete message otherwise. Bulk delete removes the
  selected messages.
- **Message deletion (local)**: delete any message from its hover actions. The
  thread row stays on disk as a tombstone, so a crash cannot resurrect it, but
  the message disappears from the panel, its attachment file is removed and a
  pending outbound delivery is cancelled. The peer is not told — recalling on
  both machines would need a protocol upgrade and is not part of this release.
- **Delete file keeps the message**: the card stays with a "file removed" note
  and no actions; the file itself is gone.
- **Send by host path**: a path input in the composer sends a file the host can
  read, records its absolute path in the message metadata, and lets the manager
  reveal it later. When the original is gone the manager says "original gone"
  and reveal answers 410 instead of pretending. Browser uploads and pastes never
  reveal a path (the browser does not provide one) and say "original unknown".
- **Copy a message** (hover action) writes the raw message text through the text
  value, not the browser selection, so a multi-line message stays multi-line.
- **Double-click selects the whole message**: the default word/line selection is
  cancelled and a range over the message's text node is selected, so Ctrl/Cmd+C
  copies every line. Verified live: the selection and the clipboard both match
  the original string byte for byte.
- API additions: `GET /attachments`, `POST /attachments/delete`,
  `POST /messages/delete`, `POST /send-path`, `POST /reveal-source`.
- Safety: every reveal path is derived on the host (message id → stored path);
  the client never supplies a path for reveal. Deletion is append-only.

## v0.1.4

- **Clipboard button tells the truth**: it distinguishes "no file in the
  clipboard" from "the browser exposed only a `file://` path (typical for macOS
  Finder copies)", where no page can read the bytes — the hint points at
  Ctrl/Cmd+V or drag and drop instead of pretending nothing was copied. File
  items declared as `kind: 'file'` are accepted even when their media type looks
  textual (e.g. a copied `.txt`).

## v0.1.3

- **Paste to send**: files and screenshots pasted into the composer (Ctrl/Cmd+V)
  are sent directly; plain text still pastes as text and is never turned into a
  file. A clipboard button reads files explicitly for browsers that only expose
  them through the Clipboard API (permission may be asked).

## v0.1.2

- **Update check is version-aware**: it compares the installed version with the
  registry's `latest` (commit comparison only breaks ties for Git installs) and
  the answer now says which route actually applies — registry install → the
  Plugins page's Update button; Git install → uninstall and reinstall by package
  name. The startup log now prints the version next to the mailbox root.

## v0.1.1

- **Transfer progress**: the composer shows the browser→host upload percentage
  (XMLHttpRequest upload events) and each outbound file card shows a thin bar for
  the host→peer stream, reported over SSE and throttled to ~150 ms.
- **Honest staged copies**: a failed permanent delivery now deletes the staged
  upload copy as well as the outbox record; a successful one already did.
- **Correct file wording**: the receiver already owns the file, so the card now
  offers "Save a copy" instead of "Download", plus "Show folder" which reveals
  the containing directory in the OS file manager (folder only — the received
  file is never executed).
- **Localized plugin card and detail page**: `locale/en.json` and
  `locale/zh.json` carry `meta.title`, a full `meta.description` and a
  one-image `meta.detail` document (`docs/DETAIL.md` / `docs/DETAIL.zh.md`), so
  the Plugins page follows the DSH language instead of always showing English.
  `release-check` now validates these entries and the images they name.
- **Localized UI details**: relative times, the request address line and upload
  copy now come from the dictionaries — the panel follows the DSH language
  setting (zh/en, other languages fall back to English).
- **README**: documents the real file semantics — the receiver keeps its own
  copy, so deleting the sender's original after a successful send changes
  nothing; partial transfers are discarded.

## v0.1.0

First release: the machine-level inbox for DSH instances on one LAN.

Installable from the published npm tarball or straight from the Git URL: the
repository ships the built `lib/` plus a `build-stamp.json` source hash, so no
install-time build (and no Node toolchain on the target machine) is required.
`release:check` refuses to pass when the stamp does not match `src/`.

The mailbox data root follows `$DSH_HOME` (`~/.dsh` by default), so desktop
installs keep it inside their own runtime home.

Default peer port is **47811**; if it is busy the next nine ports are tried and
the panel reports the port actually bound.

### Added
- Peer protocol v1 over plain HTTP: `GET /peer/v1/hello`,
  `POST /peer/v1/pair`, `POST /peer/v1/messages`, `POST /peer/v1/files`,
  `POST /peer/v1/unpair` — HMAC-SHA256 per-pair signatures over method, path,
  timestamp, nonce and body digest; ±90 s clock window; nonce replay guard.
- Pairing is a two-step handshake: the invited machine signs its request with
  the invitation key, and the inviting machine's owner explicitly approves it in
  the panel (compact request row, not a modal). Holding an invitation only
  permits asking; nothing is auto-accepted and a refusal is reported back.
- Unread clears itself while a thread is actually on screen (visible window,
  panel showing that peer); a hidden window keeps counting.
- A **Check for updates** button compares the installed build (version + the git
  commit recorded in `lib/build-stamp.json`) with the repository's `main`; it
  only reports, never installs.
- Pair removals are now logged with device id and timestamp, so a vanished pair
  can be traced to the actor that removed it.
- The sidebar entry and empty state draw their own envelope SVG instead of the
  `IconMail*` family, which only exists from DSH 0.2.2-rc.4 on — on rc.3 the
  missing export made React throw and the renderer silently abdicated the whole
  sidebar row. `scripts/check-icons.mjs` now pins every DSH icon to rc.3.
- Broadcast: one independent message per peer sharing a `batchId`; a dead peer
  only stalls its own delivery queue.
- Durable outbox under the data root: pending deliveries survive a restart and
  retry with capped backoff; permanent failures stop and surface as `failed`.
- Files stream to disk with SHA-256 verification and an atomic rename; names are
  reduced to a safe basename and each file lands under its message id — a
  hostile name cannot escape the directory.
- Address self-heal: a verified request updates the peer's recorded address, so
  a DHCP change does not strand a conversation.
- Local store (`~/.dsh/smoothly-chat`): `config.json` (0600), append-only thread
  JSONL, received files, outbox records; unread counts and read marks.
