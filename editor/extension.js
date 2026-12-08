// Editor half of the files-changed Claude Code plugin.
//
// The plugin keeps, per Claude Code session, a manifest and one `.orig` file per
// tracked file under ~/.claude/files-changed/sessions/<session>/. This extension
// diffs each open tracked file against its `.orig`, paints the changed lines and
// puts Keep / Undo above every hunk:
//   - Keep rewrites the `.orig` so that hunk counts as original;
//   - Undo rewrites the hunk in the file back to the original lines.
// The plugin notices either change and updates the band above the prompt.

const vscode = require('vscode')
const fs = require('fs')
const os = require('os')
const path = require('path')

const ROOT = path.join(os.homedir(), '.claude', 'files-changed', 'sessions')
const STALE_MS = 3 * 24 * 60 * 60 * 1000
const MAX_LCS_CELLS = 4_000_000

/** @type {Map<string, { path: string, orig: string, isNew: boolean, updatedAt: number }>} */
let tracked = new Map()

const keyOf = p => path.resolve(p).replace(/\\/g, '/').toLowerCase()

function loadManifests() {
  const next = new Map()
  let sessions = []
  try {
    sessions = fs.readdirSync(ROOT)
  } catch {
    sessions = []
  }
  for (const session of sessions) {
    let manifest
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(ROOT, session, 'manifest.json'), 'utf8'))
    } catch {
      continue
    }
    if (!manifest || typeof manifest.files !== 'object') continue
    const updatedAt = Number(manifest.updatedAt) || 0
    if (Date.now() - updatedAt > STALE_MS) continue
    for (const [file, entry] of Object.entries(manifest.files)) {
      if (!entry || !entry.orig) continue
      const key = keyOf(file)
      const prev = next.get(key)
      if (prev && prev.updatedAt >= updatedAt) continue
      next.set(key, {
        path: file,
        orig: path.join(ROOT, session, entry.orig),
        isNew: Boolean(entry.isNew),
        updatedAt,
      })
    }
  }
  tracked = next
}

function splitLines(text) {
  const lines = text.split(/\r?\n/)
  const trailing = lines.length > 0 && lines[lines.length - 1] === ''
  if (trailing) lines.pop()

  return { lines, trailing, eol: text.includes('\r\n') ? '\r\n' : '\n' }
}

/**
 * Changed blocks between `a` (original) and `b` (current), 0-based and
 * end-exclusive on both sides: { aStart, aEnd, bStart, bEnd }.
 */
function diffHunks(a, b) {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  if (start === endA && start === endB) return []

  const x = a.slice(start, endA)
  const y = b.slice(start, endB)
  const n = x.length
  const m = y.length
  if ((n + 1) * (m + 1) > MAX_LCS_CELLS) {
    return [{ aStart: start, aEnd: endA, bStart: start, bEnd: endB }]
  }

  const w = m + 1
  const lcs = new Uint32Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] =
        x[i] === y[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1])
    }
  }

  const hunks = []
  let i = 0
  let j = 0
  let open = null
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) {
      if (open) {
        hunks.push({ ...open, aEnd: start + i, bEnd: start + j })
        open = null
      }
      i++
      j++
      continue
    }
    if (!open) open = { aStart: start + i, bStart: start + j }
    if (j < m && (i >= n || lcs[i * w + j + 1] >= lcs[(i + 1) * w + j])) j++
    else i++
  }
  if (open) hunks.push({ ...open, aEnd: start + i, bEnd: start + j })

  return mergeBlankGaps(hunks, b)
}

// Blank lines common to both sides can pair up inside a block that was written
// as one, splitting it; hunks apart by blank lines alone are one change.
const MAX_BLANK_GAP = 2

function mergeBlankGaps(hunks, b) {
  const merged = []
  for (const h of hunks) {
    const prev = merged[merged.length - 1]
    const gap = prev ? b.slice(prev.bEnd, h.bStart) : null
    if (prev && gap.length <= MAX_BLANK_GAP && gap.every(line => line.trim() === '')) {
      merged[merged.length - 1] = { aStart: prev.aStart, aEnd: h.aEnd, bStart: prev.bStart, bEnd: h.bEnd }
    } else {
      merged.push(h)
    }
  }

  return merged
}

function entryFor(doc) {
  if (doc.uri.scheme !== 'file') return undefined

  return tracked.get(keyOf(doc.uri.fsPath))
}

