// Which limit the writer holds a file to before writing it: the one the
// readers would refuse it by (a values.yaml or Chart.yaml the loader reads
// as one: MAX_VALUES_BYTES; every other file: Helm's 5 MiB), and the
// refusal it answers. A file is told by what the loader takes it for — a
// Template's own, or one in a folder the walk looks into — not by what its
// folders are called.
import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { Buffer } from 'node:buffer'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { sizeRefusal, readLimitOf } from '../../../server/repo/write.js'
import { openRepo } from '../../../server/repo/openRepo.js'
import { HELM_FILE_BYTES, raiseHint, shortSize } from '../../../server/repo/limits.js'

const saved = { ...process.env }
let root
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'write-size-')) })
afterEach(async () => {
  process.env = { ...saved }
  await fs.rm(root, { recursive: true, force: true })
})

const DEPLOYMENT_CHART = 'apiVersion: v2\nname: a\nversion: 0.1.0\ndependencies:\n  - name: demo\n    version: 0.1.0\n    repository: file://../../../charts/demo\n'
const PLAIN_CHART = 'apiVersion: v2\nname: parent\nversion: 0.1.0\n'
async function put(files) {
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), text)
  }
}
const limitOf = (rel, opts) => readLimitOf(openRepo(root), rel, opts).then(l => l.bytes)

describe('readLimitOf', () => {
  it("a chart folder's values.yaml and Chart.yaml: MAX_VALUES_BYTES", async () => {
    process.env.MAX_VALUES_BYTES = '4096'
    await put({ 'deployments/t/a/Chart.yaml': DEPLOYMENT_CHART, 'deployments/t/a/values.yaml': 'demo: {}\n', 'deployments/t/_common/demo/Chart.yaml': PLAIN_CHART })
    for (const rel of ['deployments/t/a/values.yaml', 'deployments/t/a/Chart.yaml', 'charts/demo/Chart.yaml', 'charts/demo/values.yaml', 'deployments/t/_common/demo/values.yaml']) {
      expect(await limitOf(rel), rel).toBe(4096)
    }
  })

  it("any other file, and one of those names below a Template's own folder or in a deployment's templates/ or charts/: Helm's 5 MiB", async () => {
    process.env.MAX_VALUES_BYTES = '4096'
    await put({ 'deployments/t/a/Chart.yaml': DEPLOYMENT_CHART, 'deployments/t/a/values.yaml': 'demo: {}\n' })
    for (const rel of ['charts/demo/rules/values.yaml', 'charts/demo/templates/Chart.yaml', 'charts/demo/templates/sub/values.yaml', 'charts/demo/charts/x/values.yaml',
      'deployments/t/a/templates/values.yaml', 'deployments/t/a/charts/values.yaml', 'deployments/t/a/charts/x/Chart.yaml', 'charts/demo/rules/cpu.yaml', 'deployments/t/a/routing.yaml', 'charts/demo/values.schema.json',
      'node_modules/x/Chart.yaml']) {
      expect(await limitOf(rel), rel).toBe(HELM_FILE_BYTES)
    }
  })

  it('a folder with a Chart.yaml naming no Template is no chart: its charts/ and templates/ are walked into, and read as the walk reads them', async () => {
    process.env.MAX_VALUES_BYTES = '4096'
    await put({ 'deployments/t/parent/Chart.yaml': PLAIN_CHART, 'deployments/t/parent/charts/Chart.yaml': PLAIN_CHART })
    for (const rel of ['deployments/t/parent/charts/Chart.yaml', 'deployments/t/parent/charts/values.yaml', 'deployments/t/parent/templates/Chart.yaml', 'deployments/t/parent/charts/d/Chart.yaml']) {
      expect(await limitOf(rel), rel).toBe(4096)
    }
    // A values.yaml in a folder with no Chart.yaml: the walk does not read it.
    expect(await limitOf('deployments/t/parent/templates/values.yaml')).toBe(HELM_FILE_BYTES)
  })

  it('by what the file is, not by what a folder is called: a Template or a deployment named templates, rules or charts', async () => {
    process.env.MAX_VALUES_BYTES = '4096'
    await put({ 'deployments/t/templates/Chart.yaml': DEPLOYMENT_CHART, 'deployments/rules/Chart.yaml': DEPLOYMENT_CHART, 'deployments/t/a/rules/Chart.yaml': DEPLOYMENT_CHART, 'deployments/t/charts/Chart.yaml': DEPLOYMENT_CHART })
    for (const rel of ['charts/templates/Chart.yaml', 'charts/templates/values.yaml', 'charts/rules/values.yaml', 'charts/charts/Chart.yaml',
      'deployments/t/templates/values.yaml', 'deployments/t/templates/Chart.yaml', 'deployments/rules/values.yaml', 'deployments/t/a/rules/values.yaml',
      'deployments/t/charts/values.yaml', 'deployments/t/a/templates/Chart.yaml']) {
      expect(await limitOf(rel), rel).toBe(4096)
    }
    // Below a Template named templates: its rules.
    expect(await limitOf('charts/templates/rules/values.yaml')).toBe(HELM_FILE_BYTES)
    expect(await limitOf('charts/templates/templates/values.yaml')).toBe(HELM_FILE_BYTES)
  })

  it("a command line tool's chart anywhere in the repo is a Template: a rules file in it is one", async () => {
    process.env.MAX_VALUES_BYTES = '4096'
    await put({ 'other/demo/Chart.yaml': PLAIN_CHART })
    const templates = ['other/demo']
    expect(await limitOf('other/demo/rules/values.yaml', { templates })).toBe(HELM_FILE_BYTES)
    expect(await limitOf('other/demo/values.yaml', { templates })).toBe(4096)
    expect(await limitOf('other/demo/Chart.yaml', { templates })).toBe(4096)
    // The walk looks into other/demo/templates (other/demo names no Template), and reads a Chart.yaml there.
    expect(await limitOf('other/demo/templates/Chart.yaml', { templates })).toBe(4096)
    // The repo's own folder as the chart.
    expect(await limitOf('rules/values.yaml', { templates: [''] })).toBe(HELM_FILE_BYTES)
    expect(await limitOf('values.yaml', { templates: [''] })).toBe(4096)
  })

  it('follows CHARTS_DIR for the rules folder', async () => {
    process.env.CHARTS_DIR = 'templates-here'
    expect(await limitOf('templates-here/demo/rules/values.yaml')).toBe(HELM_FILE_BYTES)
    await put({ 'charts/demo/Chart.yaml': PLAIN_CHART })
    expect(await limitOf('charts/demo/Chart.yaml')).toBe(await limitOf('deployments/a/Chart.yaml'))
  })
})

