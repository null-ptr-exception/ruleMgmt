import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs/promises'
import path from 'path'
import os from 'os'

let tmpDir
let git

beforeAll(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'git-lib-test-'))
  const mod = await import('../../server/lib/git.js')
  git = mod.default
})

afterAll(async () => {
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true })
})

describe('git lib', () => {
  it('runs a git command and returns stdout', async () => {
    await git(tmpDir, 'init')
    const result = await git(tmpDir, 'status')
    expect(result).toContain('On branch')
  })

  it('rejects on invalid git command', async () => {
    await expect(git(tmpDir, 'not-a-command')).rejects.toThrow()
  })

  // A failure is answered by routes in git's words: never megabytes of them.
  it('output over 1 MiB fails saying so, without the output', async () => {
    const { execFileSync } = await import('child_process')
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: tmpDir, input: 'x'.repeat(2 * 1024 * 1024), encoding: 'utf-8' }).trim()
    const err = await git(tmpDir, 'cat-file', 'blob', blob).then(() => null, e => e)
    expect(err?.message).toBe('git cat-file gave more output than AlertForge reads (1 MiB)')
  })

  it("git's words are cut to 2,000 characters, saying how many more there were", async () => {
    const { gitFailure, GIT_ERROR_MOST } = await import('../../server/lib/git.js')
    expect(gitFailure(new Error('Command failed'), '', `fatal: ${'e'.repeat(5000)}`, ['commit']).message)
      .toBe(`fatal: ${'e'.repeat(GIT_ERROR_MOST - 7)} … (3007 more characters)`)
    expect(gitFailure(new Error('Command failed'), 'nothing to commit', '', ['commit']).message).toBe('nothing to commit')
    expect(gitFailure(new Error('Command failed'), '', '  ', ['commit']).message).toBe('Command failed')
  })
})