/** The original and current text of a tracked document, and their hunks. */
function stateOf(doc) {
  const entry = entryFor(doc)
  if (!entry) return undefined
  let origText
  try {
    origText = fs.readFileSync(entry.orig, 'utf8')
  } catch {
    return undefined
  }
  const base = splitLines(origText)
  const cur = splitLines(doc.getText())

  return { entry, origText, base, cur, hunks: diffHunks(base.lines, cur.lines) }
}

// --- painting ---------------------------------------------------------------

const addedType = vscode.window.createTextEditorDecorationType({
  isWholeLine: true,
  backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
  borderWidth: '0 0 0 3px',
  borderStyle: 'solid',
  borderColor: new vscode.ThemeColor('editorGutter.addedBackground'),
  overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
  overviewRulerLane: vscode.OverviewRulerLane.Left,
})

const removedType = vscode.window.createTextEditorDecorationType({
  isWholeLine: true,
  borderWidth: '1px 0 0 0',
  borderStyle: 'dashed',
  borderColor: new vscode.ThemeColor('editorGutter.deletedBackground'),
  overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
  overviewRulerLane: vscode.OverviewRulerLane.Left,
})

function removedNote(lines, eol) {
  const md = new vscode.MarkdownString()
  md.appendMarkdown(`**${lines.length} ${lines.length === 1 ? 'line' : 'lines'} removed**\n\n`)
  md.appendCodeblock(lines.join(eol))

  return md
}

// True when the editor is the changed side of a diff tab: the diff editor paints
// its own red and green there.
function isInDiff(editor) {
  const key = keyOf(editor.document.uri.fsPath)
  const shownIn = kind =>
    vscode.window.tabGroups.all.filter(group => {
      const input = group.activeTab && group.activeTab.input
      if (kind === 'diff') return input instanceof vscode.TabInputTextDiff && keyOf(input.modified.fsPath) === key
      return input instanceof vscode.TabInputText && keyOf(input.uri.fsPath) === key
    })
  const inDiff = shownIn('diff')
  if (inDiff.length === 0) return false
  const plain = shownIn('plain')
  // Shown only as a diff: whatever column the editor reports, it is the diff's.
  if (plain.length === 0) return true

  return inDiff.some(group => group.viewColumn === editor.viewColumn)
}

function paint(editor) {
  const state = editor.document.uri.scheme === 'file' && !isInDiff(editor) ? stateOf(editor.document) : undefined
  if (!state) {
    editor.setDecorations(addedType, [])
    editor.setDecorations(removedType, [])

    return
  }
  const { base, hunks } = state
  const last = Math.max(editor.document.lineCount - 1, 0)
  const added = []
  const removed = []
  for (const h of hunks) {
    const gone = base.lines.slice(h.aStart, h.aEnd)
    if (h.bEnd > h.bStart) {
      added.push({
        range: new vscode.Range(h.bStart, 0, h.bEnd - 1, 0),
        hoverMessage: gone.length > 0 ? removedNote(gone, base.eol) : undefined,
      })
    }
    if (gone.length > 0) {
      const line = Math.min(h.bStart, last)
      removed.push({
        range: new vscode.Range(line, 0, line, 0),
        hoverMessage: removedNote(gone, base.eol),
      })
    }
  }
  editor.setDecorations(addedType, added)
  editor.setDecorations(removedType, removed)
}

function paintAll() {
  for (const editor of vscode.window.visibleTextEditors) paint(editor)
  lensesChanged.fire()
}

// --- Keep / Undo above each hunk -------------------------------------------

const lensesChanged = new vscode.EventEmitter()

const lensProvider = {
  onDidChangeCodeLenses: lensesChanged.event,
  provideCodeLenses(doc) {
    const state = stateOf(doc)
    if (!state) return []
    const last = Math.max(doc.lineCount - 1, 0)

    return state.hunks.flatMap((h, index) => {
      const range = new vscode.Range(Math.min(h.bStart, last), 0, Math.min(h.bStart, last), 0)
      const args = [doc.uri, index, h.aStart, h.bStart]
      const lenses = [
        new vscode.CodeLens(range, { title: '✓ Keep', command: 'filesChanged.keepHunk', arguments: args }),
        new vscode.CodeLens(range, { title: '↺ Undo', command: 'filesChanged.undoHunk', arguments: args }),
      ]
      if (state.hunks.length > 1) {
        lenses.push(
          new vscode.CodeLens(range, {
            title: `${index + 1} of ${state.hunks.length}`,
            command: 'filesChanged.nextHunk',
            arguments: [doc.uri, index],
          }),
        )
      }

      return lenses
    })
  },
}

