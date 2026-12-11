import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

const BAND = {
  plugin: 'files-changed',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 20,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const BEFORE = 'a\r\nb\r\nc\r\nd\r\n'
const AFTER_FIRST = 'a\r\nB\r\nc\r\nd\r\n'
const AFTER_SECOND = 'a\r\nB\r\nc\r\nd\r\ne\r\n'
const FILE = 'D:/work/repo/x.py'
const NEW_FILE = 'D:/work/repo/novo.py'

const b64 = (text: string) => btoa(text)

type Disk = Map<string, string>

// The engine hands fs hooks the path resolved, so the fake disk keys on one spelling.
const norm = (p: string) => p.replace(/\\/g, '/')

// Modification times of the fake disk: every write moves a file's on.
const mtime = new Map<string, number>()
let tick = 0
let currentDisk: Disk | undefined
function touch(path: string, text: string) {
  currentDisk?.set(path, text)
  mtime.set(path, ++tick)
}

// Answers a `git` command line with its output, or null for a failing command.
type GitAnswer = (argv: readonly string[]) => string | null

function fakeEngine(on: Parameters<TestBody>[1], disk: Disk, gitAnswer?: GitAnswer) {
  currentDisk = disk
  const writes: { path: string; text: string }[] = []
  const removed: string[] = []
  const ran: (readonly string[])[] = []
  on('process.run', (_, e) => {
    ran.push(e.argv)
    const out = e.argv[0] === 'git' && gitAnswer ? gitAnswer(e.argv) : ''

    return {
      value: {
        exitCode: out === null ? 1 : 0,
        stdout: out ?? '',
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
  on('session.cwd', () => ({ value: 'D:/work' }))
  on('env.get', (_, e) => ({ value: e.name === 'USERPROFILE' ? 'C:/Users/u' : undefined }))
  const isDir = (p: string) => [...disk.keys()].some(k => k.startsWith(`${p}/`))
  on('session.id', () => ({ value: 's1' }))
  on('fs.exists', (_, e) => ({ value: disk.has(norm(e.path)) || isDir(norm(e.path)) }))
  on('fs.stat', (_, e) => {
    const p = norm(e.path)
    if (!disk.has(p)) throw new Error('ENOENT')

    return {
      value: { kind: 'file', size: disk.get(p)?.length ?? 0, mtimeMs: mtime.get(p) ?? 0, isLink: false, version: 1 },
    }
  })
  on('fs.list', (_, e) => {
    const dir = norm(e.path ?? '.')

    const names = new Set(
      [...disk.keys()].filter(k => k.startsWith(`${dir}/`)).map(k => k.slice(dir.length + 1).split('/')[0] ?? ''),
    )

    return {
      value: [...names].map(name => ({
        name,
        kind: disk.has(`${dir}/${name}`) ? ('file' as const) : ('dir' as const),
        size: 0,
        mtimeMs: 0,
        isLink: false,
      })),
    }
  })
  on('fs.read', (_, e) => {
    const text = disk.get(norm(e.path))
    if (text === undefined) throw new Error('ENOENT')

    return { value: e.as === 'bytes' ? { base64: b64(text) } : text }
  })
  on('fs.write', (_, e) => {
    const text = e.base64 !== undefined ? atob(e.base64) : e.text
    writes.push({ path: norm(e.path), text })
    touch(norm(e.path), text)

    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    removed.push(norm(e.path))
    disk.delete(norm(e.path))

    return { value: undefined }
  })

  return { writes, removed, ran }
}

test('two edits count net lines against the original, and Undo restores its bytes', async ($, on) => {
  const disk: Disk = new Map([[FILE, BEFORE]])
  const { writes, ran } = fakeEngine(on, disk)

  // The engine's own Edit: applies the change on the fake disk.
  on('tool.call', (_, e) => {
    if (e.tool !== 'Edit') return { result: {} }
    const before = disk.get(e.file_path) ?? ''
    disk.set(e.file_path, before.replace(e.old_string, e.new_string))

    return {
      result: {
        filePath: e.file_path,
        oldString: e.old_string,
        newString: e.new_string,
        originalFile: before,
        structuredPatch: [],
        userModified: false,
        replaceAll: false,
      },
    }
  })

  await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'b', new_string: 'B' })
  expect(disk.get(FILE)).toBe(AFTER_FIRST)
  await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'd\r\n', new_string: 'd\r\ne\r\n' })
  expect(disk.get(FILE)).toBe(AFTER_SECOND)

  for (const surface of ['terminal', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Button', key: 'toggle' }))?.props.label).toBe('⌄')
    expect((await ui.find({ type: 'Text', text: /changed/ }))?.text).toBe('1 file changed')
    expect((await ui.find({ type: 'Text', text: /^\+/ }))?.text).toBe('+2')
    expect((await ui.find({ type: 'Text', text: /^-/ }))?.text).toBe('-1')
    expect(await ui.find({ type: 'Markdown', key: `open:${FILE}` })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: `diff:${FILE}` })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: 'repo' }))?.text).toBe('repo')
    expect(await ui.find({ type: 'Button', key: `keep:${FILE}` })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: `undo:${FILE}` })).toBeDefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  const link = { href: 'file:///D:/work/repo/x.py' }
  await ui.press({ key: `open:${FILE}`, link })
  await ui.press({ key: `open:${FILE}`, link })
  await ui.press({ key: `open:${FILE}`, link })
  expect(ran.map(argv => argv[argv.length - 1])).toEqual([`${FILE}:2`, `${FILE}:5`, `${FILE}:2`])
  expect(ran[0]?.slice(0, 6)).toEqual(['cmd.exe', '/d', '/c', 'code', '-r', '-g'])

  await ui.press({ key: 'undo-all' })
  expect(writes).toEqual([{ path: FILE, text: BEFORE }])
  expect(disk.get(FILE)).toBe(BEFORE)
  expect(await ui.find({ type: 'Button', key: 'toggle' })).toBeUndefined()
  await ui.unmount()
})

