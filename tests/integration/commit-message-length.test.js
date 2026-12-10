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

  it('after it, the history still opens: its subject cut by git to 500 columns, ending in ..', async () => {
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
    // A wide character is two columns: 249 of them and the two dots.
    expect(r.data[0].message).toBe(`${'中'.repeat(249)}..`)
    expect(r.data[0].author).toBe(`${'N'.repeat(198)}..`)
    expect(r.text.length).toBeLessThan(64 * 1024)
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