async function hunkAt(uri, index, aStart, bStart) {
  const doc = await vscode.workspace.openTextDocument(uri)
  const state = stateOf(doc)
  const h = state && state.hunks[index]
  if (!h || h.aStart !== aStart || h.bStart !== bStart) {
    vscode.window.showWarningMessage('This change moved; try again.')
    paintAll()

    return undefined
  }

  return { doc, state, h }
}

async function keepHunk(uri, index, aStart, bStart) {
  const found = await hunkAt(uri, index, aStart, bStart)
  if (!found) return
  const { doc, state, h } = found
  const { base, cur } = state
  let text
  if (state.hunks.length === 1) {
    // The last hunk: the original becomes exactly what is in the editor.
    text = doc.getText()
  } else {
    const lines = [...base.lines.slice(0, h.aStart), ...cur.lines.slice(h.bStart, h.bEnd), ...base.lines.slice(h.aEnd)]
    const eol = state.origText === '' ? cur.eol : base.eol
    text = lines.join(eol) + (base.trailing || state.origText === '' ? eol : '')
  }
  fs.writeFileSync(state.entry.orig, text, 'utf8')
  paintAll()
  refreshOpenOriginals()
}

async function undoHunk(uri, index, aStart, bStart) {
  const found = await hunkAt(uri, index, aStart, bStart)
  if (!found) return
  const { doc, state, h } = found
  const { base, cur } = state
  const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'
  const edit = new vscode.WorkspaceEdit()

  if (state.hunks.length === 1) {
    if (state.entry.isNew && state.origText === '') {
      // Claude created this file: undoing all of it removes the file.
      await vscode.workspace.fs.delete(doc.uri)
      for (const tab of vscode.window.tabGroups.all.flatMap(g => g.tabs)) {
        if (tab.input instanceof vscode.TabInputText && keyOf(tab.input.uri.fsPath) === keyOf(doc.uri.fsPath)) {
          await vscode.window.tabGroups.close(tab)
        }
      }
      paintAll()

      return
    }
    const whole = new vscode.Range(0, 0, doc.lineCount, 0)
    edit.replace(doc.uri, doc.validateRange(whole), state.origText)
  } else if (h.bEnd < cur.lines.length) {
    // A hunk with lines after it: swap its lines in place.
    const text = base.lines.slice(h.aStart, h.aEnd).map(l => l + eol).join('')
    edit.replace(doc.uri, new vscode.Range(h.bStart, 0, h.bEnd, 0), text)
  } else {
    // A hunk that runs to the end of the file: rebuild the tail.
    const lines = [...cur.lines.slice(0, h.bStart), ...base.lines.slice(h.aStart, h.aEnd)]
    const text = lines.join(eol) + (cur.trailing ? eol : '')
    edit.replace(doc.uri, doc.validateRange(new vscode.Range(0, 0, doc.lineCount, 0)), text)
  }

  await vscode.workspace.applyEdit(edit)
  await doc.save()
  paintAll()
}

async function goToHunk(step, uri, fromIndex) {
  const active = vscode.window.activeTextEditor
  const editor =
    uri === undefined || (active && keyOf(active.document.uri.fsPath) === keyOf(uri.fsPath))
      ? active
      : await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri))
  if (!editor) return
  const state = stateOf(editor.document)
  if (!state || state.hunks.length === 0) return
  const starts = state.hunks.map(h => Math.min(h.bStart, Math.max(editor.document.lineCount - 1, 0)))
  let target
  if (fromIndex !== undefined) {
    target = (fromIndex + step + starts.length) % starts.length
  } else {
    const line = editor.selection.active.line
    target =
      step > 0
        ? starts.findIndex(s => s > line)
        : starts.map((s, k) => [s, k]).filter(([s]) => s < line).map(([, k]) => k).pop() ?? -1
    if (target < 0) target = step > 0 ? 0 : starts.length - 1
  }
  const pos = new vscode.Position(starts[target], 0)
  editor.selection = new vscode.Selection(pos, pos)
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport)
}

// --- inline diff: original ↔ current ---------------------------------------

const ORIG_SCHEME = 'files-changed-orig'
const origChanged = new vscode.EventEmitter()
/** Last original served per file, kept so an open diff still shows once the file leaves the list. */
const servedOrig = new Map()

