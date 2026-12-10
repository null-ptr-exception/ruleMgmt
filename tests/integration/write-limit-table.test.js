// The size a write is held to (sizeRefusal, asked to write the file one
// byte over each limit), beside the size its readers take, for every
// kind of folder the walk tells apart, the places it never looks into, and
// the files a folder may hold. The readers' side is not the rule restated:
// the file is put on disk one byte over MAX_VALUES_BYTES, then one byte
// over Helm's 5 MiB, and every reader reads the repo — what Commit runs
// (the walk, with hidden folders too, each deployment's values and stack,
// every Template's files), check-repo, and the readers that never ask the
// walk whether a folder is a deployment: sync for each target sync.yaml
// lists, a deployment's page for the folder it is given (its own
// values.yaml, a legacy <name>-values.yaml, a flat deployments/<chart>/
// one), the deployments found where the walk does not look (and the
// `_common` above one), and check-deployment on the folder. The first size
// any of them refuses is the readers' limit — said in what they answer, or
// not said: a reader that takes a refusal as "no values" or "not a
// deployment" (the walk beside a Chart.yaml naming no Template, sync) is
// seen by the values reader being handed it. A file no reader refuses at
// either size is read by none of them: the writer's limit is then Helm's,
// the most AlertForge reads of any file. One file over a limit per repo,
// so whatever is refused is that file.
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
import { syncTargets } from '../../server/lib/deploymentWrite.js'
import { execFile } from 'child_process'
import { helmBins } from '../helpers/helmValues.js'

const WT = path.resolve(import.meta.dirname, '../..')
// check-deployment reads a deployment's values.yaml only on the way to
// Helm: it is given the real one (the other readers run without).
const HELM = helmBins()[0]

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
  // Deployments where the walk does not look, made by hand: sync, their
  // own page and check-deployment still read them as deployments.
  ['a deployment in node_modules (a sync target)', 'deployments/t/node_modules/b'],
  ['a _common chart in node_modules', 'deployments/t/node_modules/_common/demo'],
  ['a deployment on it', 'deployments/t/node_modules/c'],
  ["a deployment in a deployment's charts/ (a sync target)", 'deployments/t/a/charts/y'],
  ['a deployment in a hidden folder', '.hidden/d'],
]
// <name>-values.yaml: a legacy deployment's values, read as values by its page.
const FILES = ['Chart.yaml', 'values.yaml', 'x-values.yaml', 'routing.yaml', 'cpu.yaml', 'alertmanagerconfig.yaml']
// Deployments the walk never finds: each is read as a deployment by its
// page, as a sync target (but the hidden one, which sync.yaml cannot name)
// and by check-deployment, whatever cell is over the limit.
const UNWALKED = ['deployments/t/node_modules/b', 'deployments/t/node_modules/c', 'deployments/t/a/charts/y', '.hidden/d']
const TARGETS = ['deployments/t/node_modules/b', 'deployments/t/node_modules/c', 'deployments/t/a/charts/y']
// Where the writer holds a file to Helm's 5 MiB though some reader reads it
// as values: inside a Template's folder, anything but its own Chart.yaml
// and values.yaml. Only a request that names such a folder as a deployment
// (`?folder=charts/demo/rules`, `charts/demo/x-values.yaml` as a legacy
// deployment of charts/demo, check-deployment charts/demo/rules) reads one
// as values; the Template reads them as what they are (a rules file named
// values.yaml, of any size Helm takes).
const IN_TEMPLATE = /^charts\/demo\/(?!(Chart|values)\.yaml$)/
// Where the writer holds a file to the values limit though no reader here
// reads it as values: no page opens a deployment in a hidden folder or at
// the repo's root, and nothing of the app writes there. check-deployment
// would, given the root as a deployment with a Chart.yaml of its own.
const STRICTER = ['values.yaml', 'x-values.yaml', '.hidden/values.yaml', '.hidden/x-values.yaml', '.hidden/d/x-values.yaml']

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
    // Where the walk does not look: made where the app makes deployments,
    // at the same depth (their file:// paths stay right), then moved.
    for (const d of ['deployments/t/nm/b', 'deployments/t/nm/c', 'deployments/t/q/charts/y', 'hid/d']) await must('/api/v2/folders/init', { folder: d, chart: 'demo' })
    const nmPlan = await fetch(`${at}/api/v2/folders/common/plan?${new URLSearchParams({ action: 'create', folder: 'deployments/t/nm', chart: 'demo' })}`).then(r => r.json())
    await must('/api/v2/folders/common', { action: 'create', folder: 'deployments/t/nm', chart: 'demo', expected: nmPlan.expected })
    const plan = await fetch(`${at}/api/v2/folders/common/plan?${new URLSearchParams({ action: 'create', folder: 'deployments/t', chart: 'demo' })}`).then(r => r.json())
    await must('/api/v2/folders/common', { action: 'create', folder: 'deployments/t', chart: 'demo', expected: plan.expected })
  } finally {
    await new Promise(r => server.close(r))
  }
  await fs.rename(path.join(base, 'deployments/t/nm'), path.join(base, 'deployments/t/node_modules'))
  await fs.rename(path.join(base, 'hid'), path.join(base, '.hidden'))
  await fs.mkdir(path.join(base, 'deployments/t/a/charts'), { recursive: true })
  await fs.rename(path.join(base, 'deployments/t/q/charts/y'), path.join(base, 'deployments/t/a/charts/y'))
  await fs.rm(path.join(base, 'deployments/t/q'), { recursive: true })
  if ((await fs.stat(path.join(base, 'deployments/t/node_modules/_common/demo/Chart.yaml')).catch(() => null)) === null) throw new Error('setup: no _common chart made in node_modules')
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
  await startPage()
}, 120_000)

