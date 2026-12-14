#!/usr/bin/env node
/**
 * Live end-to-end check against the running DSH GUI.
 *
 * Uses the real plugin host (through the page's authenticated API) plus one
 * script-side ChatNode as the "other machine":
 *
 *  1. mint an invitation from the page and pair the script node with it;
 *  2. script → plugin: text and file, asserted in the rendered panel;
 *  3. plugin → script: type into the composer, press Send, assert delivery in
 *     the script node's store.
 *
 * Exit code 0 means the installed plugin moved real bytes in both directions
 * without touching a conversation.
 *
 * Usage: DSH_WEB_URL='http://127.0.0.1:3080/?token=…' node scripts/verify-gui-live.mjs
 */

import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { ChatNode } from '../lib/core.js'

const url = process.env.DSH_WEB_URL
if (url === undefined || url === '') {
  console.error('DSH_WEB_URL is required')
  process.exit(2)
}

const failures = []
const notes = []
const tempRoots = []
let node
let pluginDeviceId

function note(text) {
  notes.push(text)
  console.log(`  ok   ${text}`)
}

function fail(text) {
  failures.push(text)
  console.log(`  FAIL ${text}`)
}

async function tempDir(tag) {
  const dir = await mkdtemp(join(tmpdir(), `dsc-gui-${tag}-`))
  tempRoots.push(dir)
  return dir
}

async function waitFor(check, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise(resolve => setTimeout(resolve, 300))
  }
  return false
}

/** Re-open the mailbox panel if a reload or navigation left the app elsewhere. */
async function ensurePanel(page) {
  if (await page.locator('[data-dsc-root]').isVisible().catch(() => false)) return true
  const entry = page.locator('text=/思磨力讯|Smoothly Chat/u').first()
  if ((await entry.count().catch(() => 0)) === 0) return false
  await entry.click().catch(() => {})
  await page.waitForTimeout(600)
  return page.locator('[data-dsc-root]').isVisible().catch(() => false)
}

// A locally cached browser may be a different revision than the installed
// Playwright expects; DSH_CHROMIUM_PATH pins the executable in that case.
const browser = await chromium.launch({
  headless: true,
  ...(process.env.DSH_CHROMIUM_PATH === undefined ? {} : { executablePath: process.env.DSH_CHROMIUM_PATH }),
})
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  permissions: ['clipboard-read', 'clipboard-write'],
})
const page = await context.newPage()
const consoleErrors = []
page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
page.on('pageerror', error => { consoleErrors.push(`pageerror: ${error.message}`) })

