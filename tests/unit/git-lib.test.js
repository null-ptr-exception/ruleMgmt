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

  // History reads each field of git's output as it comes, a bounded part of it.
  it('gitFields keeps at most `most` bytes of each NUL-ended field, across the chunks git writes', async () => {
    const { gitFields } = await import('../../server/lib/git.js')
    const { execFileSync } = await import('child_process')
    // 3 MiB with a NUL in the middle: more than one chunk, two fields.
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: tmpDir, input: Buffer.concat([Buffer.alloc(1536 * 1024, 'a'), Buffer.from([0]), Buffer.alloc(1536 * 1024, 'b'), Buffer.from([0]), Buffer.from('ab')]) }).toString().trim()
    const fields = await gitFields(tmpDir, ['cat-file', 'blob', blob], 3)
    expect(fields.map(f => [f.bytes.toString(), f.cut])).toEqual([['aaa', true], ['bbb', true], ['ab', false]])
  })

  it('gitFields fails in git\'s words when git does', async () => {
    const { gitFields } = await import('../../server/lib/git.js')
    await expect(gitFields(tmpDir, ['cat-file', 'blob', 'nope'], 10)).rejects.toThrow(/nope/)
  })

  it('cutText: characters, never half of one; a cut field ends in ..', async () => {
    const { cutText } = await import('../../server/lib/git.js')
    expect(cutText({ bytes: Buffer.from('abcde'), cut: false }, 5)).toBe('abcde')
    expect(cutText({ bytes: Buffer.from('abcdef'), cut: false }, 5)).toBe('abc..')
    expect(cutText({ bytes: Buffer.from('😀😀😀😀😀😀'), cut: false }, 5)).toBe('😀😀😀..')
    // Cut inside the last emoji: that half is dropped.
    expect(cutText({ bytes: Buffer.from('😀'.repeat(6)).subarray(0, 22), cut: true }, 5)).toBe('😀😀😀..')
    expect(cutText({ bytes: Buffer.from([0x61, 0xe9, 0x62]), cut: false }, 5)).toBe('a\uFFFDb')
  })

  // A decoder drops a byte order mark at the start unless told not to: the
  // history showed `\uFEFFabc` as `abc`.
  it('cutText keeps a byte order mark at the start, cut or not', async () => {
    const { cutText } = await import('../../server/lib/git.js')
    expect(cutText({ bytes: Buffer.from('\uFEFFabc'), cut: false }, 5)).toBe('\uFEFFabc')
    expect(cutText({ bytes: Buffer.from('\uFEFF\uFEFFabcdef'), cut: false }, 5)).toBe('\uFEFF\uFEFFa..')
    expect(cutText({ bytes: Buffer.from('\uFEFFabcdefgh'), cut: true }, 5)).toBe('\uFEFFab..')
  })

  it("git's words are never cut between the two halves of an emoji", async () => {
    const { gitFailure, GIT_ERROR_MOST } = await import('../../server/lib/git.js')
    // The 2,000th UTF-16 unit is the first half of the emoji.
    const text = `${'e'.repeat(GIT_ERROR_MOST - 1)}\uD83D\uDE00 and more`
    const said = gitFailure(new Error('Command failed'), '', text, ['commit']).message
    expect(said).toBe(`${'e'.repeat(GIT_ERROR_MOST - 1)} \u2026 (11 more characters)`)
    expect(said.isWellFormed()).toBe(true)
  })

  // git writes its error output in pieces: a character may be split between two.
  it("gitFields says git's error output whole when a character is split between two pieces of it", async () => {
    const { gitFields } = await import('../../server/lib/git.js')
    const bin = await fs.mkdtemp(path.join(os.tmpdir(), 'git-lib-fake-'))
    // A stand-in git: `\u20AC` (E2 82 AC) written as E2, a pause, then 82 AC.
    await fs.writeFile(path.join(bin, 'git'), "#!/bin/sh\nprintf 'fatal: \\342' >&2\nsleep 0.3\nprintf '\\202\\254 \\357\\273\\277end' >&2\nexit 1\n", { mode: 0o755 })
    const before = process.env.PATH
    process.env.PATH = `${bin}${path.delimiter}${before}`
    try {
      await expect(gitFields(tmpDir, ['log'], 10)).rejects.toThrow(/^fatal: \u20AC \uFEFFend$/)
    } finally {
      process.env.PATH = before
      await fs.rm(bin, { recursive: true, force: true })
    }
  })
})