afterAll(async () => {
  if (page) await new Promise(r => page.server.close(r))
  process.env = { ...saved }
  if (tmp) await fs.rm(tmp, { recursive: true, force: true })
})

// A deployment's page, for each root: the app of the routes, the repo named by a header.
let page
async function startPage() {
  const { default: deploymentsRouter } = await import('../../server/routes/deployments.js')
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => { req.gitopsDir = req.get('x-root'); next() })
  app.use('/api/v2/deployments', deploymentsRouter())
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
  page = { server, at: `http://127.0.0.1:${server.address().port}` }
}
const opened = (root, chart, name, folder) => fetch(`${page.at}/api/v2/deployments/${chart}/${name}${folder ? `?${new URLSearchParams({ folder })}` : ''}`, { headers: { 'x-root': root } })
  .then(async r => `${r.status} ${await r.text()}`)

const checkDeployment = (root, dir) => new Promise(resolve => {
  execFile(process.execPath, [path.join(WT, 'scripts/check-deployment.mjs'), '--repo', root, path.join(root, dir)],
    { env: { ...process.env, HELM_BIN: HELM }, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => resolve(`${err?.code ?? 0} ${stdout}${stderr}`))
})

// What every reader says of the repo, as one text. `rel`: the file over a
// limit, whose folder is asked for as a deployment.
async function readersSay(root, rel, { cli }) {
  const repo = openRepo(root)
  const said = []
  const charts = await collectChartChecks(root, { repo })
  const deps = await collectDeploymentChecks(root, { repo })
  said.push(charts.facts, charts.findings, deps.facts, deps.findings)
  said.push(await walk(openRepo(root), { hidden: true }))
  // check-repo's own reads besides Commit's (a deployment at the repo's
  // root); it stops at rendering, Helm being left out here.
  said.push(await checkRepo(root).then(r => r.problems, err => err.message))
  // Sync, for every target the app may be given (sync.yaml names no hidden folder).
  const dir = path.posix.dirname(rel)
  const hidden = dir.split('/').some(s => s.startsWith('.'))
  const targets = [...TARGETS, ...(dir === '.' || hidden || dir.startsWith('charts') ? [] : [dir])]
  said.push(await syncTargets(openRepo(root), { syncs: [{ source: 'deployments/t/a', targets }] }, 'deployments/t/a').then(r => r, err => err.message))
  // A deployment's page: the deployments the walk never finds, and the
  // folder of the file, as its own deployment and as a legacy one.
  for (const d of UNWALKED.filter(d => !d.startsWith('.'))) said.push(await opened(root, 'demo', path.posix.basename(d), d))
  if (dir !== '.' && !hidden) {
    said.push(await opened(root, 'demo', path.posix.basename(dir), dir))
    said.push(await opened(root, 'demo', 'x', dir))
  }
  // A flat deployment: deployments/<chart>/<name>-values.yaml.
  const flat = /^deployments\/([a-z0-9][a-z0-9_-]*)$/.exec(dir)
  if (flat) said.push(await opened(root, flat[1], 'x'))
  // check-deployment, given the folder, and a deployment the walk never
  // finds beside the file (its own, its `_common`'s).
  if (cli) {
    const near = UNWALKED.filter(d => rel.startsWith(`${path.posix.dirname(d)}/`))
    for (const d of new Set([...(dir === '.' ? [] : [dir]), ...near])) said.push(await checkDeployment(root, d))
  }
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
    // verbatimSymlinks: a `_common`'s links stay relative, in the copy.
    await fs.cp(base, root, { recursive: true, verbatimSymlinks: true })
    const text = await padded(rel, size)
    expect(Buffer.byteLength(text)).toBe(size)
    await put(root, rel, text)
    // check-deployment only at the values limit: over Helm's, every reader refuses the file anyway.
    const say = await readersSay(root, rel, { cli: size === LIMIT + 1 })
    await fs.rm(root, { recursive: true, force: true })
    if (say.includes(words) || (size === LIMIT + 1 && refusedAsValues.has(rel))) return size - 1
  }
  return null
}

