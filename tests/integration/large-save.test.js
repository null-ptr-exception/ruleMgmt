// A save as large as the files AlertForge opens: the server takes a request
// body up to twice MAX_VALUES_BYTES and 1 MiB more (3 MiB by default), so a
// deployment with a large values file, a Template with many rules files or
// a long routing table can be saved, not only opened. This runs the real
// server.js (its body parser is what refused these), and Helm renders what
// was written.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'child_process'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { startServer } from '../helpers/startServer.js'
import { bodyLimitBytes, shortSize } from '../../server/repo/limits.js'

const HAS_HELM = (() => { try { execFileSync(process.env.HELM_BIN || 'helm', ['version'], { stdio: 'ignore' }); return true } catch { return false } })()
if (!HAS_HELM) console.log('large-save: helm not found, the saves are run but not rendered')
const IDENTITY = { GIT_AUTHOR_NAME: 'AlertForge', GIT_AUTHOR_EMAIL: 'alertforge@example.invalid', GIT_COMMITTER_NAME: 'AlertForge', GIT_COMMITTER_EMAIL: 'alertforge@example.invalid' }
const MiB = 1024 * 1024

// Eight ordinary columns, as a team writes them.
const COLUMNS = ['job', 'instance', 'namespace', 'cluster', 'env', 'team', 'threshold', 'for']
const CPU = [
  'group: cpu',
  'columns:',
  ...COLUMNS.map(c => `  ${c}: {type: string${c === 'job' ? ', required: true' : ''}}`),
  'rules:',
  '  - alert: CpuHigh',
  '    expr: cpu{job="${job}", instance="${instance}", namespace="${namespace}", cluster="${cluster}"} > ${threshold}',
  '    labels: {severity: critical, env: "${env}", team: "${team}"}',
  '',
].join('\n')
const row = i => ({
  job: `node-exporter-${i}`, instance: `10.12.${i % 250}.${i % 200}:9100`, namespace: `team-${i % 40}-prod`, cluster: `cluster-${i % 7}`,
  env: 'production', team: `team-${i % 40}`, threshold: '0.9', for: '5m',
})

let tmp, root, server
async function api(method, p, body, { raw } = {}) {
  const res = await fetch(server.base + p, { method, headers: { 'Content-Type': 'application/json' }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), signal: AbortSignal.timeout(120_000) })
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* said by the test */ }
  return { status: res.status, data, text, type: res.headers.get('content-type') }
}
const must = async (p, want = 200) => { const r = await p; if (r.status !== want) throw new Error(`setup: ${r.status} ${r.text.slice(0, 400)}`); return r }
const q = f => `?folder=${encodeURIComponent(f)}`
const dep = f => `/api/v2/deployments/demo/${path.basename(f)}${q(f)}`
const render = f => api('POST', `/api/v2/render/demo/${path.basename(f)}${q(f)}`, {})
const count = (text, re) => (text.match(re) || []).length

async function start(env = {}) {
  const s = await startServer(tmp, { GITOPS_DIR: root, ...IDENTITY, ...env })
  if (!s.up) throw new Error(`server.js did not start:\n${s.output()}`)
  return s
}

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'large-save-'))
  root = path.join(tmp, 'gitops')
  await fs.mkdir(root, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: root })
  server = await start({ MAX_VALUES_BYTES: undefined })
  await must(api('POST', '/api/v2/charts', { name: 'demo' }))
  await must(api('POST', '/api/v2/templates/demo/rules', { files: { 'cpu.yaml': CPU } }))
  await must(api('POST', '/api/v2/folders/init', { folder: 'deployments/t/big', chart: 'demo' }))
}, 60_000)

afterAll(async () => {
  await server?.stop()
  if (tmp) await fs.rm(tmp, { recursive: true, force: true })
})

