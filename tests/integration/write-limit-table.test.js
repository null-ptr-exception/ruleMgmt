// The size a write is held to (sizeRefusal, asked to write the file one
// byte over each limit), beside the size its readers take, for every
// kind of folder the walk tells apart and the files a folder may hold. The
// readers' side is not the rule restated: the file is put on disk one byte
// over MAX_VALUES_BYTES, then one byte over Helm's 5 MiB, and every reader
// Commit runs (the walk, with hidden folders too, each deployment's values
// and stack, every Template's files) reads the repo; the first size any of
// them refuses is the readers' limit — said in what they answer, or not
// said: a reader that reads it as values and takes a refusal as "no
// values" (the walk beside a Chart.yaml naming no Template) is seen by the
// values reader being handed it. A file no reader refuses at either size
// is read by none of them: the writer's limit is then Helm's, the most
// AlertForge reads of any file. One file over a limit per repo, so
// whatever is refused is that file.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import express from 'express'
import { openRepo } from '../../server/repo/openRepo.js'
import { sizeRefusal } from '../../server/repo/write.js'
import { walk } from '../../server/repo/walk.js'
import { collectChartChecks } from '../../server/lib/chartChecks.js'
import { collectDeploymentChecks } from '../../server/lib/commitChecks.js'
import { checkRepo } from '../../server/lib/repoCheck.js'
import { HELM_FILE_BYTES, VALUES_FILE_MOST, CHART_FILE_MOST } from '../../server/repo/limits.js'
import { createLimit } from '../../server/lib/limit.js'

// Each file the values reader was handed over its limit.
const { refusedAsValues } = vi.hoisted(() => ({ refusedAsValues: new Set() }))
vi.mock('../../server/repo/helmYaml.js', async importOriginal => {
  const real = await importOriginal()
  return { ...real, readHelmYaml: (input, opts = {}) => {
    const r = real.readHelmYaml(input, opts)
    const size = typeof input === 'string' ? Buffer.byteLength(input) : input.length
    if (!r.ok && size > (opts.maxBytes ?? Number(process.env.MAX_VALUES_BYTES))) refusedAsValues.add(opts.file)
    return r
  } }
})

const LIMIT = 4096
const CPU = 'group: cpu\ncolumns:\n  job: {type: string, required: true}\nrules:\n  - alert: CpuHigh\n    expr: cpu{job="${job}"} > 0.9\n'
const PLAIN_CHART = 'apiVersion: v2\nname: parent\nversion: 0.1.0\n'

// Every kind of folder the walk tells apart (walk.js), where it is in the base repo.
const FOLDERS = [
  ['the repo itself', ''],
  ['a folder with no Chart.yaml', 'deployments/t'],
  ['a deployment', 'deployments/t/a'],
  ["a deployment's templates/", 'deployments/t/a/templates'],
  ["a deployment's charts/", 'deployments/t/a/charts'],
  ["a folder in a deployment's charts/", 'deployments/t/a/charts/x'],
  ['a folder inside a deployment', 'deployments/t/a/sub'],
  ['a deployment named charts', 'deployments/u/charts'],
  ['a deployment named templates', 'deployments/u/templates'],
  ['a _common folder', 'deployments/t/_common'],
  ['a _common chart', 'deployments/t/_common/demo'],
  ["a _common chart's charts/", 'deployments/t/_common/demo/charts'],
  ["a _common chart's templates/", 'deployments/t/_common/demo/templates'],
  ['a Chart.yaml naming no Template', 'deployments/t/parent'],
  ["its charts/", 'deployments/t/parent/charts'],
  ["its templates/", 'deployments/t/parent/templates'],
  ['a Chart.yaml naming a Template, no values.yaml', 'deployments/t/only'],
  ["its charts/ (no values.yaml)", 'deployments/t/only/charts'],
  ['a Chart.yaml that is not YAML', 'deployments/t/broken'],
  ["its charts/ (not YAML)", 'deployments/t/broken/charts'],
  ['the Templates folder', 'charts'],
  ['a Template', 'charts/demo'],
  ["a Template's rules/", 'charts/demo/rules'],
  ["a Template's templates/", 'charts/demo/templates'],
  ["a Template's charts/", 'charts/demo/charts'],
  ['a hidden folder', '.hidden'],
  ['node_modules', 'node_modules/x'],
  ["the shared configs' folder", '_shared'],
]
const FILES = ['Chart.yaml', 'values.yaml', 'routing.yaml', 'cpu.yaml', 'alertmanagerconfig.yaml']

let tmp, base
const saved = { ...process.env }

async function put(root, rel, text) {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
  await fs.writeFile(path.join(root, rel), text)
}

