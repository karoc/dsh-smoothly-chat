/**
 * Attachment manager: every sent and received file in one list. The drawer
 * derives its rows from the host's attachment index, so it never invents a
 * path: received files offer save/reveal/remove, sent files offer the original
 * location (when the host knows it) or say so plainly.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  deleteAttachment,
  deleteMessages,
  formatSize,
  loadAttachments,
  revealAttachment,
  revealSource,
  saveReceivedFile,
  type AttachmentRow,
  type AttachmentsView,
} from './state.ts'
import type { ChatKey } from './locales.ts'

/** What the drawer needs from the panel. */
export interface AttachmentsDrawerProps {
  open: boolean
  onClose: () => void
  onJump: (peerId: string, id: string) => void
  tr: (key: ChatKey, params?: Record<string, string | number>) => string
}

function formatDate(at: number): string {
  const date = new Date(at)
  return `${String(date.getMonth() + 1)}-${String(date.getDate())} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function AttachmentsDrawer({ open, onClose, onJump, tr }: AttachmentsDrawerProps) {
  const [view, setView] = useState<AttachmentsView | undefined>()
  const [filter, setFilter] = useState<'all' | 'in' | 'out'>('all')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<'time' | 'size'>('time')
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<string | undefined>()
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())

  const load = useCallback(async () => {
    try {
      setView(await loadAttachments())
      setError(undefined)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  useEffect(() => {
    if (open) void load()
  }, [open, load])

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const filtered = (view?.rows ?? []).filter(row =>
      (filter === 'all' || row.dir === filter)
      && (needle === '' || row.name.toLowerCase().includes(needle) || row.peerName.toLowerCase().includes(needle)),
    )
    return sort === 'size' ? [...filtered].sort((left, right) => right.size - left.size) : filtered
  }, [view, filter, query, sort])

  const act = (body: () => Promise<void>): void => {
    setBusy(true)
    void body().catch((cause: unknown) => {
      setError(cause instanceof Error ? cause.message : String(cause))
    }).finally(() => {
      setBusy(false)
      setConfirm(undefined)
      void load()
    })
  }

  const toggle = (id: string): void => {
    const next = new Set(selected)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setSelected(next)
  }

  const removeSelected = (): void => {
    const groups = new Map<string, string[]>()
    for (const row of rows) {
      if (!selected.has(row.id)) continue
      groups.set(row.peerId, [...(groups.get(row.peerId) ?? []), row.id])
    }
    act(async () => {
      for (const [peerId, ids] of groups) await deleteMessages(peerId, ids)
      setSelected(new Set())
    })
  }

  const rowActions = (row: AttachmentRow) => {
    const actions: { key: string; label: string; run: () => void; danger?: boolean }[] = []
    if (row.dir === 'in' && row.hasFile) {
      actions.push({ key: `${row.id}-save`, label: tr('saveCopy'), run: () => act(async () => { await saveReceivedFile(row.peerId, row.id, row.name) }) })
      actions.push({ key: `${row.id}-reveal`, label: tr('revealFolder'), run: () => act(async () => { await revealAttachment(row.peerId, row.id) }) })
      actions.push({ key: `${row.id}-drop`, label: tr('deleteAttachment'), danger: true, run: () => act(async () => { await deleteAttachment(row.peerId, row.id) }) })
    }
    if (row.dir === 'out') {
      if (row.sourcePath !== undefined) {
        actions.push({ key: `${row.id}-source`, label: tr('revealSource'), run: () => act(async () => { await revealSource(row.peerId, row.id) }) })
      } else {
        actions.push({ key: `${row.id}-unknown`, label: tr('sourceUnknown'), run: () => { setError(tr('sourceUnknownHint')) } })
      }
    }
    actions.push({ key: `${row.id}-delete`, label: tr('deleteMessage'), danger: true, run: () => act(async () => { await deleteMessages(row.peerId, [row.id]) }) })
    return actions
  }

  if (!open) return null
  return (
    <div className="dsc-drawer-backdrop" onClick={onClose}>
      <aside className="dsc-drawer" data-dsc-drawer="attachments" onClick={event => { event.stopPropagation() }}>
        <header className="dsc-drawer-head">
          <strong>{tr('attachmentsTitle')}</strong>
          <button type="button" className="dsc-btn" onClick={onClose}>{tr('close')}</button>
        </header>
        <div className="dsc-att-filters">
          {(['all', 'in', 'out'] as const).map(option => (
            <button
              key={option}
              type="button"
              className={`dsc-chip${filter === option ? ' active' : ''}`}
              onClick={() => { setFilter(option) }}
            >
              {tr(option === 'all' ? 'filterAll' : option === 'in' ? 'filterReceived' : 'filterSent')}
            </button>
          ))}
          <input
            className="dsc-att-search"
            placeholder={tr('attachmentsSearch')}
            value={query}
            onChange={event => { setQuery(event.target.value) }}
          />
          <button type="button" className="dsc-chip" onClick={() => { setSort(sort === 'time' ? 'size' : 'time') }}>
            {sort === 'time' ? tr('sortByTime') : tr('sortBySize')}
          </button>
        </div>

        {error !== undefined && <div className="dsc-banner error">{error}</div>}

        <div className="dsc-att-totals">
          {view === undefined ? tr('loading') : tr('attachmentsTotals', {
            count: view.totals.count,
            size: formatSize(view.totals.receivedBytes),
          })}
          {selected.size > 0 && (
            <button type="button" className="dsc-btn danger" disabled={busy} onClick={removeSelected}>
              {tr('deleteSelected', { count: selected.size })}
            </button>
          )}
        </div>

        <ul className="dsc-att-list">
          {rows.length === 0 && <li className="dsc-hint">{view === undefined ? tr('loading') : tr('attachmentsEmpty')}</li>}
          {rows.map(row => (
            <li key={`${row.peerId}-${row.id}`} className="dsc-att-row" data-attachment-id={row.id}>
              <input type="checkbox" checked={selected.has(row.id)} onChange={() => { toggle(row.id) }} />
              <button
                type="button"
                className="dsc-att-main"
                title={tr('jumpToMessage')}
                onClick={() => { onJump(row.peerId, row.id); onClose() }}
              >
                <span className="dsc-att-name">{row.name}</span>
                <span className="dsc-att-meta">
                  {row.dir === 'in' ? tr('dirReceived') : tr('dirSent')} · {row.peerName} · {formatSize(row.size)} · {formatDate(row.at)}
                  {row.attachmentRemoved ? ` · ${tr('attachmentRemoved')}` : ''}
                  {row.sourcePath !== undefined && !row.attachmentRemoved ? ` · ${row.sourceExists === true ? tr('sourceExists') : tr('sourceMissing')}` : ''}
                </span>
              </button>
              <span className="dsc-att-actions">
                {rowActions(row).map(action => (
                  <button
                    key={action.key}
                    type="button"
                    className={`dsc-msg-action${action.danger ? ' danger' : ''}`}
                    disabled={busy}
                    onClick={action.run}
                  >
                    {action.label}
                  </button>
                ))}
              </span>
            </li>
          ))}
        </ul>
      </aside>
    </div>
  )
}
