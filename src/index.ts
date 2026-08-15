/**
 * dsh-memory-footer — host half.
 *
 * Watches `$DSH_HOME/memory/*.md` and journals the per-turn line diff
 * (LCS) keyed by (sessionId, turn). A `session/event` listener keeps a
 * messageId → turn map (assistant/message events carry both), and the
 * `/memory-footer/diff-of-message` HTTP route answers the client badge with
 * the entry for one closing message. The baseline is snapshotted at plugin
 * activation, so the installing turn already counts correctly.
 *
 * Types: the plugin touches only a small slice of the fs / webServer /
 * dshHomePath surfaces, so it declares minimal local faces instead of pulling
 * the full @deepseek-ai type tree into a standalone build.
 */
import type { Context } from '@deepseek-ai/cordis'

/** One changed line: ' ' context, '+' added, '-' removed. */
export interface MemoryDiffLine { t: ' ' | '+' | '-'; s: string }

/** One file's change with a capped diff body. */
export interface MemoryDiffFile {
  name: string
  added: number
  removed: number
  lines: MemoryDiffLine[]
}

/** The JSON entry the client badge renders (null = no changes / unknown). */
export interface MemoryDiffEntry {
  added: number
  removed: number
  files: MemoryDiffFile[]
}

/* ── Minimal local service faces ─────────────────────────────────────── */

interface FsTarget { key: string }

interface FsEntry {
  name: string
  type: 'file' | 'directory' | 'other'
  target: FsTarget
}

interface FsLike {
  resolve(path: string): Promise<FsTarget>
  listDir(target: FsTarget): Promise<FsEntry[]>
  readText(target: FsTarget): Promise<string>
}

interface WebRouteLike {
  kind: 'exact' | 'prefix'
  path: string
  handler: (req: { url?: string }, res: { writeHead(status: number, headers: Record<string, string>): unknown; end(body?: string): unknown }) => void | Promise<void>
}

interface WebServerLike {
  register(route: WebRouteLike): () => void
}

interface HostContext {
  fs: FsLike
  webServer: WebServerLike
  get(name: string): unknown
  on(name: string, listener: (...args: unknown[]) => unknown): unknown
  effect(callback: () => unknown, label?: string): unknown
}

export const inject = ['fs', 'webServer']