// Without Helm check-deployment reads no values: the table would be short of a reader.
describe.skipIf(!HELM)('the write limit of each file is the limit of the readers that read it back', () => {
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
    const table = rows.map(r => `${r.kind.padEnd(56)} ${r.rel.padEnd(56)} writes ${String(r.writes).padStart(7)} reads ${String(r.reads ?? 'none').padStart(7)}`)
    console.log(table.join('\n'))
    // WRITE_LIMIT_TABLE=<file>: the table kept, to compare two runs.
    if (process.env.WRITE_LIMIT_TABLE) await fs.writeFile(process.env.WRITE_LIMIT_TABLE, `${table.join('\n')}\n`)
    // A file no reader refuses is held to the most AlertForge reads of any file.
    const differ = rows.filter(r => r.writes !== (r.reads ?? HELM_FILE_BYTES))
    const said = r => `${r.kind}: ${r.rel} writes ${r.writes}, read ${r.reads}`
    // Every cell agrees, but the two kinds above, each exactly as said there.
    expect(differ.filter(r => !IN_TEMPLATE.test(r.rel) && !STRICTER.includes(r.rel)).map(said)).toEqual([])
    expect(differ.filter(r => IN_TEMPLATE.test(r.rel)).map(said).sort())
      .toEqual(rows.filter(r => IN_TEMPLATE.test(r.rel) && /(^|\/)(Chart|values|x-values)\.yaml$/.test(r.rel) && r.reads === LIMIT && r.writes === HELM_FILE_BYTES).map(said).sort())
    expect(differ.filter(r => STRICTER.includes(r.rel)).map(said).sort())
      .toEqual(rows.filter(r => STRICTER.includes(r.rel) && r.writes === LIMIT && r.reads === null).map(said).sort())
    expect(rows.filter(r => STRICTER.includes(r.rel)).length).toBe(STRICTER.length)
  }, 900_000)
})
