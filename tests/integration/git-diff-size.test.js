// The Git panel's diff of a large file: both sides are read up to the most
// AlertForge writes or reads of a file (Helm's 5 MiB), past the 1 MiB git's
// output was read up to, so a change of one line shows that line and not the
// whole file as added. A side larger than that is said to be too large,
// never shown as an empty file. A side is '' only when the file is not
// there; any other failure is answered as one.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs/promises'
import path from 'path'
import os from 'os'
import express from 'express'
import git from '../../server/lib/git.js'

const MiB = 1024 * 1024
const MOST = 5 * MiB

// A text of exactly `bytes` bytes, in lines of 64; edit() changes one line in place.
const LINE = 64
const lineOf = (i, ch) => `L${String(i).padStart(7, '0')} ${ch.repeat(LINE - 10)}\n`
function textOf(bytes) {
  const full = Math.floor(bytes / LINE)
  return Array.from({ length: full }, (_, i) => lineOf(i, 'x')).join('') + 'z'.repeat(bytes - full * LINE)
}
const edit = (text, i, ch) => text.slice(0, i * LINE) + lineOf(i, ch) + text.slice((i + 1) * LINE)

async function makeApp(root) {
  const { default: gitRouter } = await import('../../server/routes/git.js')
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => { req.gitopsDir = root; next() })
  app.use('/api/v2/git', gitRouter())
  return new Promise(r => {
    const server = app.listen(0, '127.0.0.1', () => r({ server, base: `http://127.0.0.1:${server.address().port}` }))
  })
}
async function newRepo(prefix) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  await git(root, 'init', '-q')
  await git(root, 'config', 'user.email', 't@t')
  await git(root, 'config', 'user.name', 'T')
  return root
}
const commitAll = async (root, message) => { await git(root, 'add', '-A'); await git(root, 'commit', '-q', '-m', message) }
const write = (root, f, text) => fs.writeFile(path.join(root, f), text)

describe('the diff of a large file', () => {
  let root, server, base, shas
  const SIZES = { 'under.yaml': MiB - 1, 'over.yaml': MiB + 1, 'big.yaml': Math.round(1.44 * MiB), 'at-most.yaml': MOST, 'past-most.yaml': MOST + 1 }
  const text = {} // file → [at the second commit, at the third, in the work tree]
  const diff = async (file, ref) => {
    const q = new URLSearchParams({ file, ...(ref ? { ref } : {}) })
    const r = await fetch(`${base}/api/v2/git/diff?${q}`)
    return { status: r.status, data: await r.json() }
  }

  beforeAll(async () => {
    root = await newRepo('git-diff-size-')
    await write(root, 'small.yaml', 'a: 1\n')
    await commitAll(root, 'first')
    for (const [f, n] of Object.entries(SIZES)) {
      const two = textOf(n)
      const three = edit(two, 3, 'y')
      text[f] = [two, three, edit(three, 5, 'w')]
    }
    for (const f of Object.keys(SIZES)) await write(root, f, text[f][0])
    await write(root, 'gone.yaml', textOf(1.5 * MiB))
    await write(root, 'grows.yaml', 'a: 1\n')
    await commitAll(root, 'big files')
    for (const f of Object.keys(SIZES)) await write(root, f, text[f][1])
    await commitAll(root, 'one line')
    for (const f of Object.keys(SIZES)) await write(root, f, text[f][2])
    await fs.rm(path.join(root, 'gone.yaml'))
    await write(root, 'grows.yaml', textOf(MOST + 1))
    await write(root, '新 big.yaml', textOf(1.5 * MiB))
    const log = (await git(root, 'log', '--format=%H')).trim().split('\n')
    shas = { oneLine: log[0], big: log[1], first: log[2] }
    ;({ server, base } = await makeApp(root))
  }, 60_000)
  afterAll(async () => {
    if (server) await new Promise(r => server.close(r))
    if (root) await fs.rm(root, { recursive: true, force: true })
  })

  it.each(['under.yaml', 'over.yaml', 'big.yaml', 'at-most.yaml'])('%s: the changes show the file at HEAD and in the work tree', async f => {
    const { status, data } = await diff(f)
    expect(status).toBe(200)
    expect(data.tooLarge).toBeUndefined()
    expect(data.original.length).toBe(SIZES[f])
    expect(data.original === text[f][1]).toBe(true)
    expect(data.modified === text[f][2]).toBe(true)
  })

  it.each(['under.yaml', 'over.yaml', 'big.yaml', 'at-most.yaml'])('%s: a commit that changed one line shows the file before and after it', async f => {
    const { status, data } = await diff(f, shas.oneLine)
    expect(status).toBe(200)
    expect(data.original === text[f][0]).toBe(true)
    expect(data.modified === text[f][1]).toBe(true)
  })

  it('the commit that added a file shows nothing before it', async () => {
    const { status, data } = await diff('over.yaml', shas.big)
    expect(status).toBe(200)
    expect(data.original).toBe('')
    expect(data.modified === text['over.yaml'][0]).toBe(true)
  })

  it('a file larger than 5 MiB at HEAD and in the work tree is said to be too large, not shown as empty', async () => {
    const { status, data } = await diff('past-most.yaml')
    expect(status).toBe(200)
    expect(data).toEqual({
      file: 'past-most.yaml', original: null, modified: null,
      tooLarge: { most: MOST, original: true, modified: true, message: 'The file is larger than 5 MiB before and after this change, the most AlertForge shows in a diff: no diff is shown' },
    })
  })

  it('at a commit, a side larger than 5 MiB is said to be too large; a side where the file was not there is not', async () => {
    const changed = await diff('past-most.yaml', shas.oneLine)
    expect(changed.status).toBe(200)
    expect(changed.data.tooLarge).toMatchObject({ original: true, modified: true })
    expect(changed.data.original).toBeNull()
    expect(changed.data.modified).toBeNull()
    const added = await diff('past-most.yaml', shas.big)
    expect(added.status).toBe(200)
    expect(added.data.tooLarge).toEqual({ most: MOST, original: false, modified: true, message: 'The file is larger than 5 MiB after this change, the most AlertForge shows in a diff: no diff is shown' })
  })

  it('a work tree file grown past 5 MiB is said to be too large on its side only', async () => {
    const { status, data } = await diff('grows.yaml')
    expect(status).toBe(200)
    expect(data).toMatchObject({ original: null, modified: null, tooLarge: { original: false, modified: true } })
  })

  it('a file deleted in the work tree, and one not yet committed (a name with a space and non-ASCII), have an empty side', async () => {
    const gone = await diff('gone.yaml')
    expect(gone.status).toBe(200)
    expect(gone.data.original.length).toBe(1.5 * MiB)
    expect(gone.data.modified).toBe('')
    const added = await diff('新 big.yaml')
    expect(added.status).toBe(200)
    expect(added.data.original).toBe('')
    expect(added.data.modified.length).toBe(1.5 * MiB)
  })

  it('the first commit has nothing before it; a path in no commit and not in the work tree is empty on both sides', async () => {
    const first = await diff('small.yaml', shas.first)
    expect(first.status).toBe(200)
    expect(first.data).toMatchObject({ original: '', modified: 'a: 1\n' })
    for (const ref of [undefined, shas.oneLine]) {
      const none = await diff('nope.yaml', ref)
      expect(none.status).toBe(200)
      expect(none.data).toMatchObject({ original: '', modified: '' })
    }
  })
})

