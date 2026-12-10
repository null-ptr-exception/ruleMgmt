// A commit message of any length the request holds is committed as written:
// it goes to git on its standard input, not as one argument (Linux takes at
// most 128 KiB in one, and a longer message was a 500 "spawn E2BIG" with the
// files left staged). Runs the real server.js.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'child_process'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { startServer } from '../helpers/startServer.js'

const IDENTITY = { GIT_AUTHOR_NAME: 'AlertForge', GIT_AUTHOR_EMAIL: 'alertforge@example.invalid', GIT_COMMITTER_NAME: 'AlertForge', GIT_COMMITTER_EMAIL: 'alertforge@example.invalid' }
let tmp, root, server, n = 0

async function api(method, p, body) {
  const res = await fetch(server.base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) })
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* said by the test */ }
  return { status: res.status, data, text }
}
const gitOut = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 })
// Something to commit: a new deployment each time.
const change = async () => {
  const r = await api('POST', '/api/v2/folders/init', { folder: `deployments/t/d${n++}`, chart: 'demo' })
  if (r.status !== 200) throw new Error(`setup: ${r.status} ${r.text}`)
}

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'commit-message-'))
  root = path.join(tmp, 'gitops')
  await fs.mkdir(root, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: root })
  server = await startServer(tmp, { GITOPS_DIR: root, ...IDENTITY })
  if (!server.up) throw new Error(`server.js did not start:\n${server.output()}`)
  const r = await api('POST', '/api/v2/charts', { name: 'demo' })
  if (r.status !== 200) throw new Error(r.text)
}, 60_000)

afterAll(async () => {
  await server?.stop()
  if (tmp) await fs.rm(tmp, { recursive: true, force: true })
})

