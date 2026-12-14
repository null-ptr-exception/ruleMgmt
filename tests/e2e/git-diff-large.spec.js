// The Git panel's diff of a large file, through the real server: a file over
// the 1 MiB git's output used to be read up to, changed in one line, shows
// that one line changed (in the changes and in a commit), not the whole file
// as added; one larger than the 5 MiB AlertForge shows in a diff says so.
// The files are megabytes, so this spec starts a server of its own in a
// workspace of its own rather than write them into the shared one. It serves
// the same dist.
import { test, expect } from './test.js'
import { spawn, execFileSync } from 'child_process'
import fs from 'fs/promises'
import net from 'net'
import os from 'os'
import path from 'path'

const MiB = 1024 * 1024
const LINE = 64
const lineOf = (i, ch) => `L${String(i).padStart(7, '0')} ${ch.repeat(LINE - 10)}\n`
const textOf = bytes => Array.from({ length: Math.ceil(bytes / LINE) }, (_, i) => lineOf(i, 'x')).join('')
const edit = (text, i, ch) => text.slice(0, i * LINE) + lineOf(i, ch) + text.slice((i + 1) * LINE)

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer()
  s.once('error', reject)
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) })
})

let tmp, root, server, base

test.beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'e2e-git-diff-large-'))
  root = path.join(tmp, 'gitops')
  await fs.mkdir(root)
  const g = (...args) => execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@example.invalid', ...args], { cwd: root })
  g('init', '-q')
  // big.yaml: 1.5 MiB; a commit changes line 3, the work tree line 5.
  const big = textOf(1.5 * MiB)
  await fs.writeFile(path.join(root, 'big.yaml'), big)
  await fs.writeFile(path.join(root, 'huge.yaml'), textOf(5 * MiB + 1000))
  g('add', '-A'); g('commit', '-q', '-m', 'e2e big files')
  await fs.writeFile(path.join(root, 'big.yaml'), edit(big, 3, 'y'))
  g('add', '-A'); g('commit', '-q', '-m', 'e2e one line of big')
  await fs.writeFile(path.join(root, 'big.yaml'), edit(edit(big, 3, 'y'), 5, 'w'))
  await fs.writeFile(path.join(root, 'huge.yaml'), edit(textOf(5 * MiB + 1000), 5, 'w'))

  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  server = spawn(process.execPath, ['--import', './tests/e2e/web-server.js', 'server.js'], {
    env: { ...process.env, PORT: String(port), GITOPS_DIR: root },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  server.stdout.on('data', d => { output += d })
  server.stderr.on('data', d => { output += d })
  for (let i = 0; ; i++) {
    const up = await fetch(`${base}/api/v2/charts`).then(r => r.ok, () => false)
    if (up) break
    if (i > 100 || server.exitCode !== null) throw new Error(`server.js did not start:\n${output}`)
    await new Promise(r => setTimeout(r, 100))
  }
})

test.afterAll(async () => {
  if (server && server.exitCode === null) {
    const gone = new Promise(r => server.once('exit', r))
    server.kill('SIGTERM')
    await gone
  }
  if (tmp) await fs.rm(tmp, { recursive: true, force: true })
})

async function openGit(page) {
  await page.goto(base)
  await page.locator('.ant-menu-item').filter({ hasText: 'Git' }).click()
}
const changeRow = (page, file) => page.locator('div').filter({ has: page.locator('.ant-tag') }).filter({ hasText: file }).last()

test('a file over 1 MiB changed in one line shows that line in the changes', async ({ page }) => {
  await openGit(page)
  await changeRow(page, 'big.yaml').click()
  const before = page.locator('.cm-mergeView .cm-merge-a')
  const after = page.locator('.cm-mergeView .cm-merge-b')
  await expect(before).toContainText(lineOf(5, 'x').trim(), { timeout: 15000 })
  await expect(after).toContainText(lineOf(5, 'w').trim())
  // One changed line on each side: the file before is not shown as empty.
  await expect(page.locator('.cm-mergeView .cm-changedLine')).toHaveCount(2)
})

test('a file over 1 MiB changed in one line by a commit shows that line in the commit', async ({ page }) => {
  await openGit(page)
  await page.locator('text=History').click()
  await page.getByText('e2e one line of big', { exact: true }).click()
  await page.getByText('big.yaml', { exact: true }).click()
  await expect(page.locator('.cm-mergeView .cm-merge-a')).toContainText(lineOf(3, 'x').trim(), { timeout: 15000 })
  await expect(page.locator('.cm-mergeView .cm-merge-b')).toContainText(lineOf(3, 'y').trim())
  await expect(page.locator('.cm-mergeView .cm-changedLine')).toHaveCount(2)
})

test('a file larger than 5 MiB says no diff is shown, and is not shown as added', async ({ page }) => {
  await openGit(page)
  await changeRow(page, 'huge.yaml').click()
  await expect(page.getByText('The file is larger than 5 MiB before and after this change, the most AlertForge shows in a diff: no diff is shown', { exact: true })).toBeVisible({ timeout: 15000 })
  await expect(page.locator('.cm-mergeView')).toHaveCount(0)
})

test('a diff the server could not give says so, not an empty diff', async ({ page }) => {
  await page.route('**/api/v2/git/diff?*', route => route.fulfill({ status: 500, json: { error: 'The server could not answer this request; the cause is in its log' } }))
  await openGit(page)
  await changeRow(page, 'big.yaml').click()
  await expect(page.getByText('The server could not answer this request; the cause is in its log', { exact: true })).toBeVisible()
  await expect(page.locator('.cm-mergeView')).toHaveCount(0)
})
