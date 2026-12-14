/**
 * repoGit(root): the one way to call git with a value that came from a request.
 * Such a value is never read by git as an option: it goes after
 * `--end-of-options`, or is the value of an option in the same argument, or
 * is written to git's standard input (a commit message: `--file=-`, so a
 * message of any length goes, past the 128 KiB one argument may hold);
 * names git gives back are read with `-z`.
 *
 *   const g = repoGit(root)
 *   await g.commitOf('HEAD~1')   → { ok: true, ref: 'HEAD~1' }
 *   await g.commitOf('deadbeef') → { ok: false, kind: 'missing', why: 'deadbeef is no commit of this repo' }
 *   await g.show('HEAD', 'deployments/a/values.yaml') → ok({ text }) at HEAD; absent when it is not there;
 *                                                        unreadable, kind too-big, past 5 MiB
 *   await g.working('deployments/a/values.yaml')       → the same of the work tree;
 *                                                        a link as git keeps it, its target
 *   await g.commit('Raise the threshold')               → git commit with that message
 *   await g.log(20, 20, { subject: 500, author: 200 }) → commits 21–40: { sha, shortSha, date, author, message }
 *   await ignoredByGit(root, ['scratch', 'deployments/a']) → Set { 'scratch' }
 *
 * A ref is taken exactly when it is one of the forms the policy allows (a
 * commit id, HEAD, HEAD~N, HEAD^ — no branch name, no expression) AND git
 * takes it as a commit (`rev-parse --verify --end-of-options <ref>^{commit}`).
 * The file a ref is shown with is a path parsePath took (paths.js).
 */
import fs from 'fs/promises'
import path from 'path'
import git, { gitWithInput, gitFields, cutText, gitBytesUpTo } from '../lib/git.js'
import { absent, ok, unreadable } from './loaded.js'
import { readRepoFile, whyNotRead, MAX_FILE_BYTES, asFile } from './readRepoFile.js'
import { CHART_FILE_MOST } from './limits.js'

/** Why a side of a diff is not read: as readRepoFile says it of a file in the work tree. */
const TOO_BIG_FOR_DIFF = `it is larger than ${MAX_FILE_BYTES / 1024 / 1024} MiB, ${CHART_FILE_MOST}`

// What a diff takes as a commit: a commit id as git log names it, HEAD,
// with ~N and ^N steps back.
const REF_FORM = /^(HEAD|[0-9a-f]{4,64})(~\d*|\^\d*)*$/i