describe('a large save', () => {
  it('a deployment of 1,750 rows of 8 columns (about 300 KB of JSON) is saved, written and rendered by Helm', async () => {
    const values = { cpu: Array.from({ length: 1750 }, (_, i) => row(i)) }
    const body = JSON.stringify({ values })
    expect(Buffer.byteLength(body)).toBeGreaterThan(280_000)
    const r = await api('POST', dep('deployments/t/big'), undefined, { raw: body })
    expect(r.status, r.text.slice(0, 400)).toBe(200)
    const written = await fs.readFile(path.join(root, 'deployments/t/big/values.yaml'), 'utf-8')
    expect(count(written, /job: node-exporter-/g)).toBe(1750)
    expect(written).toContain('job: node-exporter-1749')
    if (!HAS_HELM) return
    const out = await render('deployments/t/big')
    expect(out.status, out.text.slice(0, 400)).toBe(200)
    expect(out.data.ok, out.text.slice(0, 400)).toBe(true)
    expect(count(out.data.output, /- alert: CpuHigh/g)).toBe(1750)
    expect(out.data.output).toContain('node-exporter-1749')
  }, 120_000)

  it('the same values as the text of values.yaml are saved too', async () => {
    const text = `demo:\n  cpu:\n${Array.from({ length: 1750 }, (_, i) => `    - ${COLUMNS.map(c => `${c}: "${row(i)[c]}"`).join(', ').replace(/^/, '{ ')} }`).join('\n')}\n`
    expect(Buffer.byteLength(text)).toBeGreaterThan(250_000)
    const r = await api('POST', dep('deployments/t/big'), { values: text })
    expect(r.status, r.text.slice(0, 400)).toBe(200)
    expect(await fs.readFile(path.join(root, 'deployments/t/big/values.yaml'), 'utf-8')).toBe(text)
  }, 120_000)

  it('a Template whose rules files come to about 300 KB is saved and rendered by Helm', async () => {
    // 30 groups of 10 rules, each with a description of a runbook's length.
    const files = {}
    for (let g = 0; g < 30; g++) {
      const rules = Array.from({ length: 10 }, (_, k) => [
        `  - alert: G${g}Rule${k}`,
        `    expr: up{job="\${job}"} == ${k}`,
        '    labels: {severity: warning}',
        '    annotations:',
        `      description: "${`Rule ${k} of group ${g}: check the exporter, the scrape config and the network policy before paging. `.repeat(9)}"`,
      ].join('\n'))
      files[`g${g}.yaml`] = `group: g${g}\ncolumns:\n  job: {type: string, required: true}\nrules:\n${rules.join('\n')}\n`
    }
    files['cpu.yaml'] = CPU
    const body = JSON.stringify({ files, confirmBreaking: false })
    expect(Buffer.byteLength(body)).toBeGreaterThan(280_000)
    const r = await api('POST', '/api/v2/templates/demo/rules', undefined, { raw: body })
    expect(r.status, r.text.slice(0, 400)).toBe(200)
    expect(await fs.readFile(path.join(root, 'charts/demo/rules/g29.yaml'), 'utf-8')).toBe(files['g29.yaml'])
    await must(api('POST', '/api/v2/folders/init', { folder: 'deployments/t/many', chart: 'demo' }))
    const values = Object.fromEntries(Array.from({ length: 30 }, (_, g) => [`g${g}`, [{ job: `j${g}` }]]))
    await must(api('POST', dep('deployments/t/many'), { values }))
    if (!HAS_HELM) return
    const out = await render('deployments/t/many')
    expect(out.data.ok, out.text.slice(0, 400)).toBe(true)
    expect(count(out.data.output, /- alert: G\d+Rule\d+/g)).toBe(300)
  }, 120_000)

  it('a routing table of 2,000 teams (about 300 KB) is saved and its AlertmanagerConfig rendered by Helm', async () => {
    const teams = Array.from({ length: 2000 }, (_, i) => `team-${String(i).padStart(4, '0')}`)
    const routing = {
      labels: { team: teams },
      configs: Object.fromEntries(teams.map(t => [`${t}-email`, { type: 'email', to: `${t}-oncall@example.com` }])),
      cells: teams.map(t => ({ match: { team: t }, configs: [`${t}-email`], repeatInterval: '4h' })),
    }
    const body = JSON.stringify({ routing })
    expect(Buffer.byteLength(body)).toBeGreaterThan(250_000)
    const r = await api('PUT', `/api/v2/deployments/demo/big/routing${q('deployments/t/big')}`, undefined, { raw: body })
    expect(r.status, r.text.slice(0, 400)).toBe(200)
    const written = await fs.readFile(path.join(root, 'deployments/t/big/routing.yaml'), 'utf-8')
    expect(written).toContain('team-1999-oncall@example.com')
    if (!HAS_HELM) return
    const out = await render('deployments/t/big')
    expect(out.data.ok, out.text.slice(0, 400)).toBe(true)
    expect(out.data.output).toContain('kind: AlertmanagerConfig')
    expect(out.data.output).toContain('team-1999-oncall@example.com')
  }, 120_000)
})