describe('the commit message', () => {
  it('200 KiB with lines, quotes and 中 is committed byte for byte', async () => {
    await change()
    const line = 'Raise the "cpu" threshold for team 中文 — see the runbook; --amend is text here\n'
    let message = ''
    while (Buffer.byteLength(message) < 200 * 1024) message += line
    message = message.trimEnd()
    expect(Buffer.byteLength(message)).toBeGreaterThan(200 * 1024)
    const r = await api('POST', '/api/v2/git/commit', { message })
    expect(r.status, r.text.slice(0, 300)).toBe(200)
    // git keeps the message with one line break at its end, and log adds one after it.
    expect(gitOut('log', '-1', '--format=%B')).toBe(`${message}\n\n`)
    expect(gitOut('status', '--porcelain')).toBe('')
  }, 60_000)

  it('a first line of 1.5 MiB is committed too: git is not asked to print it back', async () => {
    await change()
    const message = 'l'.repeat(1.5 * 1024 * 1024)
    const r = await api('POST', '/api/v2/git/commit', { message })
    expect(r.status, r.text.slice(0, 300)).toBe(200)
    expect(r.data.sha).toBe(gitOut('rev-parse', '--short', 'HEAD').trim())
    expect(gitOut('log', '-1', '--format=%B')).toBe(`${message}\n\n`)
  }, 60_000)

  it('after it, the history still opens: its subject cut to 500 characters, ending in ..', async () => {
    // The commit of the test above is the newest.
    const r = await api('GET', '/api/v2/git/log')
    expect(r.status, r.text.slice(0, 300)).toBe(200)
    expect(r.data[0].message).toBe(`${'l'.repeat(498)}..`)
    expect(r.data[0].sha).toBe(gitOut('rev-parse', 'HEAD').trim())
    expect(r.data[0].files.length).toBeGreaterThan(0)
    expect(r.data[0].files.every(f => f.file.startsWith('deployments/t/d'))).toBe(true)
    // The whole page is small: every commit's subject is bounded.
    expect(r.text.length).toBeLessThan(64 * 1024)
  }, 60_000)

  it('a commit made with plain git, a subject of 2 MiB and an author name of 300,000 characters: the history opens, both cut', async () => {
    const cfg = path.join(tmp, 'long-name.gitconfig')
    await fs.writeFile(cfg, `[user]\n\tname = ${'N'.repeat(300000)}\n\temail = n@example.invalid\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n`)
    const env = { ...process.env, GIT_CONFIG_GLOBAL: cfg }
    for (const k of Object.keys(IDENTITY)) delete env[k]
    execFileSync('git', ['commit', '-q', '--allow-empty', '--file=-'], { cwd: root, env, input: `${'中'.repeat(700000)} and the rest\n\nbody`, maxBuffer: 64 * 1024 * 1024 })
    const r = await api('GET', '/api/v2/git/log')
    expect(r.status, r.text.slice(0, 300)).toBe(200)
    // Characters, whatever their width: 498 of them and the two dots.
    expect(r.data[0].message).toBe(`${'中'.repeat(498)}..`)
    expect(r.data[0].author).toBe(`${'N'.repeat(198)}..`)
    expect(r.text.length).toBeLessThan(64 * 1024)
  }, 60_000)

  // A character of no width (a combining mark) takes no column: a cut in
  // columns let a first line of megabytes of them through whole.
  const MARKS = '\u0301'
  const bounded = (text, most) => {
    expect(Array.from(text).length).toBeLessThanOrEqual(most)
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(most * 4)
  }
  const plainCommit = (message, env = process.env) =>
    execFileSync('git', ['commit', '-q', '--allow-empty', '--file=-'], { cwd: root, env, input: message, maxBuffer: 64 * 1024 * 1024 })

  it('a first line of 600,000 combining marks: committed whole, and the history opens with it cut', async () => {
    await change()
    const message = `a${MARKS.repeat(600000)}`
    const c = await api('POST', '/api/v2/git/commit', { message })
    expect(c.status, c.text.slice(0, 300)).toBe(200)
    const r = await api('GET', '/api/v2/git/log')
    expect(r.status, r.text.slice(0, 300)).toBe(200)
    expect(r.data[0].message).toBe(`a${MARKS.repeat(497)}..`)
    bounded(r.data[0].message, 500)
    expect(r.data[0].files.length).toBeGreaterThan(0)
    expect(gitOut('log', '-1', '--format=%B')).toBe(`${message}\n\n`)
  }, 60_000)

  it('20 such commits, made with plain git, on one page: every one cut, the page small', async () => {
    const env = { ...process.env, ...IDENTITY }
    for (let i = 0; i < 20; i++) plainCommit(`${i}${MARKS.repeat(600000)}\n\nbody ${i}`, env)
    const r = await api('GET', '/api/v2/git/log?limit=20')
    expect(r.status, r.text.slice(0, 300)).toBe(200)
    expect(r.data).toHaveLength(20)
    r.data.forEach((c, i) => expect(c.message).toBe(`${19 - i}${MARKS.repeat(498 - String(19 - i).length)}..`))
    expect(Buffer.byteLength(r.text)).toBeLessThan(64 * 1024)
    expect(gitOut('log', '-1', '--format=%B')).toBe(`19${MARKS.repeat(600000)}\n\nbody 19\n\n`)
  }, 60_000)

  it('an author name of 300,000 combining marks: the history opens, the name cut', async () => {
    const cfg = path.join(tmp, 'marks-name.gitconfig')
    await fs.writeFile(cfg, `[user]\n\tname = b${MARKS.repeat(300000)}\n\temail = m@example.invalid\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n`)
    const env = { ...process.env, GIT_CONFIG_GLOBAL: cfg }
    for (const k of Object.keys(IDENTITY)) delete env[k]
    plainCommit('short subject', env)
    const r = await api('GET', '/api/v2/git/log')
    expect(r.status, r.text.slice(0, 300)).toBe(200)
    expect(r.data[0].message).toBe('short subject')
    expect(r.data[0].author).toBe(`b${MARKS.repeat(197)}..`)
    bounded(r.data[0].author, 200)
    expect(gitOut('log', '-1', '--format=%an')).toBe(`b${MARKS.repeat(300000)}\n`)
  }, 60_000)

  it('emoji, a tab and a lone surrogate come back as git keeps them; 600 emoji are cut between characters', async () => {
    await change()
    const message = 'tab\there 😀 and \uD800 end'
    expect((await api('POST', '/api/v2/git/commit', { message })).status).toBe(200)
    let r = await api('GET', '/api/v2/git/log?limit=1')
    expect(r.status, r.text.slice(0, 300)).toBe(200)
    // JSON's lone surrogate reaches git as U+FFFD (UTF-8 has no surrogates).
    expect(r.data[0].message).toBe('tab\there 😀 and \uFFFD end')
    expect(gitOut('log', '-1', '--format=%s')).toBe('tab\there 😀 and \uFFFD end\n')

    await change()
    const emoji = '😀'.repeat(600)
    expect((await api('POST', '/api/v2/git/commit', { message: emoji })).status).toBe(200)
    r = await api('GET', '/api/v2/git/log?limit=1')
    expect(r.data[0].message).toBe(`${'😀'.repeat(498)}..`)
    expect(gitOut('log', '-1', '--format=%B')).toBe(`${emoji}\n\n`)
  }, 60_000)

  // A byte order mark (U+FEFF) is a character like any other to git: a
  // decoder left to itself drops it at the start of a text.
  it('a subject and an author name starting with a byte order mark come back with it', async () => {
    await change()
    const message = '﻿abc'
    expect((await api('POST', '/api/v2/git/commit', { message })).status).toBe(200)
    expect(gitOut('log', '-1', '--format=%s')).toBe('﻿abc\n')
    let r = await api('GET', '/api/v2/git/log?limit=1')
    expect(r.status, r.text.slice(0, 300)).toBe(200)
    expect(r.data[0].message).toBe('﻿abc')

    const cfg = path.join(tmp, 'bom-name.gitconfig')
    await fs.writeFile(cfg, '[user]\n\tname = ﻿bom name\n\temail = bom@example.invalid\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n')
    const env = { ...process.env, GIT_CONFIG_GLOBAL: cfg }
    for (const k of Object.keys(IDENTITY)) delete env[k]
    plainCommit('﻿﻿two marks', env)
    expect(gitOut('log', '-1', '--format=%an')).toBe('﻿bom name\n')
    r = await api('GET', '/api/v2/git/log?limit=1')
    expect(r.data[0]).toMatchObject({ message: '﻿﻿two marks', author: '﻿bom name' })
  }, 60_000)

  // A commit object written as it is: `git commit` would take such bytes as
  // Latin-1 and store their UTF-8.
  const rawCommit = (body, literally = false) => {
    const head = gitOut('rev-parse', 'HEAD').trim()
    const object = Buffer.concat([Buffer.from(`tree ${gitOut('rev-parse', 'HEAD^{tree}').trim()}\nparent ${head}\nauthor r <r@example.invalid> 1 +0000\ncommitter r <r@example.invalid> 1 +0000\n\n`), body, Buffer.from('\n')])
    const sha = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin', ...(literally ? ['--literally'] : [])], { cwd: root, input: object, encoding: 'utf-8' }).trim()
    gitOut('update-ref', 'HEAD', sha)
  }

  it('a subject of bytes that are not UTF-8, written with plain git, opens with them replaced', async () => {
    // A surrogate written as UTF-8 would be (ED A0 80), a Latin-1 é (E9), and 3,000 more of it.
    rawCommit(Buffer.concat([Buffer.from('bad '), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from(' caf'), Buffer.from([0xe9]), Buffer.from(' '), Buffer.alloc(3000, 0xe9)]))
    const r = await api('GET', '/api/v2/git/log?limit=1')
    expect(r.status, r.text.slice(0, 300)).toBe(200)
    expect(r.data[0].message).toBe(`bad \uFFFD\uFFFD\uFFFD caf\uFFFD ${'\uFFFD'.repeat(498 - 13)}..`)
    bounded(r.data[0].message, 500)
  }, 60_000)

  it('a message holding a NUL (only git hash-object --literally writes one): the subject up to it, the fields still in place', async () => {
    rawCommit(Buffer.from('before\0after'), true)
    const r = await api('GET', '/api/v2/git/log?limit=2')
    expect(r.status, r.text.slice(0, 300)).toBe(200)
    expect(r.data[0]).toMatchObject({ message: 'before', author: 'r' })
    // The same instant whichever way git writes UTC: `+00:00`, or `Z` in a newer git.
    expect(new Date(r.data[0].date).getTime()).toBe(1000)
    expect(r.data[1].message).toMatch(/^bad /)
  }, 60_000)

  it('a subject with spaces, quotes, the text that once split the fields and 中 comes back as written', async () => {
    await change()
    const message = 'Raise "cpu" ---GIT-LOG-SEP--- to 0.9 for 中文 — 50%'
    expect((await api('POST', '/api/v2/git/commit', { message })).status).toBe(200)
    const r = await api('GET', '/api/v2/git/log?limit=1')
    expect(r.status).toBe(200)
    expect(r.data[0].message).toBe(message)
    expect(r.data[0].author).toBe('AlertForge')
    expect(r.data[0].date).toMatch(/^\d{4}-\d\d-\d\dT/)
  }, 30_000)

  it('a message starting with - is a message, not an option', async () => {
    await change()
    const r = await api('POST', '/api/v2/git/commit', { message: '--allow-empty -m other' })
    expect(r.status, r.text).toBe(200)
    expect(gitOut('log', '-1', '--format=%B')).toBe('--allow-empty -m other\n\n')
  }, 30_000)

  it('an empty or blank message is still refused, and nothing is committed', async () => {
    await change()
    const head = gitOut('rev-parse', 'HEAD')
    for (const message of ['', '   \n\t ']) {
      const r = await api('POST', '/api/v2/git/commit', { message })
      expect(r.status).toBe(400)
      expect(r.data).toEqual({ error: 'message required: the commit message, as text' })
    }
    expect(gitOut('rev-parse', 'HEAD')).toBe(head)
  }, 30_000)
})
