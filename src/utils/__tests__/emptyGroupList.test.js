// The check for an e-mail group with no members (`undisclosed-recipients:;`)
// reads the text once: the same answers as the regular expression it took
// the place of, in time that grows with the length, not its square.
import { describe, it, expect } from 'vitest'
import { performance } from 'node:perf_hooks'
import { isEmptyGroupList, EMAIL_FIELD_MAX } from '../routingSchema.js'

// The expression used before, kept here only to compare with.
const GROUP_NAME = '(?:"[^"]*"|[^:;,@"]*[^\\s:;,@"][^:;,@"]*)'
const BEFORE_RE = new RegExp(`^\\s*${GROUP_NAME}\\s*:\\s*;(?:\\s*,\\s*${GROUP_NAME}\\s*:\\s*;)*\\s*$`)
const before = v => typeof v === 'string' && v.length <= EMAIL_FIELD_MAX && BEFORE_RE.test(v)

function seeded(seed) {
  let s = seed >>> 0
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32 }
}
// The characters that matter to the check, and some that do not.
const ALPHABET = [':', ';', ',', '@', '"', ' ', '\t', '\n', '\u00a0', '\u3000', '\ufeff', 'a', 'Z', '0', '-', '.', '中', '😀', '\ud800', '\\', '{', '}', '<', '>']
const SPACES = ['', ' ', '  ', '\t', '\n', '\u00a0', '\u2003']
// Names that make a group, then (fewer) ones that do not.
const NAMES = ['undisclosed-recipients', 'team', 'a b', ' x ', '"quoted"', '"a, b: c; d@e"', '""', '中文', 'x😀', 'a\\b', 'Team-1.x', '"\n"']
const NOT_NAMES = ['"', '', ' ', '\u00a0', 'a@b', 'a"b']

function randomText(next, maxLen) {
  const n = Math.floor(next() * maxLen)
  let s = ''
  for (let i = 0; i < n; i++) s += ALPHABET[Math.floor(next() * ALPHABET.length)]
  return s
}
const pick = (next, list) => list[Math.floor(next() * list.length)]
// A list of groups, most of them well formed, each piece spaced at random.
function groupList(next) {
  // At most four: past that the expression compared with takes seconds
  // (seven groups and a broken end, 92 characters: 15 s).
  const groups = Array.from({ length: 1 + Math.floor(next() * 4) }, () => `${pick(next, SPACES)}${pick(next, next() < 0.95 ? NAMES : NOT_NAMES)}${pick(next, SPACES)}:${pick(next, SPACES)};${pick(next, SPACES)}`)
  return groups.join(next() < 0.95 ? ',' : pick(next, [';', ', ,', ' ', '']))
}
// One small change: a character put in, taken out or replaced.
function mutate(next, s) {
  const at = Math.floor(next() * (s.length + 1))
  const c = pick(next, ALPHABET)
  const r = next()
  if (r < 0.33) return s.slice(0, at) + c + s.slice(at)
  if (r < 0.66) return s.slice(0, at) + s.slice(at + 1)
  return s.slice(0, at) + c + s.slice(at + 1)
}

describe('isEmptyGroupList', () => {
  it('the cases the tests and the docs name', () => {
    for (const v of ['undisclosed-recipients:;', 'undisclosed-recipients: ;', ' a :; , b:;', '"x, y":;', '"":;', 'Team A:;']) expect(isEmptyGroupList(v), v).toBe(true)
    for (const v of ['', ' ', ':;', ' :;', 'a:', 'a;', 'a:;,', 'a:;b', 'a: b@c;', 'a@b:;', '"a:;', 'a:;;', 'db-team@example.com', 'a:;,,b:;', 5, null, undefined]) expect(isEmptyGroupList(v), String(v)).toBe(false)
    expect(isEmptyGroupList(`${'x'.repeat(EMAIL_FIELD_MAX - 2)}:;`)).toBe(true)
    expect(isEmptyGroupList(`${'x'.repeat(EMAIL_FIELD_MAX - 1)}:;`)).toBe(false) // one over the field's limit
  })

  it('gives the answer the regular expression gave, on 24,000 generated texts', () => {
    const next = seeded(229)
    const texts = []
    for (let i = 0; i < 8000; i++) texts.push(randomText(next, 300))
    for (let i = 0; i < 8000; i++) texts.push(groupList(next))
    for (let i = 0; i < 8000; i++) {
      let s = groupList(next)
      for (let k = Math.floor(next() * 4); k >= 0; k--) s = mutate(next, s)
      texts.push(s)
    }
    let taken = 0
    const differ = []
    for (const v of texts) {
      const want = before(v)
      if (want) taken++
      if (isEmptyGroupList(v) !== want) differ.push(v)
    }
    expect(differ.slice(0, 5).map(v => JSON.stringify(v))).toEqual([])
    // Both answers are well represented.
    expect(taken).toBeGreaterThan(5000)
    expect(texts.length - taken).toBeGreaterThan(5000)
  })

  it('10,000 characters of any shape are read in a few milliseconds', () => {
    const shapes = {
      digits: '1'.repeat(EMAIL_FIELD_MAX),
      letters: 'a'.repeat(EMAIL_FIELD_MAX),
      'letters and spaces': 'x '.repeat(EMAIL_FIELD_MAX / 2),
      quotes: '"'.repeat(EMAIL_FIELD_MAX),
      colons: ':'.repeat(EMAIL_FIELD_MAX),
      semicolons: ';'.repeat(EMAIL_FIELD_MAX),
      'an open quote': `"${'a'.repeat(EMAIL_FIELD_MAX - 1)}`,
      'groups, the last broken': `${'a:;,'.repeat(EMAIL_FIELD_MAX / 4 - 1)}a:;x`,
      'groups, all good': `${'ab:;,'.repeat(EMAIL_FIELD_MAX / 5 - 1)}ab:;`,
      mixed: 'a :";,@ 中'.repeat(EMAIL_FIELD_MAX / 10),
      spaces: ' '.repeat(EMAIL_FIELD_MAX - 2) + ':;',
    }
    for (const [shape, v] of Object.entries(shapes)) {
      expect(v.length, shape).toBeLessThanOrEqual(EMAIL_FIELD_MAX)
      // The fastest of five: a busy machine slows a run, never speeds it.
      let ms = Infinity
      for (let i = 0; i < 5; i++) { const t = performance.now(); isEmptyGroupList(v); ms = Math.min(ms, performance.now() - t) }
      expect(ms, shape).toBeLessThan(25)
    }
    expect(isEmptyGroupList(shapes['groups, all good'])).toBe(true)
  })

  it('many groups with spaces in their names and a broken end: the expression took time growing with each group, this does not', () => {
    // 'team a : ; , ' seven times and an x: 92 characters, 15 s for the
    // expression (each group tripled it or more); 769 times, 10,000.
    for (const n of [7, 769]) {
      const v = `${'team a : ; , '.repeat(n)}x`
      expect(v.length).toBeLessThanOrEqual(EMAIL_FIELD_MAX)
      let ms = Infinity
      for (let i = 0; i < 5; i++) { const t = performance.now(); expect(isEmptyGroupList(v)).toBe(false); ms = Math.min(ms, performance.now() - t) }
      expect(ms, `${n} groups`).toBeLessThan(25)
    }
  })
})
