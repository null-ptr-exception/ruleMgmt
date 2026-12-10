import { execFile } from 'child_process'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { track } from './running.js'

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
export function gitFailure(err, stdout, stderr, args) {
  if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return new Error(`git ${args[0] ?? ''} gave more output than AlertForge reads (${GIT_OUTPUT_MOST / 1024 / 1024} MiB)`)
  }
  const text = String(stderr ?? '').trim() || String(stdout ?? '').trim() || String(err?.message ?? err)
  return new Error(text.length > GIT_ERROR_MOST ? `${text.slice(0, GIT_ERROR_MOST)} … (${text.length - GIT_ERROR_MOST} more characters)` : text)
}

export default function git(cwd, ...args) {
  return new Promise((resolve, reject) => {
    track(execFile('git', args, { cwd, timeout: 60000, maxBuffer: GIT_OUTPUT_MOST }, (err, stdout, stderr) => {
      if (err) reject(gitFailure(err, stdout, stderr, args))
      else resolve(stdout)
    }))
  })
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
