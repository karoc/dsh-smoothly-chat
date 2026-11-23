/**
 * ChatNode — one machine's mailbox: identity, peer table, peer-facing server,
 * outbox and presence. Everything the host half and the tests drive lives
 * here; the DSH plugin entry is a thin adapter over this class.
 */

import { existsSync } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { networkInterfaces } from 'node:os'
import {
  formatPairingString,
  INVITE_TTL_MS,
  originOf,
  parsePairingString,
  randomId,
  sha256Hex,
} from './protocol.ts'
import { Outbox } from './outbox.ts'
import { PeerServer, signedHeaderSet } from './server.ts'
import { Store } from './store.ts'
import type { HelloResponse, PeerRecord, ThreadMessage } from './types.ts'

/** Runtime reachability of one peer (never persisted: it is a live fact). */
export interface Presence {
  reachable: boolean
  at: number
}

/** One local interface address, for the "can the LAN reach this machine" self-check. */
export interface LocalAddress {
  address: string
  family: 'IPv4' | 'IPv6'
  internal: boolean
  /** Loopback, private (LAN/VPN), or public. */
  scope: 'loopback' | 'private' | 'public'
}

/** Events the host half forwards to the UI (and SSE subscribers). */
export type ChatEvent =
  | { type: 'inbox'; peerId: string; messageId: string }
  | { type: 'thread'; peerId: string }
  | { type: 'progress'; peerId: string; messageId: string; sent: number; total: number }
  | { type: 'status'; peerId: string; messageId: string; status: 'sent' | 'failed'; error?: string }
  | { type: 'peers' }

/** Options for one ChatNode. */
export interface ChatNodeOptions {
  /** Data root (holds config, threads, files, outbox). */
  root: string
  /** Peer-server port; 0 asks the OS for a free one. */
  port?: number
  /** Interface to bind; omitted means every interface. */
  bindHost?: string
  /** Address advertised in invitations; omitted means auto-detect. */
  advertiseHost?: string
  /** Display name; defaults to the OS hostname. */
  name?: string
  logger?: (line: string) => void
  fetch?: typeof fetch
  now?: () => number
  onEvent?: (event: ChatEvent) => void
  maxFileBytes?: number
}

/** Whether an address belongs to a private (LAN / VPN / NAT) range. */
function isPrivate(address: string): boolean {
  if (address.includes(':')) return address.startsWith('fd') || address.startsWith('fc') || address.startsWith('fe80')
  const [a, b] = address.split('.').map(Number)
  if (a === 10) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true
  if (a === 169 && b === 254) return true
  return false
}

/** Cadence of the peer presence probe. */
const PRESENCE_INTERVAL_MS = 15_000

/** One machine's mailbox. */
export class ChatNode {
  readonly store: Store
  readonly server: PeerServer
  readonly outbox: Outbox
  private readonly logger: (line: string) => void
  private readonly now: () => number
  private readonly onEvent: ((event: ChatEvent) => void) | undefined
  private readonly advertiseHost: string | undefined
  private readonly presence = new Map<string, Presence>()
  private readonly listeners = new Set<(event: ChatEvent) => void>()
  private started = false
  private startFailure: string | undefined
  private presenceTimer: NodeJS.Timeout | undefined

