/**
 * dsh-memory-footer — browser half.
 *
 * Registers a `memory-footer` action into `conversation.chat.assistant-actions`
 * (an additive list slot, so it coexists with the feedback button and is not
 * shadowed by the produced-files / reply-usage chain winners). For the closing
 * message of every turn it fetches that turn's memory diff from the host route
 * and shows `▸ 记忆：+n -n` (green/red theme tokens) — hidden entirely when
 * nothing changed. Clicking opens an upward, conversation-area-spanning diff
 * panel styled after the official edit DiffBlock, with a scrollable body.
 */
import { useEffect, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation'

interface MemoryDiffLine { t: ' ' | '+' | '-'; s: string }
interface MemoryDiffFile { name: string; added: number; removed: number; lines: MemoryDiffLine[] }
interface MemoryDiffEntry { added: number; removed: number; files: MemoryDiffFile[] }

interface MemoryFooterActionProps {
  messageId?: string
  sessionId?: string
}

/** Pop geometry: left-anchored to the conversation area, bottom-anchored & content-sized (grows upward), capped at maxHeight. */
interface PopPos { left: number; width: number; bottom: number; maxHeight: number }

const actionStyle: React.CSSProperties = { position: 'relative' }

const chipStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 2,
  padding: '0 6px',
  border: '1px solid var(--dsw-alias-border-l1, #88888866)',
  borderRadius: 8,
  background: 'transparent',
  color: 'var(--dsw-alias-label-secondary, #999)',
  cursor: 'pointer',
  font: 'inherit',
  fontSize: 12,
  lineHeight: 1.7,
  whiteSpace: 'nowrap',
}

const chipHoverStyle: React.CSSProperties = { borderColor: 'var(--dsw-alias-border-l2, #999)' }

const caretStyle: React.CSSProperties = { opacity: 0.6, fontSize: 10 }
const prefixStyle: React.CSSProperties = { opacity: 0.85 }
const plusStyle: React.CSSProperties = { color: 'var(--dsw-alias-state-success-primary, #16a34a)', fontWeight: 600 }
const minusStyle: React.CSSProperties = { color: 'var(--dsw-alias-state-error-primary, #dc2626)', fontWeight: 600 }

const diffStyle: React.CSSProperties = {
  flex: '1 1 auto',
  display: 'flex',
  flexDirection: 'column',
  minHeight: 0,
  borderRadius: 12,
  background: 'var(--dsw-alias-markdown-code-block, #1a1a1a)',
  color: 'var(--dsw-alias-label-primary, inherit)',
  boxShadow: '0 4px 16px rgba(0, 0, 0, 0.18)',
}

const bodyStyle: React.CSSProperties = {
  flex: '1 1 auto',
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'flex-start',
  alignItems: 'stretch',
  minHeight: 0,
  padding: '10px 12px',
  overflow: 'auto',
  font: 'var(--dsw-font-markdown-code-block, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
  fontSize: 12,
  lineHeight: 22,
}

const lineStyle: React.CSSProperties = { display: 'block', flex: '0 0 auto', minHeight: 22, whiteSpace: 'pre' }
const pathStyle: React.CSSProperties = { ...lineStyle, fontWeight: 600, color: 'var(--dsw-alias-label-primary, inherit)' }
const delStyle: React.CSSProperties = { ...lineStyle, color: 'var(--dsw-alias-state-error-primary, #dc2626)' }
const addStyle: React.CSSProperties = { ...lineStyle, color: 'var(--dsw-alias-state-success-primary, #16a34a)' }
const ctxStyle: React.CSSProperties = { ...lineStyle, color: 'var(--dsw-alias-label-secondary, #999)' }

const footStyle: React.CSSProperties = {
  flex: '0 0 auto',
  padding: '0 12px 10px',
  color: 'var(--dsw-alias-label-tertiary, #888)',
  font: 'var(--dsw-font-markdown-code-block, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
  fontSize: 11.5,
}

function measurePop(wrap: HTMLElement): PopPos {
  const chipRect = wrap.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  let colRect: { left: number; right: number } | null = null
  // Primary anchor: the DSH center-column container ([data-slot=conversation],
  // excludes the app's own left/right columns; better-sidebar uses the same contract).
  const conv = document.querySelector('[data-slot="conversation"]')
  if (conv instanceof HTMLElement) {
    const rect = conv.getBoundingClientRect()
    if (rect.width > 0 && rect.left >= 0 && rect.right <= vw) colRect = rect
  }
  // Fallback: the chat scroll container.
  if (colRect === null) {
    let el: HTMLElement | null = wrap.parentElement
    while (el && el !== document.body && el !== document.documentElement) {
      const cs = window.getComputedStyle(el)
      if (cs.overflowY === 'auto' || cs.overflowY === 'scroll') { colRect = el.getBoundingClientRect(); break }
      el = el.parentElement
    }
  }
  // Final fallback: viewport.
  if (colRect === null || colRect.right - colRect.left <= 0) colRect = { left: 0, right: vw }
  const left = colRect.left + 8
  const width = Math.max(200, colRect.right - colRect.left - 16)
  // Bottom-anchor: the panel's bottom edge sits 6px above the chip and grows upward.
  // Content-sized (no fixed 70vh), so a short/one-line diff renders as a short panel.
  const bottom = vh - chipRect.top + 6
  // Ceiling: never taller than 70vh, and never over the viewport top.
  const availAbove = chipRect.top - 6 - 8
  const maxHeight = Math.max(120, Math.min(Math.round(vh * 0.7), availAbove))
  return { left, width, bottom, maxHeight }
}