const origProvider = {
  onDidChange: origChanged.event,
  provideTextDocumentContent(uri) {
    const key = keyOf(vscode.Uri.file(uri.path).fsPath)
    const entry = tracked.get(key)
    if (entry) {
      try {
        const text = fs.readFileSync(entry.orig, 'utf8')
        servedOrig.set(key, text)

        return text
      } catch {
        // Fall through to the last text served.
      }
    }

    return servedOrig.get(key) ?? ''
  },
}

function origUriFor(fileUri) {
  // The path keeps the file's own name, so the original side gets its language.
  return vscode.Uri.from({ scheme: ORIG_SCHEME, path: fileUri.path })
}

function refreshOpenOriginals() {
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.uri.scheme === ORIG_SCHEME) origChanged.fire(doc.uri)
  }
}

async function openDiff(filePath, line) {
  const fileUri = vscode.Uri.file(filePath)
  if (!tracked.has(keyOf(fileUri.fsPath))) loadManifests()
  if (!tracked.has(keyOf(fileUri.fsPath))) {
    await vscode.window.showTextDocument(fileUri)

    return
  }
  const target = Math.max((Number(line) || 1) - 1, 0)
  const pos = new vscode.Position(target, 0)
  await vscode.commands.executeCommand(
    'vscode.diff',
    origUriFor(fileUri),
    fileUri,
    `${path.basename(fileUri.fsPath)} (Claude Code changes)`,
    { preview: false, selection: new vscode.Range(pos, pos) },
  )
  const editor = vscode.window.activeTextEditor
  if (editor && keyOf(editor.document.uri.fsPath) === keyOf(fileUri.fsPath)) {
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport)
  }
}

// The plugin opens diffs through vscode://local.files-changed-editor/open?d=<base64url JSON>.
const uriHandler = {
  handleUri(uri) {
    if (uri.path !== '/open') return
    const d = new URLSearchParams(uri.query).get('d')
    if (!d) return
    let request
    try {
      request = JSON.parse(Buffer.from(d, 'base64url').toString('utf8'))
    } catch {
      return
    }
    if (request && typeof request.path === 'string') void openDiff(request.path, request.line)
  },
}

// The diff opens inline and shows Keep / Undo only with these two settings on.
// Applied once; a later change by the person is left alone.
async function applyDiffSettings(context) {
  if (context.globalState.get('diffSettingsApplied')) return
  const diffEditor = vscode.workspace.getConfiguration('diffEditor')
  await diffEditor.update('renderSideBySide', false, vscode.ConfigurationTarget.Global)
  await diffEditor.update('codeLens', true, vscode.ConfigurationTarget.Global)
  await context.globalState.update('diffSettingsApplied', true)
}

// --- wiring -----------------------------------------------------------------

function activate(context) {
  void applyDiffSettings(context)

  try {
    fs.mkdirSync(ROOT, { recursive: true })
  } catch {
    // The plugin creates it on its first tracked edit.
  }

  let timer
  const refresh = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      loadManifests()
      paintAll()
      refreshOpenOriginals()
    }, 150)
  }

  let watcher
  try {
    watcher = fs.watch(ROOT, { recursive: true }, refresh)
  } catch {
    watcher = undefined
  }
  const poll = setInterval(refresh, 3000)

  context.subscriptions.push(
    addedType,
    removedType,
    lensesChanged,
    origChanged,
    vscode.workspace.registerTextDocumentContentProvider(ORIG_SCHEME, origProvider),
    vscode.window.registerUriHandler(uriHandler),
    vscode.commands.registerCommand('filesChanged.openDiff', openDiff),
    vscode.window.tabGroups.onDidChangeTabs(paintAll),
    { dispose: () => watcher && watcher.close() },
    { dispose: () => clearInterval(poll) },
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, lensProvider),
    vscode.commands.registerCommand('filesChanged.keepHunk', keepHunk),
    vscode.commands.registerCommand('filesChanged.undoHunk', undoHunk),
    vscode.commands.registerCommand('filesChanged.nextHunk', (uri, index) => goToHunk(1, uri, index)),
    vscode.commands.registerCommand('filesChanged.previousHunk', (uri, index) => goToHunk(-1, uri, index)),
    vscode.window.onDidChangeVisibleTextEditors(paintAll),
    vscode.workspace.onDidChangeTextDocument(e => {
      for (const editor of vscode.window.visibleTextEditors) {
        if (editor.document === e.document) paint(editor)
      }
      lensesChanged.fire()
    }),
  )

  loadManifests()
  paintAll()
}

function deactivate() {}

module.exports = { activate, deactivate, diffHunks, splitLines }