try {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
  await page.waitForTimeout(3_000)

  const entry = page.locator('text=/思磨力讯|Smoothly Chat/u').first()
  if ((await entry.count()) === 0) throw new Error('sidebar entry missing')
  await entry.click()
  await page.waitForTimeout(1_000)
  if (!(await page.locator('[data-dsc-root]').isVisible())) throw new Error('mailbox panel missing')
  note('panel rendered')

  // Clean only peers left by *this script* (its nodes are named verify-…) so a
  // verification run can never delete a real pairing the user made.
  const cleaned = await page.evaluate(async () => {
    const state = await fetch('/smoothly-chat/api/state').then(response => response.json())
    const removed = []
    for (const peer of state.peers ?? []) {
      if (!/^verify-/u.test(peer.name)) continue
      const response = await fetch('/smoothly-chat/api/unpair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: peer.deviceId }),
      })
      removed.push(response.status)
    }
    return removed
  })
  note(`cleaned ${String(cleaned.length)} peer(s) from earlier runs`)

  const invite = await page.evaluate(async () => {
    const response = await fetch('/smoothly-chat/api/invite', { method: 'POST' })
    return response.json()
  })
  if (typeof invite?.string !== 'string') throw new Error(`invite failed: ${JSON.stringify(invite)}`)
  note('invitation minted through the live API')

  const parsed = new URL(invite.string)
  pluginDeviceId = parsed.hash.slice(1).split('.')[0]

  const nodeName = `verify-${randomBytes(3).toString('hex')}`
  node = await ChatNode.create({
    root: await tempDir('node'),
    port: 0,
    // The plugin reaches this node at the address it saw the pairing come
    // from (the LAN address), so the test listener must not be loopback-only.
    bindHost: '0.0.0.0',
    advertiseHost: '127.0.0.1',
    name: nodeName,
    logger: () => {},
  })
  await node.start()
  await node.pair(invite.string)
  note('pairing request sent')

  // The request must surface as a compact, expandable row — and the sidebar
  // dot must announce it without a modal interrupting the page.
  const requestHead = page.locator('.dsc-requests-head')
  const requestVisible = await waitFor(async () => (await requestHead.count()) > 0, 15_000)
  if (!requestVisible) fail('pairing request row did not appear in the panel')
  else note('pairing request row appeared')
  if ((await page.locator('.dsc-icon-dot').count()) === 0) fail('sidebar dot missing while a request awaited approval')
  else note('sidebar dot announced the pending request')
  if (requestVisible) {
    await requestHead.click()
    await page.waitForTimeout(300)
    await page.locator('.dsc-request .dsc-btn.primary').first().click()
    await page.waitForTimeout(600)
  }
  await node.retryPendingPairs()
  if (node.store.peer(pluginDeviceId)?.pairedAt === undefined) fail('approval in the panel did not reach the requesting node')
  else note('panel approval paired the requesting node')

  // ── script → plugin: text ────────────────────────────────────────────────
  // Select the test peer first: earlier runs may have left a real peer in the
  // list, so "the first row" is not this run's node.
  const peerRow = page.locator('.dsc-peer', { hasText: nodeName })
  const peerAppeared = await waitFor(async () => {
    await ensurePanel(page)
    return (await peerRow.count()) > 0
  }, 20_000)
  if (!peerAppeared) throw new Error(`peer row "${nodeName}" did not appear in the panel`)
  await peerRow.first().click()
  await page.waitForTimeout(600)

  const marker = `hello-${randomBytes(4).toString('hex')}`
  await node.sendText([pluginDeviceId], marker)
  await node.flush()
  const rendered = await waitFor(async () => (await page.locator(`text=${marker}`).count()) > 0, 20_000)
  if (!rendered) fail('inbound text did not render in the thread')
  else note('inbound text rendered')

  // ── multi-line copy: exact text through the clipboard ───────────────────
  const multiline = `line-a-${randomBytes(3).toString('hex')}\nline-b\nline-c`
  await node.sendText([pluginDeviceId], multiline)
  await node.flush()
  const multiRendered = await waitFor(async () => (await page.locator(`text=${multiline.split('\n')[0]}`).count()) > 0, 15_000)
  if (!multiRendered) fail('multi-line message did not render')
  else {
    const bubble = page.locator('.dsc-bubble', { hasText: multiline.split('\n')[0] }).last()
    await bubble.dblclick()
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '')
    if (selected !== multiline) fail(`double-click selected ${JSON.stringify(selected)} instead of the whole message`)
    else note('double-click selected the whole multi-line message')

    const copyAction = page.locator('.dsc-msg', { hasText: multiline.split('\n')[0] }).last().locator('.dsc-msg-action', { hasText: 'Copy' })
    await copyAction.click()
    await page.waitForTimeout(200)
    const clipboard = await page.evaluate(async () => navigator.clipboard.readText())
    if (clipboard !== multiline) fail(`clipboard holds ${JSON.stringify(clipboard)} instead of the message`)
    else note('copy action kept every line in the clipboard')
  }

  // The selected thread is on screen, so the unread count must clear itself.
  const autoRead = await waitFor(async () => (await page.locator('.dsc-badge').count()) === 0, 8_000)
  if (!autoRead) fail('unread badge stayed lit while the thread was on screen')
  else note('unread cleared automatically while the thread was on screen')

  // Presence is a host-side 15 s probe; the row must turn "online" on its own.
  const online = await waitFor(async () => (await page.locator('.dsc-peer .dsc-dot.on').count()) > 0, 25_000)
  if (!online) fail('peer never showed as online (presence probe did not run)')
  else note('peer shown online by the presence probe')

  // ── script → plugin: file ────────────────────────────────────────────────
  const source = join(await tempDir('payload'), 'e2e-payload.bin')
  const bytes = randomBytes(64 * 1024)
  await writeFile(source, bytes)
  await node.sendFile([pluginDeviceId], source, 'e2e-payload.bin')
  await node.flush()
  const fileRendered = await waitFor(async () => {
    await ensurePanel(page)
    await peerRow.first().click().catch(() => {})
    return (await page.locator('text=e2e-payload.bin').count()) > 0
  }, 20_000)
  if (!fileRendered) fail('inbound file card did not render')
  else note('inbound file card rendered')

  if (fileRendered) {
    const downloadPromise = page.waitForEvent('download', { timeout: 10_000 }).catch(() => undefined)
    await page.locator('.dsc-file-action').first().click().catch(() => {})
    const download = await downloadPromise
    if (download === undefined) fail('file download did not start from the file card')
    else note(`file download started (${download.suggestedFilename()})`)
  }

  // ── plugin → script: composer ────────────────────────────────────────────
  const reply = `reply-${randomBytes(4).toString('hex')}`
  await page.locator('.dsc-textarea').fill(reply)
  await page.locator('.dsc-composer .dsc-btn.primary').click()
  const delivered = await waitFor(async () => {
    const thread = await node.store.readThread(pluginDeviceId)
    return thread.some(message => message.dir === 'in' && message.text === reply)
  }, 15_000)
  if (!delivered) fail('outbound message from the composer never reached the script node')
  else note('composer message delivered to the script node')

  // ── paste a file into the composer ──────────────────────────────────────
  const pastedName = `pasted-${randomBytes(3).toString('hex')}.bin`
  await page.evaluate((name) => {
    const area = document.querySelector('.dsc-textarea')
    if (area === null) throw new Error('composer textarea missing')
    const data = new DataTransfer()
    data.items.add(new File([new Uint8Array([1, 2, 3, 4, 5, 6, 7])], name, { type: 'application/octet-stream' }))
    area.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }, pastedName).catch(error => fail(`could not dispatch the paste event: ${error.message}`))
  const pasted = await waitFor(async () => {
    const thread = await node.store.readThread(pluginDeviceId)
    return thread.some(message => message.dir === 'in' && message.file?.name === pastedName)
  }, 15_000)
  if (!pasted) fail('a file pasted into the composer never reached the peer')
  else note('pasted file delivered to the peer')

  // ── attachment manager, deletion and path send (host routes required) ──
  const hostRoutes = await page.evaluate(async () => {
    const response = await fetch('/smoothly-chat/api/attachments')
    return response.status
  }).catch(() => 0)
  if (hostRoutes !== 200) {
    note(`SKIP attachment-manager checks: the running host answered ${String(hostRoutes)} for /attachments — restart dsh web to exercise them`)
  } else {
    // ── attachment manager, deletion and path send ──────────────────────────
    await page.locator('.dsc-btn', { hasText: 'Attachments' }).first().click()
    const drawer = page.locator('[data-dsc-drawer="attachments"]')
    const drawerVisible = await waitFor(async () => (await drawer.count()) > 0, 8_000)
    if (!drawerVisible) fail('the attachment drawer did not open')
    else {
      const rows = drawer.locator('.dsc-att-row')
      const listed = await waitFor(async () => (await rows.count()) >= 2, 10_000)
      if (!listed) fail('the attachment drawer did not list the exchanged files')
      else note('attachment drawer listed sent and received files')

      // Earlier runs leave orphan threads (peers are cleaned, files stay), so
      // select this run's file by id instead of by a shared name.
      const targetId = await page.evaluate(async (peer) => {
        const response = await fetch(`/smoothly-chat/api/thread?peer=${encodeURIComponent(peer)}`)
        const body = response.ok ? await response.json() : { messages: [] }
        return (body.messages ?? []).find(message => message.file?.name === 'e2e-payload.bin' && message.dir === 'in')?.id
      }, node.self.deviceId)
      if (targetId === undefined) fail('the received file is missing from the panel thread')
      const received = drawer.locator(`[data-attachment-id="${targetId}"]`)
      await received.locator('.dsc-msg-action', { hasText: 'Delete file' }).click()
      // The deletion is local to the panel's machine: assert through the
      // attachment index the drawer itself reads, not through the sender.
      const removed = await waitFor(async () => {
        const rows = await page.evaluate(async (id) => {
          const response = await fetch(`/smoothly-chat/api/attachments?t=${Date.now()}`)
          if (!response.ok) return []
          const body = await response.json()
          return (body.rows ?? []).filter(row => row.id === id)
        }, targetId)
        return rows.some(row => row.attachmentRemoved === true)
      }, 10_000)
      if (!removed) fail('deleting an attachment did not mark its message')
      else note('deleting an attachment kept the message and marked it')

      await page.locator('.dsc-btn', { hasText: 'Close' }).click()
      await page.waitForTimeout(300)
    }

    const deletable = page.locator('.dsc-msg', { hasText: marker }).last()
    await deletable.hover()
    await deletable.locator('.dsc-msg-action', { hasText: 'Delete message' }).click()
    await deletable.locator('.dsc-msg-action', { hasText: 'Confirm' }).click()
    const hidden = await waitFor(async () => (await page.locator(`text=${marker}`).count()) === 0, 8_000)
    if (!hidden) fail('deleting a message left it on screen')
    else note('deleted message disappeared from the thread')

    // ── send by host path ───────────────────────────────────────────────────
    const hostFile = join(await tempDir('path-send'), 'from-path.bin')
    await writeFile(hostFile, randomBytes(257))
    await page.locator('.dsc-btn', { hasText: 'Send by path' }).click()
    await page.locator('.dsc-path-input').fill(hostFile)
    await page.locator('.dsc-path-row .dsc-btn.primary').click()
    const pathArrived = await waitFor(async () => {
      const thread = await node.store.readThread(pluginDeviceId)
      return thread.some(message => message.dir === 'in' && message.file?.name === 'from-path.bin')
    }, 15_000)
    if (!pathArrived) fail('a file sent by host path never reached the peer')
    else note('host-path send delivered the file')

  }

  await page.screenshot({ path: '.verify/gui-live.png' }).catch(() => {})

  const crash = consoleErrors.find(line => /slot entry crashed|Maximum update depth/u.test(line))
  if (crash !== undefined) fail(`client crash observed: ${crash}`)
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
} finally {
  // Leave the user's mailbox as we found it: unpair the test node through the
  // page before tearing it down.
  if (node !== undefined && pluginDeviceId !== undefined) {
    await page.evaluate(async (deviceId) => {
      await fetch('/smoothly-chat/api/unpair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId }),
      })
    }, node.self.deviceId).catch(() => {})
  }
  if (node !== undefined) await node.stop().catch(() => {})
  await browser.close()
  for (const root of tempRoots) await rm(root, { recursive: true, force: true })
}

for (const failure of failures) console.log(`  FAIL ${failure}`)
console.log(failures.length === 0 ? 'live gui e2e passed' : `${String(failures.length)} live check(s) failed`)
if (failures.length > 0) process.exitCode = 1