function MemoryFooterAction(props: MemoryFooterActionProps): React.ReactElement | null {
  const messageId = typeof props.messageId === 'string' ? props.messageId : null
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : null
  const wrapRef = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<{
    phase: 'loading' | 'done'
    entry: MemoryDiffEntry | null
    open: boolean
    pos: PopPos | null
  }>({ phase: 'loading', entry: null, open: false, pos: null })

  useEffect(() => {
    if (messageId === null || sessionId === null) {
      setState({ phase: 'done', entry: null, open: false, pos: null })
      return
    }
    let alive = true
    let attempts = 0
    setState({ phase: 'loading', entry: null, open: false, pos: null })
    const tryFetch = (): void => {
      if (!alive) return
      const url = '/memory-footer/diff-of-message?sessionId='
        + encodeURIComponent(sessionId) + '&messageId=' + encodeURIComponent(messageId)
      void fetch(url)
        .then((response) => response.json())
        .then((res: MemoryDiffEntry | null) => {
          if (!alive) return
          if (res === null && attempts < 2) {
            attempts++
            window.setTimeout(tryFetch, attempts === 1 ? 600 : 1600)
          } else {
            setState((s) => ({ phase: 'done', entry: res, open: s.open, pos: s.pos }))
          }
        })
        .catch(() => {
          if (alive) setState({ phase: 'done', entry: null, open: false, pos: null })
        })
    }
    tryFetch()
    return () => { alive = false }
  }, [messageId, sessionId])

  // While open, follow resize/scroll and keep the panel clamped to the area.
  useEffect(() => {
    if (!state.open) return
    const remeasure = (): void => {
      if (wrapRef.current !== null) {
        setState((s) => (s.open ? { ...s, pos: measurePop(wrapRef.current as HTMLElement) } : s))
      }
    }
    window.addEventListener('resize', remeasure)
    window.addEventListener('scroll', remeasure, true)
    return () => {
      window.removeEventListener('resize', remeasure)
      window.removeEventListener('scroll', remeasure, true)
    }
  }, [state.open])

  const entry = state.entry
  if (state.phase !== 'done' || entry === null) return null
  if (entry.added === 0 && entry.removed === 0) return null

  const rows: React.ReactNode[] = []
  if (state.open) {
    for (const file of entry.files) {
      rows.push(
        <div key={`p:${file.name}`} style={pathStyle}>{file.name}</div>,
      )
      for (let i = 0; i < file.lines.length; i++) {
        const d = file.lines[i]!
        rows.push(
          <div key={`l:${file.name}:${i}`} style={d.t === '+' ? addStyle : d.t === '-' ? delStyle : ctxStyle}>
            {d.s}
          </div>,
        )
      }
    }
  }

  const popStyle: React.CSSProperties | undefined = state.open && state.pos
    ? {
        position: 'fixed',
        left: state.pos.left,
        width: state.pos.width,
        bottom: state.pos.bottom,
        maxHeight: state.pos.maxHeight,
        height: 'auto',
        top: 'auto',
        right: 'auto',
        zIndex: 60,
        display: 'flex',
        flexDirection: 'column',
        textAlign: 'left',
      }
    : undefined

  return (
    <div style={actionStyle} ref={wrapRef}>
      <button
        type="button"
        style={state.open ? { ...chipStyle, ...chipHoverStyle } : chipStyle}
        onClick={() => {
          const nextOpen = !state.open
          let pos = state.pos
          if (nextOpen && wrapRef.current !== null) pos = measurePop(wrapRef.current)
          setState((s) => ({ ...s, open: nextOpen, pos: nextOpen ? pos : null }))
        }}
        title={state.open ? '收起记忆变更' : '展开记忆变更'}
        aria-expanded={state.open}
      >
        <span style={caretStyle}>{state.open ? '▾' : '▸'}</span>
        <span style={prefixStyle}>记忆：</span>
        {entry.added > 0 ? <span style={plusStyle}>+{entry.added}</span> : null}
        {entry.removed > 0 ? <span style={minusStyle}>-{entry.removed}</span> : null}
      </button>
      {state.open ? (
        <div style={popStyle}>
          <div style={diffStyle}>
            <div style={bodyStyle}>{rows}</div>
            <div style={footStyle}>
              └ +{entry.added} -{entry.removed} · {entry.files.length} 个文件
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

export const inject = ['slots']

export function apply(ctx: Context): void {
  const slots = ctx.get('slots') as {
    inject(key: string, callback: () => unknown): () => void
    register(options: object, component: unknown): () => void
  } | undefined
  if (slots === undefined) return
  slots.inject('conversation.chat.assistant-actions', () => slots.register(
    {
      name: 'conversation.chat.assistant-actions',
      id: 'memory-footer',
      order: 20,
      label: '记忆',
    },
    MemoryFooterAction,
  ))
}