  private constructor(options: ChatNodeOptions, store: Store) {
    this.store = store
    this.logger = options.logger ?? (() => {})
    this.now = options.now ?? (() => Date.now())
    this.onEvent = options.onEvent
    this.advertiseHost = options.advertiseHost
    this.server = new PeerServer({
      store,
      port: options.port ?? 47810,
      ...(options.bindHost === undefined ? {} : { host: options.bindHost }),
      logger: this.logger,
      ...(options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }),
      now: this.now,
      onInbox: (peerId, messageId) => { this.emit({ type: 'inbox', peerId, messageId }) },
    })
    this.outbox = new Outbox({
      store,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      logger: this.logger,
      now: this.now,
      onProgress: (peerId, messageId, sent, total) => {
        this.emit({ type: 'progress', peerId, messageId, sent, total })
      },
      onStatus: (peerId, messageId, status, error) => {
        this.emit(error === undefined
          ? { type: 'status', peerId, messageId, status }
          : { type: 'status', peerId, messageId, status, error })
      },
    })
  }

  /** Open the store and construct the node (does not listen yet). */
  static async create(options: ChatNodeOptions): Promise<ChatNode> {
    const store = await Store.open(options.root)
    if (options.name !== undefined) await store.setName(options.name)
    return new ChatNode(options, store)
  }

  /** Add a listener for mailbox events (the UI's SSE hub). */
  subscribe(listener: (event: ChatEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Fan an event out to the constructor callback and every subscriber. */
  private emit(event: ChatEvent): void {
    this.onEvent?.(event)
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // A broken subscriber must not break delivery.
      }
    }
  }

  /** Identity of this machine. */
  get self(): { deviceId: string; name: string } {
    return this.store.self
  }

  /** Port the peer server listens on (0 before start). */
  get port(): number {
    return this.server.port
  }

  /** Why the listener failed to start, if it did. */
  get lastError(): string | undefined {
    return this.startFailure
  }

  /** Start listening and resume whatever the outbox still holds. */
  async start(): Promise<number> {
    if (this.started) return this.server.port
    let port: number
    try {
      const preferred = this.server.port
      port = await this.server.start(Array.from({ length: 10 }, (_, offset) => preferred + offset))
    } catch (error) {
      this.startFailure = error instanceof Error ? error.message : String(error)
      throw error
    }
    this.started = true
    void this.retryPendingPairs()
    // Presence is a live fact: probe every paired peer on a fixed cadence so
    // the panel's online dots and the "unreachable" hint stay honest.
    this.presenceTimer = setInterval(() => {
      void this.probeAll()
      void this.retryPendingPairs()
    }, PRESENCE_INTERVAL_MS)
    this.presenceTimer.unref?.()
    void this.probeAll()
    return port
  }

  /** Stop listening and cancel retries. */
  async stop(): Promise<void> {
    if (this.presenceTimer !== undefined) clearInterval(this.presenceTimer)
    this.presenceTimer = undefined
    this.outbox.stop()
    await this.server.stop()
    this.started = false
  }

  /** Run one outbox pass immediately (tests, or the UI's retry button). */
  async flush(): Promise<void> {
    await this.outbox.flush()
  }

  /** Retry pair confirmations that never completed, then drain the outbox. */
  async retryPendingPairs(): Promise<void> {
    for (const peer of this.store.peers()) {
      if (peer.pairedAt !== undefined) continue
      try {
        await this.confirm(peer.deviceId)
      } catch (error) {
        this.logger(`[smoothly-chat] pending pair with ${peer.name || peer.deviceId.slice(0, 8)} still failing: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.outbox.wake(50)
  }

  /** Local addresses, for the reachability self-check shown in the UI. */
  addresses(): LocalAddress[] {
    const rows: LocalAddress[] = []
    for (const list of Object.values(networkInterfaces())) {
      for (const info of list ?? []) {
        if (info.family !== 'IPv4' && info.family !== 'IPv6') continue
        const address = info.address
        const scope = address === '::1' || address.startsWith('127.') || address === '::'
          ? 'loopback'
          : isPrivate(address) ? 'private' : 'public'
        rows.push({ address, family: info.family, internal: info.internal, scope })
      }
    }
    return rows.sort((left, right) => Number(left.internal) - Number(right.internal))
  }

  /** Address to advertise in invitations. */
  private advertisedHost(): string {
    if (this.advertiseHost !== undefined && this.advertiseHost !== '') return this.advertiseHost
    const lan = this.addresses().find(row => !row.internal && row.scope === 'private' && row.family === 'IPv4')
    const any = this.addresses().find(row => !row.internal && row.family === 'IPv4')
    return lan?.address ?? any?.address ?? '127.0.0.1'
  }

  /** Mint an invitation string for another machine. */
  async invite(): Promise<{ string: string; key: string; expiresAt: number }> {
    if (!this.started) throw new Error('start the peer server before minting an invitation')
    const invite = await this.store.createInvite(INVITE_TTL_MS, this.now())
    return {
      string: formatPairingString({
        host: this.advertisedHost(),
        port: this.server.port,
        deviceId: this.store.self.deviceId,
        key: invite.key,
      }),
      key: invite.key,
      expiresAt: invite.expiresAt,
    }
  }

  /**
   * Paste an invitation from the other machine. Stores the pending peer first
   * (so the pairing survives an offline peer) and then confirms it.
   */
  async pair(invitation: string): Promise<PeerRecord> {
    if (!this.started) throw new Error('start the peer server before pairing')
    const parsed = parsePairingString(invitation)
    if (parsed.deviceId === this.store.self.deviceId) throw new Error('this is this machine\'s own invitation')
    const existing = this.store.peer(parsed.deviceId)
    await this.store.upsertPeer({
      deviceId: parsed.deviceId,
      name: existing?.name ?? '',
      host: parsed.host,
      port: parsed.port,
      key: parsed.key,
      addedAt: existing?.addedAt ?? this.now(),
      ...(existing?.pairedAt === undefined ? {} : { pairedAt: existing.pairedAt }),
    })
    return this.confirm(parsed.deviceId)
  }

  /** Send (or retry) the confirmation half of a pairing. */
  async confirm(deviceId: string): Promise<PeerRecord> {
    const peer = this.store.peer(deviceId)
    if (peer === undefined) throw new Error('unknown peer')
    const body = JSON.stringify({
      v: 1,
      device: { ...this.store.self, port: this.server.port },
      at: this.now(),
    })
    const headers = signedHeaderSet({
      deviceId: this.store.self.deviceId,
      key: peer.key,
      method: 'POST',
      pathname: '/peer/v1/pair',
      bodySha: sha256Hex(body),
    })
    const response = await fetch(`${originOf(peer.host, peer.port)}/peer/v1/pair`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      const error = `pairing rejected: HTTP ${String(response.status)} ${detail.slice(0, 200)}`
      await this.store.patchPeer(deviceId, {
        lastError: error,
        ...(response.status === 403 ? { pairDenied: true } : {}),
      })
      throw new Error(error)
    }
    const reply = await response.json() as HelloResponse & { paired?: boolean; pending?: boolean }
    if (reply.pending === true && reply.paired !== true) {
      // The other machine accepted the request but its owner has not approved
      // it yet; stay unpaired and let the periodic retry observe the decision.
      const pending = await this.store.patchPeer(deviceId, {
        name: reply.self.name,
        port: reply.self.port,
        lastError: undefined,
      })
      return pending ?? peer
    }
    const updated = await this.store.patchPeer(deviceId, {
      name: reply.self.name,
      port: reply.self.port,
      pairedAt: peer.pairedAt ?? this.now(),
      lastError: undefined,
      pairDenied: false,
    })
    this.logger(`[smoothly-chat] paired with ${reply.self.name} (${deviceId.slice(0, 8)}…)`)
    this.emit({ type: 'peers' })
    return updated ?? peer
  }

  /** Approve a pending pairing request (the prompt shown in the panel). */
  async approveRequest(deviceId: string): Promise<PeerRecord> {
    const request = this.store.pairRequests().find(candidate => candidate.deviceId === deviceId)
    if (request === undefined) throw new Error('no such pairing request')
    const now = this.now()
    const peer: PeerRecord = {
      deviceId: request.deviceId,
      name: request.name,
      host: request.host,
      port: request.port,
      key: request.key,
      addedAt: now,
      pairedAt: now,
      lastSeenAt: request.lastSeenAt,
    }
    await this.store.upsertPeer(peer)
    await this.store.removePairRequest(deviceId)
    await this.store.markInviteUsed(request.key, deviceId, now)
    this.logger(`[smoothly-chat] approved pairing with ${peer.name} (${deviceId.slice(0, 8)}…)`)
    this.emit({ type: 'peers' })
    return peer
  }

  /** Decline a pending pairing request; the asking machine learns on its retry. */
  async denyRequest(deviceId: string): Promise<void> {
    await this.store.removePairRequest(deviceId)
    await this.store.noteDenial(deviceId, this.now())
    this.emit({ type: 'peers' })
  }

  /** Pending pairing requests awaiting a human decision. */
  pairRequests(): { deviceId: string; name: string; host: string; port: number; requestedAt: number }[] {
    return this.store.pairRequests().map(request => ({
      deviceId: request.deviceId,
      name: request.name,
      host: request.host,
      port: request.port,
      requestedAt: request.requestedAt,
    }))
  }

  /** Cancel one queued delivery and drop its staged copy. */
  private async cancelDelivery(id: string): Promise<void> {
    const records = await this.store.listOutbox()
    const record = records.find(candidate => candidate.id === id)
    if (record === undefined) return
    await this.store.deleteOutbox(id)
    if (record.kind === 'file' && record.file !== undefined && this.store.isStaged(record.file.path)) {
      await rm(record.file.path, { force: true })
    }
  }

  /**
   * Delete messages locally (tombstones): the rows stay on disk so a crash
   * cannot resurrect them, the thread stops showing them, and any attachment
   * file or queued delivery that belonged to them is cleaned up.
   */
  async deleteMessages(peerId: string, ids: readonly string[]): Promise<number> {
    let removed = 0
    for (const id of ids) {
      const message = await this.store.messageById(peerId, id)
      if (message === undefined) continue
      if (message.kind === 'file') {
        if (message.dir === 'out') await this.cancelDelivery(id)
        else await rm(this.store.fileDir(id), { recursive: true, force: true })
      }
      if (message.dir === 'out') await this.cancelDelivery(id)
      await this.store.deleteMessage(peerId, id, this.now())
      removed += 1
    }
    if (removed > 0) this.emit({ type: 'thread', peerId })
    return removed
  }

  /** Drop a received file but keep the message (its card says removed). */
  async removeAttachment(peerId: string, id: string): Promise<void> {
    const message = await this.store.messageById(peerId, id)
    if (message?.file === undefined) throw new Error('message has no attachment')
    if (message.dir === 'out') throw new Error('sent attachments have no local copy to delete')
    await rm(this.store.fileDir(id), { recursive: true, force: true })
    await this.store.removeAttachment(peerId, id, this.now())
    this.emit({ type: 'thread', peerId })
  }

  /** Every file message across every thread, with what this machine still holds. */
  async attachments(): Promise<{
    rows: {
      peerId: string
      peerName: string
      id: string
      dir: 'in' | 'out'
      name: string
      size: number
      at: number
      hasFile: boolean
      sourcePath?: string
      sourceExists?: boolean
      attachmentRemoved: boolean
    }[]
    totals: { count: number; receivedCount: number; receivedBytes: number; sentCount: number }
  }> {
    const peerNames = new Map(this.store.peers().map(peer => [peer.deviceId, peer.name]))
    const rows = []
    let receivedCount = 0
    let receivedBytes = 0
    let sentCount = 0
    for (const peerId of await this.store.threadPeerIds()) {
      for (const message of await this.store.readThread(peerId, { limit: 100_000 })) {
        if (message.kind !== 'file' || message.file === undefined) continue
        const path = join(this.store.fileDir(message.id), message.file.name)
        const hasFile = message.dir === 'in' && existsSync(path)
        if (hasFile) {
          receivedCount += 1
          receivedBytes += message.file.size
        }
        if (message.dir === 'out') sentCount += 1
        rows.push({
          peerId,
          peerName: peerNames.get(peerId) ?? peerId.slice(0, 8),
          id: message.id,
          dir: message.dir,
          name: message.file.name,
          size: message.file.size,
          at: message.at,
          hasFile,
          ...(message.file.sourcePath === undefined ? {} : { sourcePath: message.file.sourcePath }),
          ...(message.file.sourcePath === undefined ? {} : { sourceExists: existsSync(message.file.sourcePath) }),
          attachmentRemoved: message.attachmentRemoved === true,
        })
      }
    }
    rows.sort((left, right) => right.at - left.at)
    return { rows, totals: { count: rows.length, receivedCount, receivedBytes, sentCount } }
  }

  /** The host path a sent file came from, or undefined for browser uploads. */
  async sourcePathOf(peerId: string, id: string): Promise<string | undefined> {
    const message = await this.store.messageById(peerId, id)
    return message?.file?.sourcePath
  }

  /** Send one host file by path, remembering where it came from. */
  async sendByPath(peerIds: readonly string[], path: string, name?: string): Promise<{ batchId: string; messages: ThreadMessage[] }> {
    const info = await stat(path).catch(() => undefined)
    if (info === undefined || !info.isFile()) throw new Error('not a file on this machine')
    const batchId = randomId(8)
    const messages: ThreadMessage[] = []
    for (const peerId of peerIds) {
      const peer = this.store.peer(peerId)
      if (peer === undefined || peer.pairedAt === undefined) continue
      messages.push(await this.outbox.enqueueFile(peerId, path, name, batchId, path))
    }
    if (messages.length === 0) throw new Error('no paired peer to send to')
    void this.outbox.flush().catch(() => {})
    return { batchId, messages }
  }

  /** Remove one pair on both sides (remote best effort). */
  async unpair(deviceId: string): Promise<void> {
    const peer = this.store.peer(deviceId)
    if (peer !== undefined) {
      const body = JSON.stringify({ v: 1, device: { deviceId: this.store.self.deviceId }, at: this.now() })
      const headers = signedHeaderSet({
        deviceId: this.store.self.deviceId,
        key: peer.key,
        method: 'POST',
        pathname: '/peer/v1/unpair',
        bodySha: sha256Hex(body),
      })
      try {
        await fetch(`${originOf(peer.host, peer.port)}/peer/v1/unpair`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(5_000),
        })
      } catch {
        // The remote side keeps its stale entry and will mark it broken on the
        // next 401; local removal is what the user asked for.
      }
    }
    await this.store.removePeer(deviceId)
    this.presence.delete(deviceId)
    this.logger(`[smoothly-chat] unpair: removed ${peer?.name ?? deviceId.slice(0, 8)} (${deviceId.slice(0, 8)}…) at ${new Date(this.now()).toISOString()}`)
    this.emit({ type: 'peers' })
  }

  /** Queue one text message for each peer; returns one row per peer. */
  async sendText(peerIds: readonly string[], text: string): Promise<{ batchId: string; messages: ThreadMessage[] }> {
    const batchId = randomId(8)
    const messages: ThreadMessage[] = []
    for (const peerId of peerIds) {
      const peer = this.store.peer(peerId)
      if (peer === undefined || peer.pairedAt === undefined) continue
      messages.push(await this.outbox.enqueueText(peerId, text, batchId))
    }
    if (messages.length === 0) throw new Error('no paired peer to send to')
    void this.outbox.flush().catch(() => {})
    return { batchId, messages }
  }

  /** Queue one file for each peer; returns one row per peer. */
  async sendFile(peerIds: readonly string[], path: string, name?: string): Promise<{ batchId: string; messages: ThreadMessage[] }> {
    const batchId = randomId(8)
    const messages: ThreadMessage[] = []
    for (const peerId of peerIds) {
      const peer = this.store.peer(peerId)
      if (peer === undefined || peer.pairedAt === undefined) continue
      messages.push(await this.outbox.enqueueFile(peerId, path, name, batchId))
    }
    if (messages.length === 0) throw new Error('no paired peer to send to')
    void this.outbox.flush().catch(() => {})
    return { batchId, messages }
  }

  /** Probe one peer's peer server; updates the live presence map. */
  async probe(deviceId: string): Promise<boolean> {
    const peer = this.store.peer(deviceId)
    if (peer === undefined || peer.pairedAt === undefined) return false
    const headers = signedHeaderSet({
      deviceId: this.store.self.deviceId,
      key: peer.key,
      method: 'GET',
      pathname: '/peer/v1/hello',
      bodySha: sha256Hex(''),
    })
    try {
      const response = await fetch(`${originOf(peer.host, peer.port)}/peer/v1/hello`, {
        headers,
        signal: AbortSignal.timeout(5_000),
      })
      if (!response.ok) {
        this.presence.set(deviceId, { reachable: false, at: this.now() })
        return false
      }
      const reply = await response.json() as HelloResponse
      this.presence.set(deviceId, { reachable: true, at: this.now() })
      const patch: Partial<PeerRecord> = { lastSeenAt: this.now(), lastError: undefined }
      if (reply.self.name !== peer.name) patch.name = reply.self.name
      if (reply.self.port !== peer.port) patch.port = reply.self.port
      if (Object.keys(patch).length > 2 || reply.self.name !== peer.name || reply.self.port !== peer.port) {
        await this.store.patchPeer(deviceId, patch)
      }
      return true
    } catch {
      this.presence.set(deviceId, { reachable: false, at: this.now() })
      return false
    }
  }

  /** Probe every paired peer. */
  async probeAll(): Promise<Record<string, Presence>> {
    await Promise.all(this.store.peers().map(peer => this.probe(peer.deviceId)))
    return this.presenceSnapshot()
  }

  /** Current presence snapshot. */
  presenceSnapshot(): Record<string, Presence> {
    return Object.fromEntries(this.presence)
  }

}
