// Which limit the writer holds a file to before writing it: the one the
// readers would refuse it by (values.yaml and Chart.yaml: MAX_VALUES_BYTES;
// every other file: Helm's 5 MiB), and the refusal it answers.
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

  it("any other file, and one of those names in a Template's rules/ or a templates/ folder: Helm's 5 MiB", () => {
    process.env.MAX_VALUES_BYTES = '4096'
    for (const rel of ['charts/demo/rules/values.yaml', 'charts/demo/templates/Chart.yaml', 'deployments/t/a/templates/values.yaml', 'charts/demo/rules/cpu.yaml', 'deployments/t/a/routing.yaml', 'charts/demo/values.schema.json']) {
      expect(readLimitOf(rel).bytes, rel).toBe(HELM_FILE_BYTES)
    }
  })

  it('follows CHARTS_DIR for the rules folder', () => {
    process.env.CHARTS_DIR = 'templates-here'
    expect(readLimitOf('templates-here/demo/rules/values.yaml').bytes).toBe(HELM_FILE_BYTES)
    expect(readLimitOf('charts/demo/rules/values.yaml').bytes).toBe(readLimitOf('deployments/a/values.yaml').bytes)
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
    expect(sizeRefusal([{ rel: 'a/values.yaml', text: '中中中' }])).toBe(null) // 9 bytes
    expect(sizeRefusal([{ rel: 'a/values.yaml', text: '中中中a' }])?.body.error).toMatch(/would be 10 bytes, larger than 9 bytes/)
    expect(sizeRefusal([{ rel: 'a/values.yaml', text: Buffer.alloc(10) }])?.status).toBe(400)
  })

  it("at Helm's maximum there is no MAX_VALUES_BYTES to raise", () => {
    process.env.MAX_VALUES_BYTES = String(HELM_FILE_BYTES)
    expect(sizeRefusal([{ rel: 'a/Chart.yaml', text: 'x'.repeat(HELM_FILE_BYTES + 1) }]).body.error).toMatch(/: nothing was saved\. Make it shorter$/)
  })

  it('removals, links and folders are not sized; the first file too large is named', () => {
    process.env.MAX_VALUES_BYTES = '4'
    expect(sizeRefusal([{ rel: 'a/values.yaml', text: null }, { rel: 'b/values.yaml', link: '../c' }, { rel: 'd', makeFolder: true }])).toBe(null)
    expect(sizeRefusal([{ rel: 'a/x.yaml', text: 'small' }, { rel: 'b/values.yaml', text: 'large' }, { rel: 'c/values.yaml', text: 'large' }]).body.file).toBe('b/values.yaml')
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