export function apply(ctx: Context): void {
  const host = ctx as unknown as HostContext
  const fs = host.fs
  const homePathFn = host.get('dshHomePath') as ((...segments: string[]) => string) | undefined
  const memoryPath = typeof homePathFn === 'function' ? homePathFn('memory') : null

  let baseline: Record<string, string> | null = null
  let initPromise: Promise<void> | null = null
  const journal = new Map<string, Map<number, MemoryDiffEntry | null>>()
  const msgTurn = new Map<string, Map<string, number>>()

  async function readMemoryFiles(): Promise<Record<string, string>> {
    const files: Record<string, string> = {}
    if (memoryPath === null) return files
    try {
      const dir = await fs.resolve(memoryPath)
      const entries = await fs.listDir(dir)
      for (const entry of entries) {
        if (entry.type !== 'file' || !entry.name.endsWith('.md')) continue
        try { files[entry.name] = await fs.readText(entry.target) } catch { /* unreadable file */ }
      }
    } catch { /* memory dir absent */ }
    return files
  }

  function ensureInit(): Promise<void> {
    if (initPromise === null) {
      initPromise = readMemoryFiles().then((current) => { baseline = current })
    }
    return initPromise
  }

  /** Line-level LCS diff: [{t, s}] in reading order. */
  function diffLines(a: string[], b: string[]): MemoryDiffLine[] {
    const n = a.length
    const m = b.length
    const dp: number[][] = []
    for (let i = 0; i <= n; i++) dp.push(new Array<number>(m + 1).fill(0))
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
      }
    }
    const out: MemoryDiffLine[] = []
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (a[i] === b[j]) { out.push({ t: ' ', s: a[i]! }); i++; j++ }
      else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) { out.push({ t: '-', s: a[i]! }); i++ }
      else { out.push({ t: '+', s: b[j]! }); j++ }
    }
    while (i < n) { out.push({ t: '-', s: a[i]! }); i++ }
    while (j < m) { out.push({ t: '+', s: b[j]! }); j++ }
    return out
  }

  function computeEntry(before: Record<string, string>, after: Record<string, string>): MemoryDiffEntry | null {
    const names = new Set<string>([...Object.keys(before), ...Object.keys(after)])
    let added = 0
    let removed = 0
    const files: MemoryDiffFile[] = []
    for (const name of names) {
      const oldText = before[name]
      const newText = after[name]
      if (oldText === newText) continue
      const oldLines = oldText === undefined ? [] : oldText.split('\n')
      const newLines = newText === undefined ? [] : newText.split('\n')
      let fileAdded = 0
      let fileRemoved = 0
      const lines: MemoryDiffLine[] = []
      if (oldLines.length + newLines.length <= 3000) {
        const raw = diffLines(oldLines, newLines)
        for (const d of raw) {
          if (d.t === '+') { fileAdded++; if (lines.length < 80) lines.push(d) }
          else if (d.t === '-') { fileRemoved++; if (lines.length < 80) lines.push(d) }
        }
      } else {
        const olds = new Set(oldLines)
        const news = new Set(newLines)
        fileRemoved = oldLines.length - oldLines.filter((line) => news.has(line)).length
        fileAdded = newLines.length - newLines.filter((line) => olds.has(line)).length
      }
      added += fileAdded
      removed += fileRemoved
      files.push({ name, added: fileAdded, removed: fileRemoved, lines })
      if (files.length >= 20) break
    }
    if (added === 0 && removed === 0) return null
    return { added, removed, files }
  }

  function journalTurn(sessionId: string, turn: number, entry: MemoryDiffEntry | null): void {
    let turns = journal.get(sessionId)
    if (turns === undefined) { turns = new Map(); journal.set(sessionId, turns) }
    turns.set(turn, entry)
    if (turns.size > 400) {
      const firstKey = turns.keys().next().value
      if (firstKey !== undefined) turns.delete(firstKey)
    }
  }

  // messageId → turn, from assistant/message events (data.turn + data.message.id).
  host.on('session/event', (session, event) => {
    const ev = event as { type?: string; data?: { turn?: unknown; message?: { id?: unknown } } } | undefined
    if (!ev || ev.type !== 'assistant/message') return
    const data = ev.data ?? {}
    const msgId = data.message && typeof data.message.id === 'string' ? data.message.id : null
    const turn = typeof data.turn === 'number' ? data.turn : null
    if (msgId === null || turn === null) return
    const sessionId = String((session as { id: unknown }).id)
    let map = msgTurn.get(sessionId)
    if (map === undefined) { map = new Map(); msgTurn.set(sessionId, map) }
    map.set(msgId, turn)
    if (map.size > 1000) {
      const firstKey = map.keys().next().value
      if (firstKey !== undefined) map.delete(firstKey)
    }
  })

  // Every turn close: diff vs baseline → journal → advance baseline.
  host.on('agent/turn-stopping', async (payload) => {
    const p = payload as { agent?: { id?: unknown } | null; turn?: unknown } | undefined
    const agent = p?.agent
    const turn = p?.turn
    if (!agent || typeof turn !== 'number') return
    await ensureInit()
    const current = await readMemoryFiles()
    const entry = computeEntry(baseline ?? {}, current)
    baseline = current
    journalTurn(String(agent.id), turn, entry)
  })

  // HTTP RPC for the client badge: /memory-footer/diff-of-message?sessionId=..&messageId=..
  host.effect(() => host.webServer.register({
    kind: 'exact',
    path: '/memory-footer/diff-of-message',
    handler: (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sessionId = url.searchParams.get('sessionId')
      const messageId = url.searchParams.get('messageId')
      let body: MemoryDiffEntry | null = null
      if (sessionId !== null && messageId !== null) {
        const map = msgTurn.get(sessionId)
        const turn = map?.get(messageId)
        if (typeof turn === 'number') {
          const entry = journal.get(sessionId)?.get(turn)
          body = entry === undefined ? null : entry
        }
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(body))
    },
  }), 'dsh-memory-footer: diff route')

  // Baseline snapshot at activation so the installing turn already counts.
  void ensureInit()
}
