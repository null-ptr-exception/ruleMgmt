import { Buffer } from 'buffer'
import { execFile, spawn } from 'child_process'
import { TextDecoder } from 'util'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { track } from './running.js'
import { shortSize } from '../repo/limits.js'

/** How much of git's output is read (execFile's own default), and how much of it a failure says. */
export const GIT_OUTPUT_MOST = 1024 * 1024
export const GIT_ERROR_MOST = 2000

/**
 * The Error of a git that failed, in git's words: what it wrote to its
 * error output, else to its output, cut to GIT_ERROR_MOST characters — a
 * route may answer it, and git may print megabytes (a commit's message, a
 * hook's output). Output over GIT_OUTPUT_MOST is said as that, not shown.
 *   gitFailure(err, '', 'fatal: bad revision', ['log']) → Error('fatal: bad revision')
 */
export function gitFailure(err, stdout, stderr, args, most = GIT_OUTPUT_MOST) {
  const failure = said(err, stdout, stderr, args, most)
  // How git ended, for a caller that tells one exit from another (rev-parse -q).
  if (Number.isInteger(err?.code)) failure.exitCode = err.code
  return failure
}

function said(err, stdout, stderr, args, most) {
  if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return new Error(`git ${args[0] ?? ''} gave more output than AlertForge reads (${shortSize(most)})`)
  }
  const text = String(stderr ?? '').trim() || String(stdout ?? '').trim() || String(err?.message ?? err)
  if (text.length <= GIT_ERROR_MOST) return new Error(text)
  // Never between the two halves of a character outside the BMP (an emoji).
  const kept = text.slice(0, /[\uD800-\uDBFF]/.test(text[GIT_ERROR_MOST - 1]) ? GIT_ERROR_MOST - 1 : GIT_ERROR_MOST)
  return new Error(`${kept} … (${text.length - kept.length} more characters)`)
}

export default function git(cwd, ...args) {
  return run(cwd, GIT_OUTPUT_MOST, 'utf8', args)
}

/**
 * git whose output is bytes, up to `most` of them, not GIT_OUTPUT_MOST:
 * for a file's content at a commit, whose size in bytes was asked first
 * (repo/git.js). The limit is on git's own bytes, whatever they are: a file
 * that is not UTF-8 decodes to more text than that (each such byte is a
 * U+FFFD, three bytes), and the caller decodes it. More than `most` fails,
 * as git() does past its limit.
 */
export function gitBytesUpTo(cwd, most, ...args) {
  return run(cwd, most, 'buffer', args)
}

function run(cwd, most, encoding, args) {
  return new Promise((resolve, reject) => {
    track(execFile('git', args, { cwd, timeout: 60000, maxBuffer: most, encoding }, (err, stdout, stderr) => {
      if (err) reject(gitFailure(err, stdout, stderr, args, most))
      else resolve(stdout)
    }))
  })
}

/**
 * git whose output is fields each ended by a NUL (`log -z` with `%x00`
 * between the fields), read as it comes: of each field at most `most`
 * bytes are kept, the rest dropped (`cut: true`). The output may be of any
 * size — a commit's message or author name of megabytes, whatever its
 * characters — and what is kept stays `most` bytes a field. A field may be
 * cut inside a character: the caller decodes it (see cutText).
 *   await gitFields(root, ['log', '-z', '--format=%h%x00%s'], 8)
 *     → [{ bytes: <'5187e52'>, cut: false }, { bytes: <'a long s'>, cut: true }, …]
 */
