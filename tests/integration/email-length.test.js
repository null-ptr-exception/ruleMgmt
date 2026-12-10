// A long e-mail address field is refused at once, by its length (2 MiB in
// `to` once held the whole server for about an hour), and many fields at the
// limit are checked at once too. Runs the real server.js: while one request
// is answered, the server answers the next.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'child_process'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { startServer } from '../helpers/startServer.js'
import { performance } from 'node:perf_hooks'

const MiB = 1024 * 1024
const CPU = 'group: cpu\ncolumns:\n  job: {type: string, required: true}\nrules:\n  - alert: CpuHigh\n    expr: cpu{job="${job}"} > 0.9\n    labels: {severity: critical}\n'
let tmp, root, server

async function api(method, p, body, ms = 120_000) {
  const t = performance.now()
  const res = await fetch(server.base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(ms) })
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* said by the test */ }
  return { status: res.status, data, text, ms: performance.now() - t }
}
const must = async (p) => { const r = await p; if (r.status !== 200) throw new Error(`setup: ${r.status} ${r.text.slice(0, 400)}`); return r }

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'email-length-'))
  root = path.join(tmp, 'gitops')
  await fs.mkdir(root, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: root })
  server = await startServer(tmp, { GITOPS_DIR: root })
  if (!server.up) throw new Error(`server.js did not start:\n${server.output()}`)
  await must(api('POST', '/api/v2/charts', { name: 'demo' }))
  await must(api('POST', '/api/v2/templates/demo/rules', { files: { 'cpu.yaml': CPU } }))
  await must(api('POST', '/api/v2/folders/init', { folder: 'deployments/t/a', chart: 'demo' }))
}, 60_000)

afterAll(async () => {
  await server?.stop()
  if (tmp) await fs.rm(tmp, { recursive: true, force: true })
})

const routingWith = to => ({ labels: { team: ['a'] }, configs: { m: { type: 'email', to } }, cells: [{ match: { team: 'a' }, configs: ['m'] }] })

describe('an e-mail address field of 2 MiB', () => {
  it("in a deployment's routing: 400 naming the field, answered in under 2 seconds, nothing written", async () => {
    const r = await api('PUT', '/api/v2/deployments/demo/a/routing?folder=deployments%2Ft%2Fa', { routing: routingWith('1'.repeat(2 * MiB)) }, 5_000)
    expect(r.status, r.text.slice(0, 300)).toBe(400)
    expect(r.text).toContain(`configs.m: to is ${2 * MiB} characters long — at most 10000`)
    expect(r.ms).toBeLessThan(2000)
    expect(await fs.stat(path.join(root, 'deployments/t/a/routing.yaml')).catch(() => null)).toBe(null)
  }, 30_000)

  it('in the shared configs: the same, and the server answers the next request', async () => {
    const r = await api('PUT', '/api/v2/routing/shared', { shared: { configs: { m: { type: 'email', to: '1'.repeat(2 * MiB) } } } }, 5_000)
    expect(r.status, r.text.slice(0, 300)).toBe(400)
    expect(r.text).toContain(`to is ${2 * MiB} characters long — at most 10000`)
    expect(r.ms).toBeLessThan(2000)
    expect((await api('GET', '/api/v2/charts', undefined, 5_000)).status).toBe(200)
  }, 30_000)

  it('9,999 characters with no address are still refused for that, as before', async () => {
    const r = await api('PUT', '/api/v2/deployments/demo/a/routing?folder=deployments%2Ft%2Fa', { routing: routingWith('1'.repeat(9999)) })
    expect(r.status).toBe(400)
    expect(r.text).toContain('configs.m: to must be an e-mail address, such as db-team@example.com')
  }, 30_000)
})

describe('many e-mail configs at the limit', () => {
  // Each `to` up to 10,000 characters is checked for a group with no
  // members: that check reads it once, so 200 of them (2 MB, inside the
  // request limit) are answered at once, and the server answers others
  // meanwhile. The regular expression it took the place of took 177 ms for
  // each, and seconds or hours for a short one with many groups.
  const many = to => ({
    labels: { team: ['a'] },
    configs: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`m${i}`, { type: 'email', to: to(i) }])),
    cells: [{ match: { team: 'a' }, configs: ['m0'] }],
  })

  it.each([
    ['10,000 digits each', () => '1'.repeat(10000), /configs\.m0: to must be an e-mail address/],
    ['10,000 characters of groups with a broken end each', () => `${'team a : ; , '.repeat(769)}x`, /configs\.m0: to must be an e-mail address/],
  ])('200 configs, %s: 400 in well under 2 s, and a request beside it is answered at once', async (_, to, said) => {
    const body = { routing: many(to) }
    expect(JSON.stringify(body).length).toBeLessThan(3 * MiB)
    const save = api('PUT', '/api/v2/deployments/demo/a/routing?folder=deployments%2Ft%2Fa', body, 10_000)
    // Sent while the save is being checked.
    await new Promise(r => setTimeout(r, 50))
    const beside = await api('GET', '/api/v2/charts', undefined, 10_000)
    const r = await save
    expect(r.status, r.text.slice(0, 300)).toBe(400)
    expect(r.text).toMatch(said)
    expect(r.ms).toBeLessThan(2000)
    expect(beside.status).toBe(200)
    expect(beside.ms).toBeLessThan(2000)
  }, 60_000)

  it('the same 200 configs in the shared library: 400 in well under 2 s', async () => {
    const r = await api('PUT', '/api/v2/routing/shared', { shared: { configs: many(() => `${'team a : ; , '.repeat(769)}x`).configs } }, 10_000)
    expect(r.status, r.text.slice(0, 300)).toBe(400)
    expect(r.ms).toBeLessThan(2000)
  }, 60_000)
})