test('Undo of a file Claude created deletes it; Keep leaves the disk alone', async ($, on) => {
  const disk: Disk = new Map([[FILE, BEFORE]])
  const { writes, removed } = fakeEngine(on, disk)
  on('tool.call', (_, e) => {
    if (e.tool !== 'Write') return { result: {} }
    const existed = disk.has(e.file_path)
    const before = disk.get(e.file_path) ?? null
    disk.set(e.file_path, e.content)

    return {
      result: {
        type: existed ? 'update' : 'create',
        filePath: e.file_path,
        content: e.content,
        originalFile: before,
        structuredPatch: [],
      },
    }
  })

  await $.tool.call({ tool: 'Write', file_path: NEW_FILE, content: 'x\ny\n' })
  await $.tool.call({ tool: 'Write', file_path: FILE, content: AFTER_FIRST })

  const ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /changed/ }))?.text).toBe('2 files changed')
  expect(await ui.find({ type: 'Svg' })).toBeDefined()

  await ui.press({ key: `undo:${NEW_FILE}` })
  expect(removed).toEqual([NEW_FILE])
  expect(disk.has(NEW_FILE)).toBe(false)
  expect((await ui.find({ type: 'Text', text: /changed/ }))?.text).toBe('1 file changed')

  await ui.press({ key: 'keep-all' })
  expect(writes).toEqual([])
  expect(disk.get(FILE)).toBe(AFTER_FIRST)
  expect(await ui.find({ type: 'Button', key: 'toggle' })).toBeUndefined()
  await ui.unmount()
})

test('an edit reverted by Claude itself drops the file from the list', async ($, on) => {
  const disk: Disk = new Map([[FILE, BEFORE]])
  fakeEngine(on, disk)
  on('tool.call', (_, e) => {
    if (e.tool !== 'Write') return { result: {} }
    const before = disk.get(e.file_path) ?? null
    disk.set(e.file_path, e.content)

    return {
      result: {
        type: 'update',
        filePath: e.file_path,
        content: e.content,
        originalFile: before,
        structuredPatch: [],
      },
    }
  })

  await $.tool.call({ tool: 'Write', file_path: FILE, content: AFTER_FIRST })
  await $.tool.call({ tool: 'Write', file_path: FILE, content: BEFORE })

  const ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  expect(await ui.find({ type: 'Button', key: 'toggle' })).toBeUndefined()
  await ui.unmount()
})

test('the editor extension sees the original, and a kept hunk flows back into the band', async ($, on) => {
  const clock = mock.clock(on)
  const disk: Disk = new Map()
  fakeEngine(on, disk)
  touch(FILE, BEFORE)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', (_, e) => {
    if (e.tool !== 'Edit') return { result: {} }
    const before = disk.get(e.file_path) ?? ''
    touch(e.file_path, before.replace(e.old_string, e.new_string))

    return {
      result: {
        filePath: e.file_path,
        oldString: e.old_string,
        newString: e.new_string,
        originalFile: before,
        structuredPatch: [],
        userModified: false,
        replaceAll: false,
      },
    }
  })

  await $.session.start({ cwd: 'D:/work', surface: 'vscode', isInteractive: true })
  await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'b', new_string: 'B' })
  await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'd\r\n', new_string: 'd\r\ne\r\n' })
  await clock.advance(1000)

  const dir = 'C:/Users/u/.claude/files-changed/sessions/s1'
  const manifest = JSON.parse(disk.get(`${dir}/manifest.json`) ?? '{}') as {
    files: Record<string, { orig: string; isNew: boolean }>
  }
  const orig = manifest.files[FILE]?.orig
  expect(orig).toBeDefined()
  expect(disk.get(`${dir}/${orig}`)).toBe(BEFORE)

  // The extension keeps the first hunk: the original now holds `B`.
  touch(`${dir}/${orig}`, AFTER_FIRST)
  await clock.advance(1000)
  let ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /^\+/ }))?.text).toBe('+1')
  expect((await ui.find({ type: 'Text', text: /^-/ }))?.text).toBe('-0')
  await ui.unmount()

  // And then the rest: nothing is left to review, so the file leaves the band.
  touch(`${dir}/${orig}`, AFTER_SECOND)
  await clock.advance(1000)
  ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  expect(await ui.find({ type: 'Button', key: 'toggle' })).toBeUndefined()
  await ui.unmount()
  await clock.advance(1000)
  expect(disk.has(`${dir}/manifest.json`)).toBe(false)
  expect(disk.has(`${dir}/${orig}`)).toBe(false)
})