export function gitFields(cwd, args, most) {
  return new Promise((resolve, reject) => {
    const fields = []
    let parts = [], kept = 0, cut = false
    let stderr = ''
    const child = track(spawn('git', args, { cwd, timeout: 60000 }))
    child.stdout.on('data', chunk => {
      for (let start = 0; ;) {
        const nul = chunk.indexOf(0, start)
        const end = nul === -1 ? chunk.length : nul
        const take = Math.min(most - kept, end - start)
        if (take < end - start) cut = true
        if (take > 0) { parts.push(chunk.subarray(start, start + take)); kept += take }
        if (nul === -1) break
        fields.push({ bytes: Buffer.concat(parts), cut })
        parts = []; kept = 0; cut = false
        start = nul + 1
      }
    })
    // Only as much of it as a failure says; a character git writes in two
    // pieces is put together again (and a U+FEFF kept).
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => { if (stderr.length <= GIT_ERROR_MOST) stderr += chunk })
    child.on('error', err => reject(gitFailure(err, '', stderr, args)))
    child.on('close', (code, signal) => {
      if (code !== 0) return reject(gitFailure(new Error(`git ${args[0] ?? ''} ended with ${code ?? signal}`), '', stderr, args))
      if (kept || cut) fields.push({ bytes: Buffer.concat(parts), cut })
      resolve(fields)
    })
  })
}

// ignoreBOM: a U+FEFF at the start is a character of the text, kept (a
// decoder drops it otherwise). One call each, so never one at a later field.
const UTF8 = new TextDecoder('utf-8', { ignoreBOM: true })

/**
 * A field of gitFields as text of at most `most` characters (code points:
 * an emoji is one, never split; a combining mark is one too): a longer one
 * is its first `most - 2` and `..`. Bytes that are not UTF-8 are U+FFFD;
 * a U+FEFF (byte order mark) at the start is kept, as git keeps it.
 * Kept bytes must be at least 4 × most + 4, so a cut field always has more
 * than `most` whole characters (a character is at most 4 bytes).
 *   cutText({ bytes: Buffer.from('abcdef'), cut: false }, 5) → 'abc..'
 */
export function cutText({ bytes, cut }, most) {
  const chars = Array.from(UTF8.decode(bytes))
  // A cut field may end inside a character.
  if (cut) chars.pop()
  return cut || chars.length > most ? `${chars.slice(0, most - 2).join('')}..` : chars.join('')
}

/**
 * git with `input` written to its standard input: for a text that may be
 * longer than one argument may be (Linux takes at most 128 KiB in one),
 * such as a commit message (`commit --file=-`).
 */
export function gitWithInput(cwd, input, ...args) {
  return new Promise((resolve, reject) => {
    const child = track(execFile('git', args, { cwd, timeout: 60000, maxBuffer: GIT_OUTPUT_MOST }, (err, stdout, stderr) => {
      if (err) reject(gitFailure(err, stdout, stderr, args))
      else resolve(stdout)
    }))
    // git may exit before reading it all (a hook refusing): its answer says why.
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

// The variable the push token is passed to git in, and the script git asks
// for the password: it prints that variable, and holds nothing of the token.
const TOKEN_VAR = 'ALERTFORGE_PUSH_TOKEN'
const ASKPASS_SCRIPT = ['#!/bin/sh', `printf '%s\\n' "$${TOKEN_VAR}"`, ''].join('\n')

/**
 * `git push origin <branch>` with a token. The push token is passed to git
 * through the environment: git asks a script for the password, the script
 * prints the variable, so the token reaches git as it is, whatever
 * characters it holds. The script is written to the temp folder for the
 * push and removed after, whether the push went through or not.
 */
export async function pushWithToken(cwd, branch, token) {
  const askpassFile = path.join(os.tmpdir(), `askpass-${process.pid}-${Date.now()}.sh`)
  await fs.writeFile(askpassFile, ASKPASS_SCRIPT, { mode: 0o700 })
  try {
    await new Promise((resolve, reject) => {
      execFile('git', ['push', 'origin', branch], {
        cwd,
        env: { ...process.env, GIT_ASKPASS: askpassFile, [TOKEN_VAR]: token },
        timeout: 60000,
        maxBuffer: GIT_OUTPUT_MOST,
      }, (err, stdout, stderr) => {
        // Its error output only, as before.
        if (err) reject(gitFailure(err, '', stderr, ['push']))
        else resolve(stdout)
      })
    })
  } finally {
    await fs.unlink(askpassFile).catch(() => {})
  }
}