describe('sizeRefusal', () => {
  it("a deployment's charts/ is told by its Chart.yaml as the walk tells it, on disk or written in the same save", async () => {
    process.env.MAX_VALUES_BYTES = '4'
    const big = { rel: 'deployments/t/a/charts/values.yaml', text: 'large' }
    await put({ 'deployments/t/a/values.yaml': 'demo: {}\n' })
    // No Chart.yaml: a folder like any other, and a Chart.yaml-less folder's values.yaml is not read.
    expect(await sizeRefusal([big], { root })).toBe(null)
    process.env.MAX_VALUES_BYTES = '4096'
    // Its Chart.yaml written in the same save, naming a Template: a deployment's own charts/.
    const bigger = { rel: 'deployments/t/a/charts/Chart.yaml', text: 'x'.repeat(5000) }
    expect(await sizeRefusal([{ rel: 'deployments/t/a/Chart.yaml', text: DEPLOYMENT_CHART }, bigger], { root })).toBe(null)
    // Naming no Template: the walk reads that Chart.yaml.
    expect((await sizeRefusal([{ rel: 'deployments/t/a/Chart.yaml', text: PLAIN_CHART }, bigger], { root }))?.body.file).toBe(bigger.rel)
    // On disk a deployment, its Template taken out in the same save: the same.
    await put({ 'deployments/t/a/Chart.yaml': DEPLOYMENT_CHART })
    expect(await sizeRefusal([bigger], { root })).toBe(null)
    expect((await sizeRefusal([{ rel: 'deployments/t/a/Chart.yaml', text: PLAIN_CHART }, bigger], { root }))?.body.file).toBe(bigger.rel)
    // Removed in the same save: no chart there.
    expect((await sizeRefusal([{ rel: 'deployments/t/a/Chart.yaml', text: null }, bigger], { root }))?.body.file).toBe(bigger.rel)
  })

  it('the layout of a folder whose Chart.yaml names no Template: its charts/Chart.yaml and charts/values.yaml are refused like any other folder\'s', async () => {
    process.env.MAX_VALUES_BYTES = String(1024 * 1024)
    await put({ 'deployments/t/parent/Chart.yaml': PLAIN_CHART })
    const text = 'x'.repeat(2 * 1024 * 1024)
    for (const rel of ['deployments/t/parent/charts/Chart.yaml', 'deployments/t/other/Chart.yaml']) {
      expect((await sizeRefusal([{ rel, text }], { root }))?.body.file, rel).toBe(rel)
    }
    expect((await sizeRefusal([{ rel: 'deployments/t/parent/charts/Chart.yaml', text: PLAIN_CHART }, { rel: 'deployments/t/parent/charts/values.yaml', text }], { root }))?.body.file)
      .toBe('deployments/t/parent/charts/values.yaml')
  })

  it("exactly Helm's 5 MiB is written; one byte more is refused, naming the file, its size and the limit", async () => {
    expect(await sizeRefusal([{ rel: 'charts/demo/rules/cpu.yaml', text: 'x'.repeat(HELM_FILE_BYTES) }], { root })).toBe(null)
    expect(await sizeRefusal([{ rel: 'charts/demo/rules/cpu.yaml', text: 'x'.repeat(HELM_FILE_BYTES + 1) }], { root })).toEqual({ status: 400, body: {
      error: 'charts/demo/rules/cpu.yaml would be 5.0 MiB (5242881 bytes), larger than 5 MiB (5242880 bytes), the most Helm reads in a chart file: nothing was saved. Make what goes into it shorter',
      file: 'charts/demo/rules/cpu.yaml', tooLarge: true } })
  })

  it('counts bytes, not characters, of a text or a Buffer', async () => {
    process.env.MAX_VALUES_BYTES = '9'
    expect(await sizeRefusal([{ rel: 'a/Chart.yaml', text: '中中中' }], { root })).toBe(null) // 9 bytes
    expect((await sizeRefusal([{ rel: 'a/Chart.yaml', text: '中中中a' }], { root }))?.body.error).toMatch(/would be 10 bytes, larger than 9 bytes/)
    expect((await sizeRefusal([{ rel: 'a/Chart.yaml', text: Buffer.alloc(10) }], { root }))?.status).toBe(400)
  })

  it("at Helm's maximum there is no MAX_VALUES_BYTES to raise", async () => {
    process.env.MAX_VALUES_BYTES = String(HELM_FILE_BYTES)
    expect((await sizeRefusal([{ rel: 'a/Chart.yaml', text: 'x'.repeat(HELM_FILE_BYTES + 1) }], { root })).body.error).toMatch(/: nothing was saved\. Make it shorter$/)
  })

  it('removals, links and folders are not sized; the first file too large is named', async () => {
    process.env.MAX_VALUES_BYTES = '4'
    expect(await sizeRefusal([{ rel: 'a/values.yaml', text: null }, { rel: 'b/values.yaml', link: '../c' }, { rel: 'd', makeFolder: true }], { root })).toBe(null)
    expect((await sizeRefusal([{ rel: 'a/x.yaml', text: 'small' }, { rel: 'b/Chart.yaml', text: 'large' }, { rel: 'c/Chart.yaml', text: 'large' }], { root })).body.file).toBe('b/Chart.yaml')
  })
})

describe('the size words', () => {
  it('a short size, and the hint to raise MAX_VALUES_BYTES only under Helm\'s', () => {
    expect(shortSize(3145728)).toBe('3 MiB')
    expect(shortSize(1081344)).toBe('1.0 MiB')
    expect(shortSize(38000)).toBe('37.1 KiB')
    expect(shortSize(500)).toBe('500 bytes')
    expect(raiseHint(1048576)).toBe(', or raise MAX_VALUES_BYTES to allow more')
    expect(raiseHint(HELM_FILE_BYTES)).toBe('')
  })
})
