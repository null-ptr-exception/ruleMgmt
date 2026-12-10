// Which limit the writer holds a file to before writing it: the one the
// readers would refuse it by (values.yaml and Chart.yaml: MAX_VALUES_BYTES;
// every other file: Helm's 5 MiB), and the refusal it answers. A file is
// told by what it is (a chart's own, or a file below a Template's own
// folder), not by what its folders are called.
import { describe, it, expect, afterEach } from 'vitest'
import { Buffer } from 'node:buffer'
import { sizeRefusal, readLimitOf } from '../../../server/repo/write.js'
import { HELM_FILE_BYTES, raiseHint, shortSize } from '../../../server/repo/limits.js'

const saved = { ...process.env }
afterEach(() => { process.env = { ...saved } })

describe('readLimitOf', () => {
  it("a chart folder's values.yaml and Chart.yaml: MAX_VALUES_BYTES", () => {
    process.env.MAX_VALUES_BYTES = '4096'
    for (const rel of ['deployments/t/a/values.yaml', 'deployments/t/a/Chart.yaml', 'charts/demo/Chart.yaml', 'charts/demo/values.yaml', 'deployments/t/_common/demo/values.yaml']) {
      expect(readLimitOf(rel).bytes, rel).toBe(4096)
    }
  })

  it("any other file, and one of those names below a Template's own folder or in a chart's templates/ or charts/: Helm's 5 MiB", () => {
    process.env.MAX_VALUES_BYTES = '4096'
    const charts = new Set(['deployments/t/a'])
    for (const rel of ['charts/demo/rules/values.yaml', 'charts/demo/templates/Chart.yaml', 'charts/demo/templates/sub/values.yaml', 'charts/demo/charts/x/values.yaml',
      'deployments/t/a/templates/values.yaml', 'deployments/t/a/charts/values.yaml', 'charts/demo/rules/cpu.yaml', 'deployments/t/a/routing.yaml', 'charts/demo/values.schema.json']) {
      expect(readLimitOf(rel, { charts }).bytes, rel).toBe(HELM_FILE_BYTES)
    }
  })

  it('by what the file is, not by what a folder is called: a Template or a deployment named templates, rules or charts', () => {
    process.env.MAX_VALUES_BYTES = '4096'
    for (const rel of ['charts/templates/Chart.yaml', 'charts/templates/values.yaml', 'charts/rules/values.yaml', 'charts/charts/Chart.yaml',
      'deployments/t/templates/values.yaml', 'deployments/t/templates/Chart.yaml', 'deployments/rules/values.yaml', 'deployments/t/a/rules/values.yaml',
      // A templates/ folder whose parent holds no Chart.yaml is a folder like any other.
      'deployments/t/a/templates/values.yaml']) {
      expect(readLimitOf(rel).bytes, rel).toBe(4096)
    }
    // Below a Template named templates: its rules.
    expect(readLimitOf('charts/templates/rules/values.yaml').bytes).toBe(HELM_FILE_BYTES)
    expect(readLimitOf('charts/templates/templates/values.yaml').bytes).toBe(HELM_FILE_BYTES)
  })

  it("a command line tool's chart anywhere in the repo is a Template: its rules/ and templates/ are not its own", () => {
    process.env.MAX_VALUES_BYTES = '4096'
    const templates = ['other/demo']
    expect(readLimitOf('other/demo/rules/values.yaml', { templates }).bytes).toBe(HELM_FILE_BYTES)
    expect(readLimitOf('other/demo/templates/Chart.yaml', { templates }).bytes).toBe(HELM_FILE_BYTES)
    expect(readLimitOf('other/demo/values.yaml', { templates }).bytes).toBe(4096)
    expect(readLimitOf('other/demo/Chart.yaml', { templates }).bytes).toBe(4096)
    // The repo's own folder as the chart.
    expect(readLimitOf('rules/values.yaml', { templates: [''] }).bytes).toBe(HELM_FILE_BYTES)
    expect(readLimitOf('values.yaml', { templates: [''] }).bytes).toBe(4096)
    // Not given: a folder like any other.
    expect(readLimitOf('other/demo/rules/values.yaml').bytes).toBe(4096)
  })

  it('follows CHARTS_DIR for the rules folder', () => {
    process.env.CHARTS_DIR = 'templates-here'
    expect(readLimitOf('templates-here/demo/rules/values.yaml').bytes).toBe(HELM_FILE_BYTES)
    expect(readLimitOf('charts/demo/rules/values.yaml').bytes).toBe(readLimitOf('deployments/a/values.yaml').bytes)
  })
})

describe('sizeRefusal', () => {
  it("a chart's templates/ is told by a Chart.yaml beside it, on disk or written in the same save", async () => {
    process.env.MAX_VALUES_BYTES = '4'
    const big = { rel: 'deployments/t/a/templates/values.yaml', text: 'large' }
    expect((await sizeRefusal([big]))?.body.file).toBe(big.rel)
    expect(await sizeRefusal([{ rel: 'deployments/t/a/Chart.yaml', text: 'ok' }, big])).toBe(null)
    // Removed in the same save: no chart there.
    expect((await sizeRefusal([{ rel: 'deployments/t/a/Chart.yaml', text: null }, big]))?.body.file).toBe(big.rel)
  })

  it("exactly Helm's 5 MiB is written; one byte more is refused, naming the file, its size and the limit", async () => {
    expect(await sizeRefusal([{ rel: 'charts/demo/rules/cpu.yaml', text: 'x'.repeat(HELM_FILE_BYTES) }])).toBe(null)
    expect(await sizeRefusal([{ rel: 'charts/demo/rules/cpu.yaml', text: 'x'.repeat(HELM_FILE_BYTES + 1) }])).toEqual({ status: 400, body: {
      error: 'charts/demo/rules/cpu.yaml would be 5.0 MiB (5242881 bytes), larger than 5 MiB (5242880 bytes), the most Helm reads in a chart file: nothing was saved. Make what goes into it shorter',
      file: 'charts/demo/rules/cpu.yaml', tooLarge: true } })
  })

  it('counts bytes, not characters, of a text or a Buffer', async () => {
    process.env.MAX_VALUES_BYTES = '9'
    expect(await sizeRefusal([{ rel: 'a/values.yaml', text: '中中中' }])).toBe(null) // 9 bytes
    expect((await sizeRefusal([{ rel: 'a/values.yaml', text: '中中中a' }]))?.body.error).toMatch(/would be 10 bytes, larger than 9 bytes/)
    expect((await sizeRefusal([{ rel: 'a/values.yaml', text: Buffer.alloc(10) }]))?.status).toBe(400)
  })

  it("at Helm's maximum there is no MAX_VALUES_BYTES to raise", async () => {
    process.env.MAX_VALUES_BYTES = String(HELM_FILE_BYTES)
    expect((await sizeRefusal([{ rel: 'a/Chart.yaml', text: 'x'.repeat(HELM_FILE_BYTES + 1) }])).body.error).toMatch(/: nothing was saved\. Make it shorter$/)
  })

  it('removals, links and folders are not sized; the first file too large is named', async () => {
    process.env.MAX_VALUES_BYTES = '4'
    expect(await sizeRefusal([{ rel: 'a/values.yaml', text: null }, { rel: 'b/values.yaml', link: '../c' }, { rel: 'd', makeFolder: true }])).toBe(null)
    expect((await sizeRefusal([{ rel: 'a/x.yaml', text: 'small' }, { rel: 'b/values.yaml', text: 'large' }, { rel: 'c/values.yaml', text: 'large' }])).body.file).toBe('b/values.yaml')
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
