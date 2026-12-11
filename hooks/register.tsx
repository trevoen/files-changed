import type { Register } from 'claude-code'

import type { Changes, FileChange, Kept } from '../types'

// Baselines are raw bytes in base64 (the earlier text-baseline value lived
// under another key, so it is never read as base64).
const changes = { plugin: 'files-changed', key: 'tracked' } as const
const isOpen = { plugin: 'files-changed', key: 'isOpen' } as const
const saved = { plugin: 'files-changed', key: 'saved' } as const
const keptGit = { plugin: 'files-changed', key: 'keptGit' } as const

// Above this edit distance the exact diff is skipped and per-edit counts are used.
const MAX_EDIT_DISTANCE = 20000

type Patch = readonly { lines: readonly string[] }[]

type Snapshot = { baseline: string | null; isNew: boolean }

function decodeBase64(b64: string): string {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)

  return new TextDecoder().decode(bytes)
}

function toLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n').map(l => (l.endsWith('\r') ? l.slice(0, -1) : l))
  if (lines[lines.length - 1] === '') lines.pop()

  return lines
}

// Myers' O((N+M)D) shortest edit script length, insertions and deletions only.
function editDistance(a: string[], b: string[], maxD: number): number {
  const n = a.length
  const m = b.length
  const max = Math.min(n + m, maxD)
  const off = max + 1
  const v = new Int32Array(2 * max + 3)

  const at = (i: number): number => v[off + i] ?? 0
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? at(k + 1) : at(k - 1) + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[off + k] = x
      if (x >= n && y >= m) return d
    }
  }

  return -1
}

function countDiff(before: string, after: string): { added: number; removed: number } | null {
  let a = toLines(before)
  let b = toLines(after)

  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  a = a.slice(start, endA)
  b = b.slice(start, endB)

  const d = editDistance(a, b, MAX_EDIT_DISTANCE)
  if (d < 0) return null
  const common = (a.length + b.length - d) / 2

  return { added: b.length - common, removed: a.length - common }
}

// Above this many cells the LCS table is skipped and only the first change is located.
const MAX_LCS_CELLS = 4_000_000

/**
 * 1-based lines of `after` where each changed block starts, in order. A block
 * that only deletes points at the line now standing where the text was.
 */
export function changedBlockStarts(before: string, after: string): number[] {
  const a = toLines(before)
  const b = toLines(after)

  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  if (start === endA && start === endB) return []

  const clamp = (line: number) => Math.max(1, Math.min(line, Math.max(b.length, 1)))
  const x = a.slice(start, endA)
  const y = b.slice(start, endB)
  const n = x.length
  const m = y.length
  if ((n + 1) * (m + 1) > MAX_LCS_CELLS) return [clamp(start + 1)]

  // lcs[i * (m + 1) + j]: LCS length of x[i..] and y[j..].
  const w = m + 1
  const lcs = new Uint32Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] =
        x[i] === y[j]
          ? (lcs[(i + 1) * w + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * w + j] ?? 0, lcs[i * w + j + 1] ?? 0)
    }
  }

  // Changed blocks as 0-based, end-exclusive ranges of `b`.
  const blocks: { from: number; to: number }[] = []
  let i = 0
  let j = 0
  let openAt = -1
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) {
      if (openAt >= 0) blocks.push({ from: openAt, to: start + j })
      openAt = -1
      i++
      j++
      continue
    }
    if (openAt < 0) openAt = start + j
    if (j < m && (i >= n || (lcs[i * w + j + 1] ?? 0) >= (lcs[(i + 1) * w + j] ?? 0))) j++
    else i++
  }
  if (openAt >= 0) blocks.push({ from: openAt, to: start + j })

  // Blocks apart by blank lines alone are one change, as the editor extension shows them.
  const merged: { from: number; to: number }[] = []
  for (const block of blocks) {
    const prev = merged[merged.length - 1]
    const gap = prev ? b.slice(prev.to, block.from) : []
    if (prev && gap.length <= MAX_BLANK_GAP && gap.every(line => line.trim() === '')) prev.to = block.to
    else merged.push({ ...block })
  }

  const starts: number[] = []
  for (const block of merged) {
    const line = clamp(block.from + 1)
    if (starts[starts.length - 1] !== line) starts.push(line)
  }

  return starts
}

const MAX_BLANK_GAP = 2

const SYNC_MS = 1000

// A session folder nobody has written to for this long is removed.
const KEEP_MS = 14 * 24 * 60 * 60 * 1000

// What the band holds, kept on disk beside the originals so a resume brings it back.
const BAND_FILE = 'band.json'
type BandFile = {
  version: 1
  // Claude's own changes, each with the file holding where Claude started.
  files: Record<string, { orig: string | null; isNew: boolean; added: number; removed: number }>
  kept?: Kept
}