describe('what is still refused', () => {
  it('a body over the limit is a 413 as JSON naming the limit in a readable size, no path', async () => {
    const limit = bodyLimitBytes({})
    expect(limit).toBe(3 * MiB)
    const r = await api('POST', dep('deployments/t/big'), undefined, { raw: JSON.stringify({ values: 'x'.repeat(limit) }) })
    expect(r.status).toBe(413)
    expect(r.type).toMatch(/^application\/json/)
    expect(r.data.error).toBe('The data sent is larger than 3 MiB, the most AlertForge takes in one request. Make it smaller, or raise MAX_VALUES_BYTES to allow more')
    expect(r.text).not.toContain(tmp)
  })

  it('a values text over MAX_VALUES_BYTES but under the body limit is refused naming the values limit, and nothing is written', async () => {
    const before = await fs.readFile(path.join(root, 'deployments/t/big/values.yaml'), 'utf-8')
    // 1 MiB and a little more of real rows.
    const lines = []
    for (let i = 0, size = 0; size <= MiB; i++) { const l = `    - { job: "node-exporter-${i}", instance: "10.0.0.${i % 250}:9100" }`; lines.push(l); size += l.length + 1 }
    const text = `demo:\n  cpu:\n${lines.join('\n')}\n`
    expect(Buffer.byteLength(text)).toBeGreaterThan(MiB)
    const r = await api('POST', dep('deployments/t/big'), { values: text })
    expect(r.status, r.text.slice(0, 400)).toBe(400)
    expect(r.data.problems).toHaveLength(1)
    expect(r.data.problems[0].code).toBe('yaml.cannot-read')
    expect(r.data.problems[0].message).toMatch(/^deployments\/t\/big\/values\.yaml: AlertForge cannot tell how Helm reads this: the file is 1\.0 MiB \(\d+ bytes\), larger than 1 MiB \(1048576 bytes\), the most AlertForge reads in a values file\. Write it shorter, or raise MAX_VALUES_BYTES to allow more$/)
    expect(await fs.readFile(path.join(root, 'deployments/t/big/values.yaml'), 'utf-8')).toBe(before)
  })
})

describe('the body limit follows MAX_VALUES_BYTES', () => {
  it.each([
    ['small (16 KiB)', String(16 * 1024), 2 * 16 * 1024 + MiB, true],
    ["at Helm's maximum (5 MiB)", String(5 * MiB), 11 * MiB, false],
    ['larger than Helm reads (clamped to 5 MiB)', String(50 * MiB), 11 * MiB, false],
    ['not a number (the default)', 'abc', 3 * MiB, true],
  ])('%s', async (_, setting, limit, raise) => {
    const s = await start({ MAX_VALUES_BYTES: setting })
    try {
      const file = path.join(root, 'deployments/t/big/values.yaml')
      const ask = (bytes) => fetch(`${s.base}${dep('deployments/t/big')}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: { cpu: [] }, pad: 'x'.repeat(bytes) }), signal: AbortSignal.timeout(60_000) })
      // What the body holds beside the padding (30 bytes): a body of exactly
      // the limit is taken and saved (the route reads values, not the
      // padding); one byte more is a 413 and changes nothing.
      const wrapper = Buffer.byteLength(JSON.stringify({ values: { cpu: [] }, pad: '' }))
      const at = await ask(limit - wrapper)
      expect(at.status).toBe(200)
      expect(await at.json()).toEqual({ ok: true, version: expect.stringMatching(/^[0-9a-f]{20}$/) })
      expect(await fs.readFile(file, 'utf-8')).toBe('demo:\n  cpu: []\n')
      const over = await ask(limit - wrapper + 1)
      expect(over.status).toBe(413)
      const { error } = await over.json()
      expect(error).toBe(`The data sent is larger than ${shortSize(limit)}, the most AlertForge takes in one request. Make it smaller${raise ? ', or raise MAX_VALUES_BYTES to allow more' : ''}`)
      expect(await fs.readFile(file, 'utf-8')).toBe('demo:\n  cpu: []\n')
    } finally {
      await s.stop()
    }
  }, 60_000)
})
