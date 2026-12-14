# Contributing

## What ships together

A version ships as one unit: code, both READMEs, CHANGELOG, and the tag. "Code
now, docs later" is treated as a defect, not as a follow-up, because the gate
can only check structure — it cannot tell whether a sentence still matches the
implementation.

Before tagging, walk the documentation against the implementation sentence by
sentence:

1. every configuration key (env var) and its default/bounds;
2. every wire surface (`/peer/v1/*` fields, headers, status codes) and every
   panel API route — what is returned, what is stripped;
3. every negative guarantee ("never", "cannot", "not reachable") — find the
   branch in the source that enforces it;
4. every known limitation (NAT'd WSL, plaintext HTTP, no relay, no discovery);
5. every version claim (DSH `^0.3.0-rc.1` route policy and React 19 client
   runtime, Node >= 18).

If a sentence cannot be verified against the code, fix the sentence or the code
before the tag. A published tag is never moved; an unreleased tag may be moved
after a documentation fix (`git tag -f` + `git push --force origin <tag>`).

## Verification before every release

```sh
npm test                 # protocol E2E (22) + UI API (10) + host adapter (1)
npm run bundle           # rebuild lib/ and refresh lib/build-stamp.json (commit both)
npm run typecheck
npm run bundle
npm run release:check    # structure gate: README parity, CHANGELOG, files, freshness, clean tree
npm run test:controls    # negative controls: the gate must actually go red

# live GUI (needs a running dsh web and Playwright; DSH_CHROMIUM_PATH pins a
# locally cached Chromium when the installed Playwright expects another revision)
DSH_WEB_URL="$(~/.local/bin/dsh-web-url)" npm run verify:gui:live
```

A green gate you have never seen fail is not evidence. `test:controls` clones
the repository, injects one defect per scenario, and asserts `release:check`
exits non-zero; it also asserts a positive control passes.

## Release steps

1. Update code and both READMEs and CHANGELOG in the same commit.
2. Bump the version, commit, tag `v<version>`, push commit and tag.
3. `npm run release:check` (must pass on a clean tree).
4. `npm pack --dry-run` and read the file list.
5. `npm publish` (runs the gate again through `prepublishOnly`).
6. `npm run verify:publish` — the registry is eventually consistent: a new
   package first shows an npm-internal `0.0.0-stage` placeholder, then the real
   version, and only later serves its tarball. "Registered but not yet served"
   is propagation, not a failed publish — never republish over it. The check
   prints one progress line per retry and never mixes three states into one
   contradictory message.

npm publishing is a human action when 2FA is enabled: an agent prepares
everything up to "one command to publish" and hands that command over.

## Compatibility floor

`engines.dsh` is `^0.3.0-rc.1`. Before widening it, run `npx tsc --noEmit`
against the checkout's client packages (React 19 types and the `/client`
specifiers), `node scripts/check-icons.mjs`, and the host adapter test; a DSH
upgrade that removes an icon, a slot or a client seam must fail here, not in the
browser. The client bundle keeps `react` and `react/jsx-runtime` external — a
bundled React copy does not render under the shell's React 19. A version
exemption is a risk acceptance, never a fix.

## Attachment and deletion invariants

- **Deletion is local and append-only.** A deleted message is a `{t:'deleted'}`
  tombstone row; the JSONL is never rewritten. The fold hides the message, the
  unread recount skips it, and its attachment file (or pending outbox record and
  staged copy) is removed in the same call. There is no recall: the peer keeps
  its copy and the wire protocol has no delete endpoint.
- **Reveal paths are host-derived.** `/reveal`, `/reveal-source` and
  `/attachments` accept a `peerId` + message id only; the path comes from the
  stored message metadata. The client never supplies a path.
- **Sent files leave no copy.** Only path-sent messages carry `sourcePath`;
  browser uploads carry no path and the manager says "original unknown" instead
  of guessing.
- **Attachment removal keeps the message.** `{t:'attachment-removed'}` marks the
  card, the record stays addressable, and deleting the file never touches the
  peer's copy.

## Security invariants (do not regress)

- The peer-facing listener never serves DSH routes, sessions, tools or the GUI.
- The panel API never returns a pair key.
- A file name is reduced to one path segment under its message id.
- Every message and file request is authenticated; a request without a known
  pair is refused before its body is buffered.
- Replay and clock window checks run before a message is persisted.