function sessionsRoot(home: string): string {
  return `${home.replace(/\\/g, '/')}/.claude/files-changed/sessions`
}

function sessionDir(home: string, sessionId: string): string {
  return `${sessionsRoot(home)}/${sessionId}`
}

function origName(path: string): string {
  return `${hashPath(path)}.orig`
}

function escapeMarkdown(text: string): string {
  return text.replace(/([\\`*_[\]()<>#!|])/g, '\\$1')
}

function fileUrl(path: string): string {
  const p = path.replace(/\\/g, '/')

  return encodeURI(`file://${p.startsWith('/') ? '' : '/'}${p}`)
}

function countPatch(patch: Patch): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const hunk of patch) {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) added++
      else if (line.startsWith('-')) removed++
    }
  }

  return { added, removed }
}

function computeChange(
  prev: FileChange | undefined,
  snap: Snapshot,
  after: string | undefined,
  patch: Patch,
): FileChange {
  const { baseline, isNew } = prev ?? snap
  const counts =
    baseline !== null && after !== undefined ? countDiff(decodeBase64(baseline), after) : null
  if (counts) return { added: counts.added, removed: counts.removed, baseline, isNew }

  const delta = countPatch(patch)

  return {
    added: (prev?.added ?? 0) + delta.added,
    removed: (prev?.removed ?? 0) + delta.removed,
    baseline,
    isNew,
  }
}

function applyChange(all: Changes, path: string, change: FileChange): Changes {
  const copy = { ...all }
  if (change.added === 0 && change.removed === 0 && !change.isNew) delete copy[path]
  else copy[path] = change

  return copy
}

function under(p: string, root: string | undefined): string | null {
  if (!root) return null
  const base = root.replace(/\\/g, '/').replace(/\/$/, '') + '/'

  return p.toLowerCase().startsWith(base.toLowerCase()) ? p.slice(base.length) : null
}

// Workspace-relative where it can be, else home-relative (`~/...`), else absolute.
function splitPath(path: string, cwd: string, home?: string): { name: string; dir: string } {
  const p = path.replace(/\\/g, '/')
  const inHome = under(p, home)
  const rel = under(p, cwd) ?? (inHome !== null ? `~/${inHome}` : p)
  const cut = rel.lastIndexOf('/')

  const dir = cut < 0 ? '' : rel.slice(0, cut)
  const name = cut < 0 ? rel : rel.slice(cut + 1)

  // Shown the way the editor shows it: backslashes for a Windows path.
  return { name, dir: /^[A-Za-z]:/.test(path) ? dir.replace(/\//g, '\\') : dir }
}

const ROW_HOVER = 'rgba(128,128,128,0.16)'

function badge(fill: string, text: string, ink: string): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">` +
    `<rect x="1" y="2" width="14" height="12" rx="2" fill="${fill}"/>` +
    `<text x="8" y="11.2" font-family="Segoe UI,Arial,sans-serif" font-size="${text.length > 2 ? 5.5 : 7}" ` +
    `font-weight="700" fill="${ink}" text-anchor="middle">${text}</text></svg>`
  )
}

// A small per-language glyph in the spirit of the editor's file icons.
function fileIcon(name: string): string {
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''
  switch (ext) {
    case 'py':
      return (
        `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">` +
        `<path d="M7.8 1.5c-3 0-2.9 1.3-2.9 1.3v1.6h3v.5H3.6S1.5 4.6 1.5 7.9s1.8 3.2 1.8 3.2h1.1V9.5s0-1.8 1.8-1.8h3s1.7 0 1.7-1.6V3.2s.3-1.7-3.1-1.7z" fill="#3b7bbf"/>` +
        `<path d="M8.2 14.5c3 0 2.9-1.3 2.9-1.3v-1.6h-3v-.5h4.3s2.1.3 2.1-3-1.8-3.2-1.8-3.2h-1.1v1.6s0 1.8-1.8 1.8h-3s-1.7 0-1.7 1.6v2.9s-.3 1.7 3.1 1.7z" fill="#f2c94c"/>` +
        `<circle cx="6.3" cy="2.9" r=".55" fill="#fff"/><circle cx="9.7" cy="13.1" r=".55" fill="#fff"/></svg>`
      )
    case 'md':
    case 'mdx':
      return (
        `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">` +
        `<circle cx="8" cy="8" r="6.2" fill="none" stroke="#4d9de0" stroke-width="1.4"/>` +
        `<rect x="7.3" y="7" width="1.4" height="4.4" rx=".6" fill="#4d9de0"/>` +
        `<circle cx="8" cy="4.9" r=".85" fill="#4d9de0"/></svg>`
      )
    case 'ts':
    case 'tsx':
      return badge('#3178c6', 'TS', '#fff')
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return badge('#e8d44d', 'JS', '#222')
    case 'json':
      return badge('#cbcb41', '{}', '#222')
    case 'yml':
    case 'yaml':
      return badge('#cb4b4b', 'YML', '#fff')
    case 'sql':
      return badge('#e38c00', 'SQL', '#fff')
    case 'sh':
    case 'ps1':
      return badge('#4d5a5e', '>_', '#fff')
    case 'env':
      return badge('#7a7a7a', 'ENV', '#fff')
    default:
      return (
        `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">` +
        `<path d="M4 1.5h5.2L12.5 4.8V14a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5V2a.5.5 0 0 1 .5-.5z" fill="none" stroke="#9aa0a6" stroke-width="1.1"/>` +
        `<path d="M9 1.7V5h3.3" fill="none" stroke="#9aa0a6" stroke-width="1.1"/></svg>`
      )
  }
}

