// A deployment save larger than the server takes in one request: the page
// shows the server's sentence (the limit, and what to do), keeps the edit,
// and Save can be pressed again. The limit follows MAX_VALUES_BYTES, so this
// spec starts a server of its own with a small one (16 KiB: a request of at
// most about 1 MiB) in a workspace of its own, rather than send megabytes to
// the shared one. It serves the same dist.
import { test, expect } from './test.js'
import { spawn, execFileSync } from 'child_process'
import fs from 'fs/promises'
import net from 'net'
import os from 'os'
import path from 'path'

const CPU = 'group: cpu\ncolumns:\n  job: {type: string, required: true}\nrules:\n  - alert: CpuHigh\n    expr: cpu{job="${job}"} > 0.9\n    labels: {severity: critical}\n'
const SENTENCE = 'The data sent is larger than 1.0 MiB, the most AlertForge takes in one request. Make it smaller, or raise MAX_VALUES_BYTES to allow more'

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer()
  s.once('error', reject)
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) })
})

let tmp, root, server, base

test.beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'e2e-save-too-large-'))
  root = path.join(tmp, 'gitops')
  await fs.mkdir(root)
  execFileSync('git', ['init', '-q'], { cwd: root })
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  server = spawn(process.execPath, ['--import', './tests/e2e/web-server.js', 'server.js'], {
    env: { ...process.env, PORT: String(port), GITOPS_DIR: root, MAX_VALUES_BYTES: '16384' },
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
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    if (r.status !== 200) throw new Error(`setup ${p}: ${r.status} ${await r.text()}`)
  }
  await call('POST', '/api/v2/charts', { name: 'demo' })
  await call('POST', '/api/v2/templates/demo/rules', { files: { 'cpu.yaml': CPU } })
  await call('POST', '/api/v2/folders/init', { folder: 'deployments/big/a', chart: 'demo' })
  await call('POST', `/api/v2/deployments/demo/a?folder=${encodeURIComponent('deployments/big/a')}`, { values: { cpu: [{ job: 'node' }] } })
})

test.afterAll(async () => {
  if (server && server.exitCode === null) {
    const gone = new Promise(r => server.once('exit', r))
    server.kill('SIGTERM')
    await gone
  }
  if (tmp) await fs.rm(tmp, { recursive: true, force: true })
})

test('a save larger than the server takes shows its sentence, keeps the edit, and can be pressed again', async ({ page }) => {
  test.setTimeout(90_000)
  const valuesFile = path.join(root, 'deployments/big/a/values.yaml')
  const before = await fs.readFile(valuesFile, 'utf-8')
  await page.goto(`${base}/#/alerts`)
  const tree = page.locator('.ant-tree')
  for (const name of ['deployments', 'big']) {
    const folder = tree.locator('.ant-tree-treenode').filter({ hasText: new RegExp(`^${name}$`) })
    await expect(folder).toBeVisible({ timeout: 10000 })
    const switcher = folder.locator('.ant-tree-switcher_close')
    if (await switcher.count() > 0) await switcher.click()
  }
  await tree.locator('.ant-tree-treenode').filter({ has: page.locator('.ant-tag') }).filter({ hasText: /^ademo/ }).locator('.ant-tree-node-content-wrapper').click()
  await page.getByText('cpu', { exact: true }).first().click()
  const cell = page.locator('tr.ant-table-row').first().locator('input').first()
  await expect(cell).toHaveValue('node', { timeout: 10000 })
  // More than the 1 MiB (and 32 KiB) a request may hold with MAX_VALUES_BYTES=16384.
  const long = 'x'.repeat(1100 * 1024)
  await cell.fill(long)

  const save = page.getByRole('button', { name: /^(save )?Save$/ })
  for (const time of ['first', 'again']) {
    await save.click()
    const refused = page.locator('.ant-modal-confirm').filter({ hasText: 'Save failed' })
    await expect(refused, time).toContainText(SENTENCE, { timeout: 20000 })
    await refused.getByRole('button', { name: 'OK' }).click()
    await expect(page.locator('.ant-modal-confirm')).toHaveCount(0)
    // The edit is still there to shorten, and Save is not stuck.
    expect(await cell.inputValue(), time).toBe(long)
    await expect(save, time).toBeEnabled()
  }
  expect(await fs.readFile(valuesFile, 'utf-8')).toBe(before)
})