describe('a side that cannot be read is answered as such, not as an empty file', () => {
  let root, server, base
  beforeAll(async () => {
    root = await newRepo('git-diff-fail-')
    await write(root, 'broken.yaml', 'a: broken\n')
    await write(root, 'locked.yaml', 'a: 1\n')
    await write(root, 'bin.dat', Buffer.from(Array.from({ length: 256 }, (_, i) => i)))
    await fs.symlink('locked.yaml', path.join(root, 'link.yaml'))
    await commitAll(root, 'first')
    // The blob of broken.yaml taken out of git's objects: HEAD still names it.
    const id = (await git(root, 'rev-parse', 'HEAD:broken.yaml')).trim()
    await fs.rm(path.join(root, '.git', 'objects', id.slice(0, 2), id.slice(2)))
    await write(root, 'locked.yaml', 'a: 2\n')
    await fs.chmod(path.join(root, 'locked.yaml'), 0o000)
    ;({ server, base } = await makeApp(root))
  })
  afterAll(async () => {
    if (server) await new Promise(r => server.close(r))
    if (root) {
      await fs.chmod(path.join(root, 'locked.yaml'), 0o644).catch(() => {})
      await fs.rm(root, { recursive: true, force: true })
    }
  })
  const diff = async (file, ref) => {
    const q = new URLSearchParams({ file, ...(ref ? { ref } : {}) })
    const r = await fetch(`${base}/api/v2/git/diff?${q}`)
    return { status: r.status, data: await r.json() }
  }

  it('git failing to read the file at a commit is a failure, not a file that is not there', async () => {
    for (const ref of [undefined, 'HEAD']) {
      const { status, data } = await diff('broken.yaml', ref)
      expect(status, String(ref)).toBe(500)
      expect(data.original).toBeUndefined()
      expect(data.error).toBeTruthy()
      expect(JSON.stringify(data)).not.toContain(root)
    }
  })

  it('a work tree file that cannot be read is named as unreadable, not shown as deleted', async () => {
    const { status, data } = await diff('locked.yaml')
    expect(status).toBe(409)
    expect(data).toMatchObject({ unreadable: true })
    expect(data.error).toContain('locked.yaml')
    expect(data.error).toContain('permission denied')
    expect(data.modified).toBeUndefined()
  })

  it('a link shows where it points on both sides, and a binary file its bytes as text, as before', async () => {
    const link = await diff('link.yaml')
    expect(link.status).toBe(200)
    expect(link.data).toMatchObject({ original: 'locked.yaml', modified: 'locked.yaml' })
    const bin = await diff('bin.dat')
    const asText = Buffer.from(Array.from({ length: 256 }, (_, i) => i)).toString('utf8')
    expect(bin.status).toBe(200)
    expect(bin.data).toMatchObject({ original: asText, modified: asText })
  })
})