function hashPath(path: string): string {
  let h = 5381
  for (let i = 0; i < path.length; i++) h = ((h << 5) + h + path.charCodeAt(i)) >>> 0

  return h.toString(16)
}

// VS Code's CLI; on Windows `code` is a .cmd script, so it goes through cmd.exe.
function codeArgv(args: string[], onWindows: boolean): string[] {
  return onWindows ? ['cmd.exe', '/d', '/c', 'code', ...args] : ['code', ...args]
}

// The companion extension from 0.2.0 on, which answers the inline-diff link.
const EDITOR_EXTENSION = /^local\.files-changed-editor-(?:0\.(?:[2-9]|\d{2,})|[1-9]\d*)\.\d+/

function toBase64(text: string): string {
  let bin = ''
  for (const byte of new TextEncoder().encode(text)) bin += String.fromCharCode(byte)

  return btoa(bin)
}

// base64url carries only [A-Za-z0-9_-], so cmd.exe passes the link through untouched.
function toBase64Url(text: string): string {
  return toBase64(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// How often, in sync ticks, the repository's git status is read again.
const GIT_EVERY = 2

function sameFile(a: string, b: string): boolean {
  return a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()
}

// The key a file is tracked under, whatever its spelling (slashes, drive letter case).
function findKey(all: Changes, path: string): string | undefined {
  if (all[path]) return path

  return Object.keys(all).find(k => sameFile(k, path))
}

function relTo(path: string, root: string): string | null {
  return under(path.replace(/\\/g, '/'), root)
}

// A file of the repository as the editor spells it: backslashes on Windows.
function repoPath(root: string, rel: string): string {
  const full = `${root.replace(/\\/g, '/')}/${rel}`

  return /^[A-Za-z]:/.test(full) ? full.replace(/\//g, '\\') : full
}

// Whether `rel` is untracked: listed itself, or inside an untracked folder (`dir/`).
function isUntracked(rel: string, untracked: readonly string[]): boolean {
  const r = rel.toLowerCase()

  return untracked.some(u => (u.endsWith('/') ? r.startsWith(u) : r === u))
}

export const register: Register = on => {
  // Which changed block a click on each file last went to; a click goes to the next.
  const cursor = new Map<string, number>()

  // The git repository of the session's folder; null outside one, where the
  // band lists Claude's own changes alone.
  let repoRoot: string | null = null

  // A row from git keeps counting against the commit and remembers where
  // Claude started, for the band's Undo; any other file is tracked from
  // Claude's first change, and listed only where git status would list it.
  const record = (
    latest: Changes,
    path: string,
    snap: Snapshot,
    after: string | undefined,
    patch: Patch,
  ): Changes => {
    const key = findKey(latest, path) ?? path
    const cur = latest[key]
    if (cur?.gitRoot) {
      const counts =
        cur.baseline !== null && after !== undefined ? countDiff(decodeBase64(cur.baseline), after) : null
      const claude = cur.claude ?? { baseline: snap.baseline, isNew: snap.isNew }

      return { ...latest, [key]: { ...cur, ...(counts ?? {}), claude } }
    }
    const change = computeChange(cur, snap, after, patch)
    if (repoRoot === null) return applyChange(latest, key, change)
    const shown = change.isNew && relTo(path, repoRoot) !== null

    return applyChange(latest, key, { ...change, shown })
  }

  on('tool.call', { tool: 'Edit' }, async ($, e, next) => {
    const path = e.file_path
    let snap: Snapshot = { baseline: null, isNew: false }
    try {
      const all = (await $.state.get(changes)).value ?? {}
      const prev = all[findKey(all, path) ?? path]
      if (!prev || (prev.gitRoot && !prev.claude)) {
        try {
          snap = { baseline: (await $.fs.read(path, { as: 'bytes' })).base64, isNew: false }
        } catch {
          if (!(await $.fs.exists(path))) snap = { baseline: '', isNew: true }
        }
      }
    } catch {
      // Tracking is best effort; the edit goes on regardless.
    }

    const ran = await next(e)
    if (ran.deny !== undefined || ran.isError === true || !ran.result || ran.result.staged) {
      return ran
    }

    try {
      let after: string | undefined
      try {
        after = await $.fs.read(path)
      } catch {
        after = undefined
      }
      const latest = (await $.state.get(changes)).value ?? {}
      await $.state.set(changes, record(latest, path, snap, after, ran.result.structuredPatch))
    } catch {
      // Never let the tracker break the edit itself.
    }

    return ran
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    const path = e.file_path
    let snap: Snapshot = { baseline: null, isNew: false }
    try {
      const all = (await $.state.get(changes)).value ?? {}
      const prev = all[findKey(all, path) ?? path]
      if (!prev || (prev.gitRoot && !prev.claude)) {
        try {
          snap = { baseline: (await $.fs.read(path, { as: 'bytes' })).base64, isNew: false }
        } catch {
          if (!(await $.fs.exists(path))) snap = { baseline: '', isNew: true }
        }
      }
    } catch {
      // Tracking is best effort; the write goes on regardless.
    }

    const ran = await next(e)
    if (ran.deny !== undefined || ran.isError === true || !ran.result) return ran

    try {
      let after: string | undefined
      try {
        after = await $.fs.read(path)
      } catch {
        after = ran.result.content
      }
      const latest = (await $.state.get(changes)).value ?? {}
      await $.state.set(changes, record(latest, path, snap, after, ran.result.structuredPatch))
    } catch {
      // Never let the tracker break the write itself.
    }

    return ran
  }).catch(($, e, next) => next(e))

  // Shares the tracked files with the companion VS Code extension through
  // ~/.claude/files-changed/sessions/<session>/: a manifest plus one .orig file
  // per tracked file holding its original bytes. The extension changes only an
  // .orig (keeping a hunk) or the file itself (undoing a hunk); this loop reads
  // both back into the band's counts.
  on('session.start', async ($, e, next) => {
    const started = await next(e)

    try {
      // Git's answer, or null where it fails or is cut short.
      const git = async (args: string[]): Promise<string | null> => {
        try {
          const r = await $.process.run(['git', ...args])

          return r.exitCode === 0 && !r.isStdoutTruncated ? r.stdout : null
        } catch {
          return null
        }
      }
      const top = (await git(['-C', await $.session.cwd(), 'rev-parse', '--show-toplevel']))?.trim()
      repoRoot = top ? top : null

      const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
      if (!home) return started
      const id = await $.session.id()
      const dir = sessionDir(home, id)

      // A resumed conversation gets its band back: the folder it used comes
      // back with the transcript, and its band.json and originals are on disk.
      const from = (await $.state.get(saved)).value?.dir ?? dir
      try {
        const held = await $.state.get(changes)
        const bandPath = `${from}/${BAND_FILE}`
        if (Object.keys(held.value ?? {}).length === 0 && (await $.fs.exists(bandPath))) {
          const band = JSON.parse(await $.fs.read(bandPath)) as BandFile
          const restored: Changes = {}
          for (const [p, f] of Object.entries(band.files ?? {})) {
            let baseline: string | null = null
            if (f.orig !== null) {
              try {
                baseline = (await $.fs.read(`${from}/${f.orig}`, { as: 'bytes' })).base64
              } catch {
                baseline = f.isNew ? '' : null
              }
            }
            restored[p] = { added: f.added, removed: f.removed, baseline, isNew: f.isNew }
          }
          if (Object.keys(restored).length > 0) {
            await $.state.set(changes, restored, { ifVersion: held.version })
          }
          if (band.kept && Object.keys(band.kept).length > 0) await $.state.set(keptGit, band.kept)
        }
      } catch {
        // A band that cannot be read back starts empty.
      }
      await $.state.set(saved, { dir }, { lasts: 'transcript' })

      // Folders of conversations left alone for long are dropped.
      try {
        const root = sessionsRoot(home)
        const now = await $.clock.now()
        for (const entry of await $.fs.list(root)) {
          const sub = `${root}/${entry.name}`
          if (entry.kind !== 'dir' || sub === dir || sub === from) continue
          const inside = await $.fs.list(sub)
          const newest = Math.max(entry.mtimeMs, ...inside.map(f => f.mtimeMs))
          if (now - newest < KEEP_MS) continue
          for (const f of inside) await $.fs.remove(`${sub}/${f.name}`)
          await $.fs.remove(sub)
        }
      } catch {
        // Cleanup is retried at the next session start.
      }

      // The repository's git status as band rows: each modified (or deleted)
      // tracked file against the last commit, and Claude's own new files only
      // while git lists them as untracked. A commit rebuilds the rows.
      let lastHead: string | undefined
      const scanGit = async (input: Changes, kept: Kept): Promise<{ all: Changes; kept: Kept } | null> => {
        const root = repoRoot
        if (root === null) return null
        const head = (await git(['-C', root, 'rev-parse', 'HEAD']))?.trim()
        const listed = await git(['-C', root, 'diff', 'HEAD', '--name-only', '--no-renames', '-z', '--diff-filter=MD'])
        const others = await git(['-C', root, 'ls-files', '--others', '--exclude-standard', '--directory', '-z'])
        if (!head || listed === null || others === null) return null

        const all: Changes = { ...input }
        let keptNow: Kept = { ...kept }
        if (lastHead !== undefined && head !== lastHead) {
          for (const [p, c] of Object.entries(all)) {
            if (!c.gitRoot) continue
            delete all[p]
            if (c.claude) {
              all[p] = { added: c.added, removed: c.removed, baseline: c.claude.baseline, isNew: c.claude.isNew, shown: false }
            }
          }
          keptNow = {}
        }
        lastHead = head

        const modified = listed.split('\0').filter(Boolean)
        const isModified = new Set(modified.map(r => r.toLowerCase()))
        const untracked = others.split('\0').filter(Boolean).map(r => r.toLowerCase())

        // Rows git no longer lists were committed or put back.
        for (const [p, c] of Object.entries(all)) {
          if (!c.gitRoot) continue
          const rel = relTo(p, root)
          if (rel === null || !isModified.has(rel.toLowerCase())) delete all[p]
        }
        for (const k of Object.keys(keptNow)) {
          const rel = relTo(k, root)
          if (rel === null || !isModified.has(rel.toLowerCase())) delete keptNow[k]
        }

        for (const rel of modified) {
          const key = findKey(all, repoPath(root, rel))
          const existing = key === undefined ? undefined : all[key]
          if (existing?.gitRoot) continue
          const p = key ?? repoPath(root, rel)
          const fileM = (await $.fs.exists(p)) ? (await $.fs.stat(p)).mtimeMs : -1
          const keptKey = Object.keys(keptNow).find(k => sameFile(k, p))
          if (keptKey !== undefined) {
            if (!existing && keptNow[keptKey] === fileM) continue
            delete keptNow[keptKey]
          }
          const atHead = await git(['-C', root, 'show', `HEAD:${rel}`])
          if (atHead === null || atHead.includes('\0')) continue
          let now = ''
          try {
            now = fileM < 0 ? '' : await $.fs.read(p)
          } catch {
            continue
          }
          const counts = countDiff(atHead, now)
          if (!counts || (counts.added === 0 && counts.removed === 0)) continue
          all[p] = {
            added: counts.added,
            removed: counts.removed,
            baseline: toBase64(atHead),
            isNew: false,
            gitRoot: root,
            ...(existing ? { claude: { baseline: existing.baseline, isNew: existing.isNew } } : {}),
          }
        }

        // Claude's own files show as git status would: new and not ignored.
        for (const [p, c] of Object.entries(all)) {
          if (c.gitRoot) continue
          const rel = relTo(p, root)
          const shown = rel !== null && c.isNew && isUntracked(rel, untracked)
          if (c.shown !== shown) all[p] = { ...c, shown }
        }

        return { all, kept: keptNow }
      }

      const seen = new Map<string, { orig?: number; file?: number; base?: string }>()
      let lastManifest = ''
      let lastBand = ''
      let ticks = 0
      let busy = false

      $.clock.every(SYNC_MS, () => {
        if (busy) return
        busy = true
        void (async () => {
          try {
            const held = await $.state.get(changes)
            const keptHeld = await $.state.get(keptGit)
            const all = held.value ?? {}
            let kept: Kept = keptHeld.value ?? {}
            let result: Changes = all
            let changed = false
            let keptChanged = false
            const wanted = new Set<string>()

            for (const [p, c] of Object.entries(all)) {
              const mark = seen.get(p) ?? {}
              seen.set(p, mark)
              let baseline = c.baseline

              // The editor extension reads the .orig of each listed file.
              if (baseline !== null && c.shown !== false) {
                const origPath = `${dir}/${origName(p)}`
                wanted.add(origName(p))
                const origStat = (await $.fs.exists(origPath)) ? await $.fs.stat(origPath) : null
                if (!origStat || (mark.base !== undefined && mark.base !== baseline && origStat.mtimeMs === mark.orig)) {
                  await $.fs.write(origPath, { base64: baseline })
                  mark.orig = (await $.fs.stat(origPath)).mtimeMs
                  mark.base = baseline
                } else if (origStat.mtimeMs !== mark.orig) {
                  // Changed by the extension (a kept hunk), or first sight after a reload.
                  baseline = (await $.fs.read(origPath, { as: 'bytes' })).base64
                  mark.orig = origStat.mtimeMs
                  mark.base = baseline
                }
              }
              // Where Claude started on a row from git, for the band's Undo after a resume.
              if (c.claude && c.claude.baseline !== null) {
                const claudePath = `${dir}/c${origName(p)}`
                wanted.add(`c${origName(p)}`)
                if (!(await $.fs.exists(claudePath))) await $.fs.write(claudePath, { base64: c.claude.baseline })
              }

              const fileM = (await $.fs.exists(p)) ? (await $.fs.stat(p)).mtimeMs : -1
              if (fileM === mark.file && baseline === c.baseline) continue
              mark.file = fileM

              if (fileM < 0 && c.isNew) {
                result = { ...result }
                delete result[p]
                changed = true
                continue
              }
              if (baseline === null) continue

              // A file deleted since counts as all of its lines removed; Undo brings it back.
              const counts = countDiff(decodeBase64(baseline), fileM < 0 ? '' : await $.fs.read(p))
              if (!counts) continue
              const updated: FileChange = { ...c, added: counts.added, removed: counts.removed, baseline }
              if (
                updated.added !== c.added ||
                updated.removed !== c.removed ||
                updated.baseline !== c.baseline
              ) {
                result = applyChange(result, p, updated)
                changed = true
                // Every hunk kept in the editor: the file stays off the band until it changes again.
                if (c.gitRoot && !(p in result)) {
                  kept = { ...kept, [p]: fileM }
                  keptChanged = true
                }
              }
            }

            if (ticks++ % GIT_EVERY === 0) {
              const scanned = await scanGit(result, kept)
              if (scanned) {
                if (JSON.stringify(scanned.all) !== JSON.stringify(result)) {
                  result = scanned.all
                  changed = true
                }
                if (JSON.stringify(scanned.kept) !== JSON.stringify(kept)) {
                  kept = scanned.kept
                  keptChanged = true
                }
              }
            }

            if (changed) await $.state.set(changes, result, { ifVersion: held.version })
            if (keptChanged) await $.state.set(keptGit, kept, { ifVersion: keptHeld.version })

            // Manifest and .orig files follow what the band lists.
            const files: Record<string, { orig: string | null; isNew: boolean }> = {}
            for (const [p, c] of Object.entries(result)) {
              if (c.shown === false) continue
              files[p] = { orig: c.baseline === null ? null : origName(p), isNew: c.isNew }
            }
            const body = JSON.stringify(files)
            if (body !== lastManifest) {
              if (Object.keys(files).length === 0) {
                if (await $.fs.exists(`${dir}/manifest.json`)) await $.fs.remove(`${dir}/manifest.json`)
              } else {
                await $.fs.write(
                  `${dir}/manifest.json`,
                  JSON.stringify({ version: 1, updatedAt: await $.clock.now(), files }, null, 2),
                )
              }
              lastManifest = body
            }

            // band.json keeps Claude's own changes for a resume; rows from git are read again.
            const band: BandFile['files'] = {}
            for (const [p, c] of Object.entries(result)) {
              if (c.gitRoot) {
                if (!c.claude) continue
                const orig = c.claude.baseline === null ? null : `c${origName(p)}`
                band[p] = { orig, isNew: c.claude.isNew, added: c.added, removed: c.removed }
              } else if (c.shown !== false) {
                band[p] = { orig: c.baseline === null ? null : origName(p), isNew: c.isNew, added: c.added, removed: c.removed }
              }
            }
            const bandBody = JSON.stringify({ band, kept })
            if (bandBody !== lastBand) {
              if (Object.keys(band).length === 0 && Object.keys(kept).length === 0) {
                if (await $.fs.exists(`${dir}/${BAND_FILE}`)) await $.fs.remove(`${dir}/${BAND_FILE}`)
              } else {
                const keptFile: BandFile = { version: 1, files: band, kept }
                await $.fs.write(`${dir}/${BAND_FILE}`, JSON.stringify(keptFile, null, 2))
              }
              lastBand = bandBody
            }
            if (await $.fs.exists(dir)) {
              for (const entry of await $.fs.list(dir)) {
                if (entry.name.endsWith('.orig') && !wanted.has(entry.name)) {
                  await $.fs.remove(`${dir}/${entry.name}`)
                }
              }
            }
            for (const p of [...seen.keys()]) if (!(p in result)) seen.delete(p)
          } catch {
            // A missed tick is retried on the next one.
          } finally {
            busy = false
          }
        })()
      })
    } catch {
      // Without a home folder or session id the band still works; only the editor view is off.
    }

    return started
  })

  // The editor stops showing the session's changes; band.json and the originals
  // stay for a resume, and go with the folder's cleanup at a later session start.
  on('session.end', async ($, e, next) => {
    try {
      const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
      if (home) {
        const manifest = `${sessionDir(home, await $.session.id())}/manifest.json`
        if (await $.fs.exists(manifest)) await $.fs.remove(manifest)
      }
    } catch {
      // Leftovers are ignored by the extension once stale.
    }

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)

    const { value: all = {} } = await $.state.get(changes)
    const entries = Object.entries(all).filter(([, c]) => c.shown !== false)
    if (entries.length === 0) return next(e)
    // The header's Undo takes back Claude's own changes, never the person's.
    const byClaude = entries.filter(([, c]) => !c.gitRoot || c.claude).map(([p]) => p)

    const { value: open = true } = await $.state.get(isOpen)
    const cwd = await $.session.cwd()
    let home: string | undefined
    try {
      home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
    } catch {
      home = undefined
    }
    const ui = $.ui.resolve(e)
    const { Box, Button, Markdown, Text } = ui
    const Svg = 'Svg' in ui ? ui.Svg : undefined
    const revealOnHover = e.surface !== 'terminal'

    let added = 0
    let removed = 0
    for (const [, c] of entries) {
      added += c.added
      removed += c.removed
    }

    // A kept row from git stays off the band until the file changes again.
    const keep = async (paths: readonly string[]) => {
      const { value: cur = {} } = await $.state.get(changes)
      const { value: keptNow = {} } = await $.state.get(keptGit)
      const left = { ...cur }
      const kept = { ...keptNow }
      for (const p of paths) {
        if (cur[p]?.gitRoot) {
          try {
            kept[p] = (await $.fs.exists(p)) ? (await $.fs.stat(p)).mtimeMs : -1
          } catch {
            kept[p] = -1
          }
        }
        delete left[p]
      }
      await $.state.set(keptGit, kept)
      await $.state.set(changes, left)
    }

    // `onlyClaude`: the header's Undo, which puts back where Claude started; a
    // row's own Undo puts a row from git back to the last commit.
    const undo = async (paths: readonly string[], onlyClaude: boolean) => {
      const { value: cur = {} } = await $.state.get(changes)
      const left = { ...cur }
      const failed: string[] = []
      for (const p of paths) {
        const c = cur[p]
        if (!c) continue
        try {
          if (c.gitRoot && onlyClaude) {
            if (!c.claude) continue
            if (c.claude.isNew) {
              if (await $.fs.exists(p)) await $.fs.remove(p)
            } else if (c.claude.baseline !== null) {
              await $.fs.write(p, { base64: c.claude.baseline })
            } else {
              failed.push(p)
              continue
            }
            left[p] = { added: c.added, removed: c.removed, baseline: c.baseline, isNew: c.isNew, gitRoot: c.gitRoot }
            continue
          }
          if (c.gitRoot) {
            const rel = relTo(p, c.gitRoot)
            const r =
              rel === null
                ? null
                : await $.process.run(['git', '-C', c.gitRoot, 'restore', '--source=HEAD', '--staged', '--worktree', '--', rel])
            if (!r || r.exitCode !== 0) {
              failed.push(p)
              continue
            }
          } else if (c.isNew) {
            if (await $.fs.exists(p)) await $.fs.remove(p)
          } else if (c.baseline !== null) {
            await $.fs.write(p, { base64: c.baseline })
          } else {
            failed.push(p)
            continue
          }
          delete left[p]
        } catch {
          failed.push(p)
        }
      }
      await $.state.set(changes, left)
      if (failed.length > 0) {
        $.ui.toast(
          `Undo não foi possível em: ${failed.map(p => splitPath(p, cwd).name).join(', ')}`,
        )
      }
    }

    const onWindows = /^[A-Za-z]:/.test(cwd)

    // The editor extension, when installed, opens the inline diff (original ↔ current).
    const hasEditorExtension = async (): Promise<boolean> => {
      if (!home) return false
      try {
        const entries = await $.fs.list(`${home.replace(/\\/g, '/')}/.vscode/extensions`)

        return entries.some(entry => EDITOR_EXTENSION.test(entry.name))
      } catch {
        return false
      }
    }

    const openInlineDiff = async (p: string, line: number): Promise<boolean> => {
      if (!(await hasEditorExtension())) return false
      const url = `vscode://local.files-changed-editor/open?d=${toBase64Url(JSON.stringify({ path: p, line }))}`
      // Handed to the OS, as a click on a vscode:// link would be.
      const onMac = !onWindows && (home ?? '').startsWith('/Users/')
      await $.process.run(
        onWindows ? ['cmd.exe', '/d', '/c', 'start', url] : onMac ? ['open', url] : ['xdg-open', url],
      )

      return true
    }

    const openDiff = async (p: string, c: FileChange) => {
      try {
        if (c.baseline !== null && (await openInlineDiff(p, 1))) return
        const data = c.baseline === null ? undefined : (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
        if (c.baseline === null || !data) {
          await $.process.run(codeArgv(['-r', '-g', p], onWindows))

          return
        }
        const { name } = splitPath(p, cwd)
        const original = `${data.replace(/\\/g, '/')}/baselines/${hashPath(p)}/${name}`
        await $.fs.write(original, { base64: c.baseline })
        await $.process.run(codeArgv(['-r', '--diff', original, p], onWindows))
      } catch {
        $.ui.toast(`Não consegui abrir ${p} no VS Code`)
      }
    }

    const goToChange = async (p: string, c: FileChange) => {
      try {
        let line = 1
        if (c.baseline !== null) {
          const starts = changedBlockStarts(decodeBase64(c.baseline), await $.fs.read(p))
          if (starts.length > 0) {
            const idx = ((cursor.get(p) ?? -1) + 1) % starts.length
            cursor.set(p, idx)
            line = starts[idx] ?? 1
          }
          if (await openInlineDiff(p, line)) return
        }
        await $.process.run(codeArgv(['-r', '-g', `${p}:${line}`], onWindows))
      } catch {
        $.ui.toast(`Não consegui abrir ${p} no VS Code`)
      }
    }

    const paths = entries.map(([p]) => p)

    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1} alignItems="center">
          <Button
            key="toggle"
            plain
            dimColor
            hotkey="f"
            label={open ? '⌄' : '›'}
            onPress={() => $.state.set(isOpen, !open)}
          />
          <Text>
            {entries.length} {entries.length === 1 ? 'file' : 'files'} changed
          </Text>
          <Text color="success">+{added}</Text>
          <Text color="error">-{removed}</Text>
          <Box flexGrow={1} />
          <Button key="keep-all" variant="primary" hotkey="k" label="Keep" onPress={() => keep(paths)} />
          {byClaude.length > 0 ? (
            <Button
              key="undo-all"
              variant="secondary"
              dimColor
              hotkey="u"
              label="Undo"
              onPress={() => undo(byClaude, true)}
            />
          ) : null}
          <Button
            key="diff-all"
            plain
            dimColor
            label="⧉"
            onPress={async () => {
              for (const [p, c] of entries) await openDiff(p, c)
            }}
          />
        </Box>
        {open
          ? entries.map(([p, c]) => {
              const { name, dir } = splitPath(p, cwd, home)

              return (
                <Box
                  key={`row:${p}`}
                  flexDirection="row"
                  flexWrap="nowrap"
                  gap={1}
                  alignItems="center"
                  hover={{ backgroundColor: ROW_HOVER }}
                >
                  {Svg ? (
                    <Box flexShrink={0}>
                      <Svg source={fileIcon(name)} alt="" width={16} height={16} />
                    </Box>
                  ) : null}
                  {/* Markdown draws as a block; a shrink-to-fit Box keeps it on the row. */}
                  <Box flexShrink={0}>
                    <Markdown
                      key={`open:${p}`}
                      text={`[${escapeMarkdown(name)}](${fileUrl(p)})`}
                      pressableLinks={[fileUrl(p)]}
                      onLinkPress={() => goToChange(p, c)}
                    />
                  </Box>
                  {dir ? (
                    <Box flexShrink={1} minWidth={0}>
                      <Text dimColor wrap="truncate-end">
                        {dir}
                      </Text>
                    </Box>
                  ) : null}
                  <Box flexGrow={1} />
                  <Box flexDirection="row" gap={1} flexShrink={0}>
                    <Text color="success">+{c.added}</Text>
                    <Text color="error">-{c.removed}</Text>
                  </Box>
                  <Box
                    flexDirection="row"
                    gap={1}
                    display={revealOnHover ? 'none' : 'flex'}
                    hover={revealOnHover ? { display: 'flex' } : undefined}
                  >
                    <Button key={`keep:${p}`} plain dimColor label="✓" onPress={() => keep([p])} />
                    {c.baseline !== null || c.gitRoot ? (
                      <Button key={`undo:${p}`} plain dimColor label="↺" onPress={() => undo([p], false)} />
                    ) : null}
                    <Button key={`diff:${p}`} plain dimColor label="⧉" onPress={() => openDiff(p, c)} />
                  </Box>
                </Box>
              )
            })
          : null}
      </Box>
    )
  })
}