beforeAll(async () => {
  process.env.MAX_VALUES_BYTES = String(LIMIT)
  process.env.HELM_BIN = '/nonexistent/helm'
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'write-limit-table-'))
  base = path.join(tmp, 'base')
  await fs.mkdir(path.join(base, 'charts'), { recursive: true })
  // The Template and the deployments made as the app makes them.
  const { default: templatesRouter } = await import('../../server/routes/templates.js')
  const { default: foldersRouter } = await import('../../server/routes/folders.js')
  const { default: chartsRouter } = await import('../../server/routes/charts.js')
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => { req.gitopsDir = base; next() })
  app.use('/api/v2/templates', templatesRouter())
  app.use('/api/v2/folders', foldersRouter())
  app.use('/api/v2/charts', chartsRouter())
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
  const at = `http://127.0.0.1:${server.address().port}`
  const must = async (p, body) => {
    const res = await fetch(at + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    if (res.status !== 200) throw new Error(`setup ${p}: ${res.status} ${await res.text()}`)
  }
  try {
    await must('/api/v2/charts', { name: 'demo' })
    await must('/api/v2/templates/demo/rules', { files: { 'cpu.yaml': CPU } })
    for (const d of ['deployments/t/a', 'deployments/u/charts', 'deployments/u/templates']) await must('/api/v2/folders/init', { folder: d, chart: 'demo' })
    const plan = await fetch(`${at}/api/v2/folders/common/plan?${new URLSearchParams({ action: 'create', folder: 'deployments/t', chart: 'demo' })}`).then(r => r.json())
    await must('/api/v2/folders/common', { action: 'create', folder: 'deployments/t', chart: 'demo', expected: plan.expected })
  } finally {
    await new Promise(r => server.close(r))
  }
  const depChart = await fs.readFile(path.join(base, 'deployments/t/a/Chart.yaml'), 'utf-8')
  await put(base, 'deployments/t/a/sub/keep', '')
  await put(base, 'deployments/t/a/charts/x/keep', '')
  if ((await fs.stat(path.join(base, 'deployments/t/_common/demo/Chart.yaml')).catch(() => null)) === null) throw new Error('setup: no _common chart made')
  await put(base, 'deployments/t/_common/demo/templates/keep', '')
  await put(base, 'deployments/t/parent/Chart.yaml', PLAIN_CHART)
  await put(base, 'deployments/t/parent/charts/keep', '')
  await put(base, 'deployments/t/parent/templates/keep', '')
  await put(base, 'deployments/t/only/Chart.yaml', depChart.replace(/^name: .*$/m, 'name: only'))
  await put(base, 'deployments/t/only/charts/keep', '')
  await put(base, 'deployments/t/broken/Chart.yaml', 'dependencies: [\n')
  await put(base, 'deployments/t/broken/charts/keep', '')
  await put(base, 'charts/demo/charts/keep', '')
  await put(base, '.hidden/keep', '')
  await put(base, 'node_modules/x/keep', '')
  await put(base, '_shared/keep', '')
}, 120_000)

afterAll(async () => {
  process.env = { ...saved }
  if (tmp) await fs.rm(tmp, { recursive: true, force: true })
})

// What every reader Commit runs says of the repo, as one text.
async function readersSay(root) {
  const repo = openRepo(root)
  const said = []
  const charts = await collectChartChecks(root, { repo })
  const deps = await collectDeploymentChecks(root, { repo })
  said.push(charts.facts, charts.findings, deps.facts, deps.findings)
  said.push(await walk(openRepo(root), { hidden: true }))
  // check-repo's own reads besides Commit's (a deployment at the repo's
  // root); it stops at rendering, Helm being left out here.
  said.push(await checkRepo(root).then(r => r.problems, err => err.message))
  return JSON.stringify(said)
}

// The file `rel` as it is in the base repo (or nothing), padded with a
// comment to `size` bytes: what it is stays what it is.
async function padded(rel, size) {
  const now = await fs.readFile(path.join(base, rel), 'utf-8').catch(() => '')
  const head = now.endsWith('\n') || !now ? now : `${now}\n`
  return `${head}#${'x'.repeat(size - Buffer.byteLength(head) - 2)}\n`
}

// The readers' limit for `rel`: LIMIT, HELM_FILE_BYTES, or null (none reads it).
async function readersLimit(rel, n) {
  for (const [size, words] of [[LIMIT + 1, VALUES_FILE_MOST], [HELM_FILE_BYTES + 1, CHART_FILE_MOST]]) {
    const root = path.join(tmp, `cell-${n}-${size}`)
    await fs.cp(base, root, { recursive: true })
    const text = await padded(rel, size)
    expect(Buffer.byteLength(text)).toBe(size)
    await put(root, rel, text)
    const say = await readersSay(root)
    await fs.rm(root, { recursive: true, force: true })
    if (say.includes(words) || (size === LIMIT + 1 && refusedAsValues.has(rel))) return size - 1
  }
  return null
}

describe('the write limit of each file is the limit of the readers that read it back', () => {
  it('every kind of folder × Chart.yaml, values.yaml, routing.yaml, a rules file, a generated template', async () => {
    const cells = FOLDERS.flatMap(([kind, dir]) => FILES.map(file => ({ kind, rel: dir ? `${dir}/${file}` : file })))
    const limit = createLimit(4)
    const rows = await Promise.all(cells.map((c, n) => limit(async () => {
      // The writer, asked to write the same file one byte over each limit.
      let writes = null
      for (const size of [LIMIT + 1, HELM_FILE_BYTES + 1]) {
        if (await sizeRefusal([{ rel: c.rel, text: await padded(c.rel, size) }], { root: base })) { writes = size - 1; break }
      }
      const reads = await readersLimit(c.rel, n)
      return { ...c, writes, reads }
    })))
    const table = rows.map(r => `${r.kind.padEnd(40)} ${r.rel.padEnd(52)} writes ${String(r.writes).padStart(7)} reads ${String(r.reads ?? 'none').padStart(7)}`)
    console.log(table.join('\n'))
    // A file no reader refuses is held to the most AlertForge reads of any file.
    const differ = rows.filter(r => r.writes !== (r.reads ?? HELM_FILE_BYTES))
    expect(differ.map(r => `${r.kind}: ${r.rel} writes ${r.writes}, read ${r.reads}`)).toEqual([])
  }, 600_000)
})
