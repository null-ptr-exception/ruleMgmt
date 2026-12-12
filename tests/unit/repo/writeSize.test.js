// Which limit the writer holds a file to before writing it: the one the
// readers would refuse it by (a Chart.yaml or values file any reader may
// read as a deployment's or a Template's own: MAX_VALUES_BYTES; every other
// file: Helm's 5 MiB), and the refusal it answers. A file is told by its
// name and whether it is in a Template's folder, not by what the folder
// around it is today: sync, a deployment's page and check-deployment read
// a folder as a deployment without asking the walk.
import { describe, it, expect, afterEach } from 'vitest'
import { Buffer } from 'node:buffer'
import { sizeRefusal, readLimitOf } from '../../../server/repo/write.js'
import { HELM_FILE_BYTES, raiseHint, shortSize } from '../../../server/repo/limits.js'

const saved = { ...process.env }
afterEach(() => { process.env = { ...saved } })

const limitOf = (rel, opts) => readLimitOf(rel, opts).bytes

describe('readLimitOf', () => {
  it("a Chart.yaml, values.yaml or <name>-values.yaml outside a Template's folder, wherever it is: MAX_VALUES_BYTES", () => {
    process.env.MAX_VALUES_BYTES = '4096'
    for (const rel of ['deployments/t/a/values.yaml', 'deployments/t/a/Chart.yaml', 'deployments/t/_common/demo/values.yaml', 'deployments/demo/prod-values.yaml',
      'deployments/t/a/old-values.yaml', 'values.yaml', 'Chart.yaml', 'deployments/t/values.yaml',
      // Folders the walk does not look into: sync, a deployment's page and check-deployment still read them as a deployment's.
      'deployments/t/node_modules/b/Chart.yaml', 'node_modules/x/values.yaml', '.hidden/d/Chart.yaml', 'deployments/t/a/charts/y/Chart.yaml',
      'deployments/t/a/templates/values.yaml', 'deployments/t/a/charts/values.yaml', '_shared/values.yaml', 'charts/values.yaml', 'charts/Chart.yaml']) {
      expect(limitOf(rel), rel).toBe(4096)
    }
  })

  it("a Template's own Chart.yaml and values.yaml: MAX_VALUES_BYTES, whatever the Template is called", () => {
    process.env.MAX_VALUES_BYTES = '4096'
    for (const rel of ['charts/demo/Chart.yaml', 'charts/demo/values.yaml', 'charts/templates/Chart.yaml', 'charts/templates/values.yaml', 'charts/rules/values.yaml', 'charts/charts/Chart.yaml']) {
      expect(limitOf(rel), rel).toBe(4096)
    }
  })

  it("anything else in a Template's folder, and any other file anywhere: Helm's 5 MiB", () => {
    process.env.MAX_VALUES_BYTES = '4096'
    for (const rel of ['charts/demo/rules/values.yaml', 'charts/demo/templates/Chart.yaml', 'charts/demo/templates/sub/values.yaml', 'charts/demo/charts/x/values.yaml',
      'charts/demo/templates/x-values.yaml', 'charts/templates/rules/values.yaml', 'charts/templates/templates/values.yaml', 'charts/demo/rules/cpu.yaml',
      'deployments/t/a/routing.yaml', 'charts/demo/values.schema.json', 'node_modules/x/cpu.yaml', 'deployments/t/a/values.yml']) {
      expect(limitOf(rel), rel).toBe(HELM_FILE_BYTES)
    }
  })

  it("a command line tool's chart anywhere in the repo is a Template: a rules file in it is one", () => {
    process.env.MAX_VALUES_BYTES = '4096'
    const templates = ['other/demo']
    expect(limitOf('other/demo/rules/values.yaml', { templates })).toBe(HELM_FILE_BYTES)
    expect(limitOf('other/demo/templates/Chart.yaml', { templates })).toBe(HELM_FILE_BYTES)
    expect(limitOf('other/demo/values.yaml', { templates })).toBe(4096)
    expect(limitOf('other/demo/Chart.yaml', { templates })).toBe(4096)
    // Beside it, no Template's.
    expect(limitOf('other/demo2/rules/values.yaml', { templates })).toBe(4096)
    // The repo's own folder as the chart.
    expect(limitOf('rules/values.yaml', { templates: [''] })).toBe(HELM_FILE_BYTES)
    expect(limitOf('values.yaml', { templates: [''] })).toBe(4096)
  })

  it('follows CHARTS_DIR for the Templates folder', () => {
    process.env.MAX_VALUES_BYTES = '4096'
    process.env.CHARTS_DIR = 'templates-here'
    expect(limitOf('templates-here/demo/rules/values.yaml')).toBe(HELM_FILE_BYTES)
    expect(limitOf('templates-here/demo/values.yaml')).toBe(4096)
    expect(limitOf('charts/demo/rules/values.yaml')).toBe(4096)
  })
})

describe('sizeRefusal', () => {
  it("exactly Helm's 5 MiB is written; one byte more is refused, naming the file, its size and the limit", () => {
    expect(sizeRefusal([{ rel: 'charts/demo/rules/cpu.yaml', text: 'x'.repeat(HELM_FILE_BYTES) }])).toBe(null)
    expect(sizeRefusal([{ rel: 'charts/demo/rules/cpu.yaml', text: 'x'.repeat(HELM_FILE_BYTES + 1) }])).toEqual({ status: 400, body: {
      error: 'charts/demo/rules/cpu.yaml would be 5.0 MiB (5242881 bytes), larger than 5 MiB (5242880 bytes), the most Helm reads in a chart file: nothing was saved. Make what goes into it shorter',
      file: 'charts/demo/rules/cpu.yaml', tooLarge: true } })
  })

  it('counts bytes, not characters, of a text or a Buffer', () => {
    process.env.MAX_VALUES_BYTES = '9'
    expect(sizeRefusal([{ rel: 'a/Chart.yaml', text: '中中中' }])).toBe(null) // 9 bytes
    expect(sizeRefusal([{ rel: 'a/Chart.yaml', text: '中中中a' }])?.body.error).toMatch(/would be 10 bytes, larger than 9 bytes/)
    expect(sizeRefusal([{ rel: 'a/Chart.yaml', text: Buffer.alloc(10) }])?.status).toBe(400)
  })

  it("at Helm's maximum there is no MAX_VALUES_BYTES to raise", () => {
    process.env.MAX_VALUES_BYTES = String(HELM_FILE_BYTES)
    expect(sizeRefusal([{ rel: 'a/Chart.yaml', text: 'x'.repeat(HELM_FILE_BYTES + 1) }]).body.error).toMatch(/: nothing was saved\. Make it shorter$/)
  })

  it('removals, links and folders are not sized; the first file too large is named', () => {
    process.env.MAX_VALUES_BYTES = '4'
    expect(sizeRefusal([{ rel: 'a/values.yaml', text: null }, { rel: 'b/values.yaml', link: '../c' }, { rel: 'd', makeFolder: true }])).toBe(null)
    expect(sizeRefusal([{ rel: 'a/x.yaml', text: 'small' }, { rel: 'b/Chart.yaml', text: 'large' }, { rel: 'c/Chart.yaml', text: 'large' }]).body.file).toBe('b/Chart.yaml')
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