test('a resumed conversation gets its band back from the folder it used', async ($, on) => {
  const clock = mock.clock(on)
  const disk: Disk = new Map()
  const { writes } = fakeEngine(on, disk)
  const old = 'C:/Users/u/.claude/files-changed/sessions/old'
  touch(FILE, AFTER_SECOND)
  touch(`${old}/a1.orig`, BEFORE)
  touch(
    `${old}/band.json`,
    JSON.stringify({ version: 1, files: { [FILE]: { orig: 'a1.orig', isNew: false, added: 2, removed: 1 } } }),
  )
  // What the transcript kept: the folder of the session being resumed.
  on('state.get', (_, e, next) =>
    e.key === 'saved' ? { value: { value: { dir: old }, version: 1 } } : next(e),
  )
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: 'D:/work', surface: 'vscode', isInteractive: true })
  let ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /changed/ }))?.text).toBe('1 file changed')
  expect((await ui.find({ type: 'Text', text: /^\+/ }))?.text).toBe('+2')
  expect((await ui.find({ type: 'Text', text: /^-/ }))?.text).toBe('-1')
  await ui.unmount()

  // The new session's folder takes over: manifest for the editor, band.json and the original.
  await clock.advance(1000)
  const dir = 'C:/Users/u/.claude/files-changed/sessions/s1'
  const band = JSON.parse(disk.get(`${dir}/band.json`) ?? '{}') as BandShape
  const orig = band.files?.[FILE]?.orig ?? ''
  expect(disk.get(`${dir}/${orig}`)).toBe(BEFORE)
  expect(disk.has(`${dir}/manifest.json`)).toBe(true)

  // Deleted outside the band, the file counts as all lines removed, and Undo brings it back.
  disk.delete(FILE)
  await clock.advance(1000)
  ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /^\+/ }))?.text).toBe('+0')
  expect((await ui.find({ type: 'Text', text: /^-/ }))?.text).toBe('-4')
  await ui.press({ key: 'undo-all' })
  expect(disk.get(FILE)).toBe(BEFORE)
  expect(writes.some(w => w.path === FILE)).toBe(true)
  await ui.unmount()
})

type BandShape = { files?: Record<string, { orig: string | null }> }

