// The depth check every JSON body goes through before a route: it looks
// into maps and lists only, so a body of a million scalars (3 MiB of `0,`)
// is gone through without memory growing with it, and gives the same depth
// as counting every value did.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'child_process'
import path from 'path'
import { depthOf, BODY_MAX_DEPTH } from '../../server/http/body.js'

const WT = path.resolve(import.meta.dirname, '../..')

// How the depth was counted before: every value on the stack, scalars too.
function depthCountingEveryValue(v, max) {
  let deepest = 0
  const stack = [[v, 1]]
  while (stack.length) {
    const [x, d] = stack.pop()
    if (x === null || typeof x !== 'object') continue
    if (d > deepest) deepest = d
    if (deepest > max) return deepest
    for (const k in x) if (Object.hasOwn(x, k)) stack.push([x[k], d + 1])
  }
  return deepest
}

// A random JSON value, from a seed, nested up to `depth`.
function randomValue(next, depth) {
  const r = next()
  if (depth <= 0 || r < 0.35) return [0, '', 'x', null, true, false, 1.5, -3][Math.floor(next() * 8)]
  const n = Math.floor(next() * 5)
  if (r < 0.65) return Array.from({ length: n }, () => randomValue(next, depth - 1))
  return Object.fromEntries(Array.from({ length: n }, (_, i) => [i === 0 && next() < 0.2 ? '__proto__' : `k${i}`, randomValue(next, depth - 1)]))
}
function seeded(seed) {
  let s = seed >>> 0
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32 }
}
const chain = (n, leaf = 0) => { let v = leaf; for (let i = 0; i < n; i++) v = i % 2 ? [v] : { a: v }; return v }

describe('depthOf', () => {
  it('gives the depth counting every value gave: scalars, empty ones, chains, 2,000 random bodies', () => {
    const cases = [0, 'x', null, true, {}, [], [[]], { a: {} }, [0, [0, [0]]], { a: 1, b: { c: [1, { d: null }] } },
      chain(BODY_MAX_DEPTH - 1), chain(BODY_MAX_DEPTH), chain(BODY_MAX_DEPTH + 1), chain(BODY_MAX_DEPTH + 40), JSON.parse('{"__proto__":{"a":[[]]}}')]
    const next = seeded(228)
    for (let i = 0; i < 2000; i++) cases.push(randomValue(next, 1 + Math.floor(next() * 12)))
    for (const max of [3, 8, BODY_MAX_DEPTH]) {
      for (const v of cases) expect(depthOf(v, max), JSON.stringify(v)?.slice(0, 80)).toBe(depthCountingEveryValue(v, max))
    }
  })

  it('a very wide flat list or map is one or two levels; one deep branch among them is still found', () => {
    const wideList = new Array(200000).fill(0)
    const wideMap = Object.fromEntries(Array.from({ length: 50000 }, (_, i) => [`k${i}`, 'v']))
    expect(depthOf({ pad: wideList }, BODY_MAX_DEPTH)).toBe(2)
    expect(depthOf(wideMap, BODY_MAX_DEPTH)).toBe(1)
    wideList[123456] = chain(BODY_MAX_DEPTH + 5)
    wideMap.k49999 = chain(BODY_MAX_DEPTH + 5)
    expect(depthOf({ pad: wideList }, BODY_MAX_DEPTH)).toBe(depthCountingEveryValue({ pad: wideList }, BODY_MAX_DEPTH))
    expect(depthOf({ pad: wideList }, BODY_MAX_DEPTH)).toBeGreaterThan(BODY_MAX_DEPTH)
    expect(depthOf(wideMap, BODY_MAX_DEPTH)).toBeGreaterThan(BODY_MAX_DEPTH)
  })

  it('a body of 1.5 million zeroes (3 MiB) is checked without memory growing with it', () => {
    // In a process of its own, so its peak memory is the check's alone.
    const script = `
      const { depthOf } = await import(${JSON.stringify(path.join(WT, 'server/http/body.js'))})
      const body = { pad: new Array(1.5 * 1024 * 1024).fill(0) }
      globalThis.gc()
      const before = process.resourceUsage().maxRSS
      const depth = depthOf(body, 256)
      console.log(JSON.stringify({ depth, grewKiB: process.resourceUsage().maxRSS - before }))`
    const out = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], { encoding: 'utf-8' })
    expect(out.status, out.stderr).toBe(0)
    const { depth, grewKiB } = JSON.parse(out.stdout)
    expect(depth).toBe(2)
    // Counting every value grew it by about 200 MiB.
    expect(grewKiB).toBeLessThan(16 * 1024)
  })
})