export function repoGit(root) {
  return {
    /** Whether `ref` is a commit a diff may be shown at (see the top). */
    async commitOf(ref) {
      if (typeof ref !== 'string' || !REF_FORM.test(ref)) {
        return { ok: false, kind: 'form', why: 'a commit is a commit id, HEAD, HEAD~N or HEAD^' }
      }
      const found = await git(root, 'rev-parse', '-q', '--verify', '--end-of-options', `${ref}^{commit}`).then(() => true, () => false)
      if (!found) return { ok: false, kind: 'missing', why: `${ref} is no commit of this repo` }
      // A commit id is taken as one: git also takes a branch or a tag whose
      // name is hex (`cafe`), and a name is not what a diff takes.
      const hex = /^[0-9a-f]{4,64}/i.exec(ref)?.[0]
      if (hex) {
        const id = (await git(root, 'rev-parse', '-q', '--verify', '--end-of-options', `${hex}^{commit}`).catch(() => '')).trim()
        if (!id.toLowerCase().startsWith(hex.toLowerCase())) return { ok: false, kind: 'form', why: `${hex} is a name here, not a commit id: a commit is a commit id, HEAD, HEAD~N or HEAD^` }
      }
      return { ok: true, ref }
    },

    /**
     * The file at a commit `commitOf` took (or one before it, `ref~1`), as
     * a Loaded (see the top): absent only when the path is not in that
     * commit, or the commit is not there (the first one has no `~1`);
     * too-big past MAX_FILE_BYTES (bytes), asked before anything is read;
     * else its text, decoded from its bytes as a work tree file is (so the
     * two sides of an unchanged file are the same text, whatever its bytes;
     * a link: where it points, as git keeps it). Any other failure of
     * git is thrown, never taken as a file that is not there.
     */
    async show(ref, file) {
      // -q: exit 1, and nothing said, when the name does not resolve.
      const id = await git(root, 'rev-parse', '-q', '--verify', '--end-of-options', `${ref}:${file}`)
        .then(out => out.trim(), err => (err.exitCode === 1 ? null : Promise.reject(err)))
      if (id === null) return absent(file)
      const [, type, size] = (await gitWithInput(root, `${id}\n`, 'cat-file', '--batch-check')).trim().split(' ')
      // A folder or a submodule's commit: git show says what it is, as before.
      if (type !== 'blob') return ok({ text: await git(root, 'show', '--end-of-options', `${ref}:${file}`) })
      if (Number(size) > MAX_FILE_BYTES) return unreadable(file, TOO_BIG_FOR_DIFF, 'too-big')
      // Read as bytes, the size's own unit, and decoded as a work tree file is.
      return ok(asFile(await gitBytesUpTo(root, MAX_FILE_BYTES, 'cat-file', 'blob', id)))
    },

    /**
     * The file in the work tree as a diff shows it, as a Loaded: a link as
     * git keeps it — where it points — never read through, as it may lead
     * outside the repo; a file read as every file of the repo is
     * (readRepoFile: up to MAX_FILE_BYTES, too-big past it). Absent when
     * nothing is there, or a folder is (git sees no file there either); a
     * file that cannot be read is unreadable, never taken as gone. The
     * folder it is in is in the repo (parsePath 'read' made sure).
     */
    async working(file) {
      const abs = path.join(root, file)
      const st = await fs.lstat(abs).catch(err => err)
      if (st instanceof Error) {
        return st.code === 'ENOENT' || st.code === 'ENOTDIR' ? absent(file) : unreadable(file, whyNotRead(st))
      }
      if (st.isSymbolicLink()) return ok({ text: await fs.readlink(abs) })
      const read = await readRepoFile(root, file)
      if (read.state === 'unreadable' && (read.kind === 'folder' || read.kind === 'not-a-folder')) return absent(file)
      return read
    },

    /**
     * One page of the history: `limit` commits after the first `skip`
     * (whole numbers the caller has bounded), each with its subject (first
     * line) and author name cut to `most.subject` and `most.author`
     * characters (cutText). What is read of each is bounded in bytes as it
     * comes (gitFields), so a page is small whatever was committed — here
     * or with plain git, of any length, of characters of any width (a
     * combining mark has none). The commit keeps its whole message.
     */
    async log(skip, limit, most) {
      if (!Number.isInteger(skip) || !Number.isInteger(limit) || skip < 0 || limit < 1) throw new TypeError('log takes whole numbers')
      // Each field ended by a NUL (-z ends the last too), which no subject or name holds.
      const fields = await gitFields(root, ['log', '-z', '--format=%H%x00%h%x00%aI%x00%an%x00%s', `--skip=${skip}`, '-n', String(limit)],
        4 * Math.max(most.subject, most.author) + 4)
      const commits = []
      for (let i = 0; i + 4 < fields.length; i += 5) {
        const [sha, shortSha, date] = fields.slice(i, i + 3).map(f => f.bytes.toString('latin1'))
        commits.push({ sha, shortSha, date, author: cutText(fields[i + 3], most.author), message: cutText(fields[i + 4], most.subject) })
      }
      return commits
    },

    /** A commit of what is staged, with the message as written; quiet: git would print its first line back. */
    commit(message) {
      return gitWithInput(root, message, 'commit', '--quiet', '--file=-')
    },
  }
}

const INDEX_LOCK_STALE_MS = 30000
const gone = async abs => fs.lstat(abs).then(() => false, () => true) // cannot be looked at: gone, for a retry

/**
 * Whether git or the file system failed because a file went away under it
 * (#187): something to try again. A path that is still there — a dangling
 * symlink, a file that is in the way — fails every time, so it is not;
 * neither is an index.lock older than any running git would leave it.
 */
export async function filesChanging(err, cwd) {
  // ENOENT / ENOTDIR of git or the file system: a file went away under it.
  if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return !err.path || await gone(err.path)
  const text = `${err?.message || ''} ${err?.stderr || ''}`
  if (/index\.lock/i.test(text)) {
    // Where git keeps it: the repo may be a worktree, or gitopsDir a folder
    // inside the repo. A lock that cannot be found is not one to wait for.
    const rel = (await git(cwd, 'rev-parse', '--git-path', 'index.lock').catch(() => '')).trim()
    if (!rel) return false
    const age = await fs.stat(path.resolve(cwd, rel)).then(st => Date.now() - st.mtimeMs, () => Infinity)
    return age < INDEX_LOCK_STALE_MS
  }
  if (!/unable to stat|short read while indexing|No such file or directory|Not a directory/i.test(text)) return false
  const named = text.match(/(?:unable to stat|open\()\s*['"]([^'"]+)['"]/i)?.[1]
  return !named || await gone(path.resolve(cwd, named))
}

/**
 * Which of the folders `rels` (paths in the repo) git ignores, asked in one
 * `git check-ignore`: git never looks into such a folder, unless it holds
 * a file of the repo — then check-ignore does not name it, as git still
 * stats that file. A name git gives back quoted (an odd character) is not
 * matched, and so taken as not ignored; so is every folder when git cannot
 * answer.
 */
export async function ignoredByGit(root, rels) {
  if (!rels.length) return new Set()
  const out = await git(root, '-c', 'core.quotePath=false', 'check-ignore', '--end-of-options', ...rels)
    .catch(() => '') // exit 1: none of them is ignored; any other failure: none taken as ignored
  return new Set(out.split('\n').filter(Boolean))
}