test('inside a repository the band lists git status, not files elsewhere', async ($, on) => {
  const clock = mock.clock(on)
  const disk: Disk = new Map()
  const ROOT = 'D:/work/repo'
  const ROW = 'D:\\work\\repo\\x.py'
  const MEMORY = 'C:/Users/u/.claude/memory/note.md'
  const IGNORED = 'D:/work/repo/out/report.md'
  const { ran } = fakeEngine(on, disk, argv => {
    const [cmd, arg] = argv.slice(3)
    if (cmd === 'rev-parse') return arg === '--show-toplevel' ? `${ROOT}\n` : 'c0ffee\n'
    if (cmd === 'diff') return disk.get(FILE) === BEFORE ? '' : 'x.py\0'
    if (cmd === 'ls-files') return 'novo.py\0'
    if (cmd === 'show') return arg === 'HEAD:x.py' ? BEFORE : null
    if (cmd === 'restore') touch(FILE, BEFORE)

    return ''
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', (_, e) => {
    if (e.tool === 'Write') {
      const before = disk.get(norm(e.file_path)) ?? null
      touch(norm(e.file_path), e.content)

      return {
        result: {
          type: before === null ? 'create' : 'update',
          filePath: e.file_path,
          content: e.content,
          originalFile: before,
          structuredPatch: [],
        },
      }
    }
    if (e.tool !== 'Edit') return { result: {} }
    const before = disk.get(norm(e.file_path)) ?? ''
    touch(norm(e.file_path), before.replace(e.old_string, e.new_string))

    return {
      result: {
        filePath: e.file_path,
        oldString: e.old_string,
        newString: e.new_string,
        originalFile: before,
        structuredPatch: [],
        userModified: false,
        replaceAll: false,
      },
    }
  })

  // The person's own change, made before the conversation.
  touch(FILE, AFTER_FIRST)
  await $.session.start({ cwd: 'D:/work', surface: 'vscode', isInteractive: true })
  await $.tool.call({ tool: 'Write', file_path: MEMORY, content: 'nota\n' })
  await $.tool.call({ tool: 'Write', file_path: NEW_FILE, content: 'x\ny\n' })
  await $.tool.call({ tool: 'Write', file_path: IGNORED, content: 'r\n' })
  await clock.advance(1000)

  let ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /changed/ }))?.text).toBe('2 files changed')
  expect(await ui.find({ type: 'Markdown', key: `open:${ROW}` })).toBeDefined()
  expect(await ui.find({ type: 'Markdown', key: `open:${NEW_FILE}` })).toBeDefined()
  expect(await ui.find({ type: 'Markdown', key: `open:${MEMORY}` })).toBeUndefined()
  expect(await ui.find({ type: 'Markdown', key: `open:${IGNORED}` })).toBeUndefined()
  await ui.unmount()

  // Claude edits the row from git: the count stays against the commit
  // (+2 -1 for x.py, beside +2 for the new file).
  await $.tool.call({ tool: 'Edit', file_path: ROW, old_string: 'd\r\n', new_string: 'd\r\ne\r\n' })
  ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /^\+/ }))?.text).toBe('+4')
  expect((await ui.find({ type: 'Text', text: /^-/ }))?.text).toBe('-1')

  // The header's Undo takes back Claude's changes alone: the person's own `B` stays.
  await ui.press({ key: 'undo-all' })
  expect(disk.get(FILE)).toBe(AFTER_FIRST)
  expect(disk.has(NEW_FILE)).toBe(false)
  expect(disk.has(MEMORY)).toBe(true)
  await ui.unmount()
  await clock.advance(1000)
  await clock.advance(1000)
  ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /changed/ }))?.text).toBe('1 file changed')
  expect(await ui.find({ type: 'Button', key: 'undo-all' })).toBeUndefined()

  // A kept row stays off until the file changes again.
  await ui.press({ key: `keep:${ROW}` })
  await ui.unmount()
  await clock.advance(1000)
  await clock.advance(1000)
  ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  expect(await ui.find({ type: 'Button', key: 'toggle' })).toBeUndefined()
  await ui.unmount()
  touch(FILE, AFTER_SECOND)
  await clock.advance(1000)
  await clock.advance(1000)
  ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  expect(await ui.find({ type: 'Markdown', key: `open:${ROW}` })).toBeDefined()

  // The row's own Undo puts the file back to the last commit.
  await ui.press({ key: `undo:${ROW}` })
  expect(ran.some(argv => argv.includes('restore') && argv[argv.length - 1] === 'x.py')).toBe(true)
  expect(disk.get(FILE)).toBe(BEFORE)
  expect(await ui.find({ type: 'Button', key: 'toggle' })).toBeUndefined()
  await ui.unmount()
})

test('with the editor extension installed, a click opens the inline diff at the change', async ($, on) => {
  const disk: Disk = new Map()
  const { ran } = fakeEngine(on, disk)
  touch(FILE, BEFORE)
  touch('C:/Users/u/.vscode/extensions/local.files-changed-editor-0.2.0/package.json', '{}')
  on('tool.call', (_, e) => {
    if (e.tool !== 'Edit') return { result: {} }
    const before = disk.get(e.file_path) ?? ''
    touch(e.file_path, before.replace(e.old_string, e.new_string))

    return {
      result: {
        filePath: e.file_path,
        oldString: e.old_string,
        newString: e.new_string,
        originalFile: before,
        structuredPatch: [],
        userModified: false,
        replaceAll: false,
      },
    }
  })

  await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'd\r\n', new_string: 'd\r\ne\r\n' })
  const ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  await ui.press({ key: `open:${FILE}`, link: { href: 'file:///D:/work/repo/x.py' } })
  await ui.unmount()

  const argv = ran[ran.length - 1] ?? []
  expect(argv.slice(0, 4)).toEqual(['cmd.exe', '/d', '/c', 'start'])
  const url = argv[4] ?? ''
  expect(url.startsWith('vscode://local.files-changed-editor/open?d=')).toBe(true)
  expect(/^[A-Za-z0-9_-]+$/.test(url.split('?d=')[1] ?? '')).toBe(true)
  const json = atob((url.split('?d=')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/'))
  expect(JSON.parse(json)).toEqual({ path: FILE, line: 5 })
})
