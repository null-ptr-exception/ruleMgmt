// An e-mail address field is held to EMAIL_FIELD_MAX characters before
// anything else is checked: the check of a group with no members was once a
// regular expression whose time grew with the square of the length (2 MiB
// took about an hour, the server answering no one meanwhile); it reads the
// text once now (emptyGroupList.test.js). Up to the limit, a value is
// judged as before.
import { describe, it, expect } from 'vitest'
import { performance } from 'node:perf_hooks'
import { configSchema, sharedConfigsSchema, schemaProblems, isEmptyGroupList, EMAIL_FIELD_MAX } from '../routingSchema.js'
import { generateRouting, checkSharedConfigs } from '../routingGenerator.js'

const MiB = 1024 * 1024
const email = fields => schemaProblems(configSchema, { type: 'email', to: 'a@example.com', ...fields })
const timed = fn => { const t = performance.now(); const out = fn(); return { out, ms: performance.now() - t } }

describe('the e-mail address fields are held to 10,000 characters', () => {
  it('is 10,000', () => expect(EMAIL_FIELD_MAX).toBe(10000))

  it('up to the limit, to is judged as before: no address in it is still refused for that', () => {
    expect(email({ to: '1'.repeat(9999) })).toEqual(['to must be an e-mail address, such as db-team@example.com'])
    expect(email({ to: '1'.repeat(10000) })).toEqual(['to must be an e-mail address, such as db-team@example.com'])
    // A long list of real addresses, and a group with no members, are taken.
    const list = Array.from({ length: 400 }, (_, i) => `team-${i}@example.com`).join(', ')
    expect(list.length).toBeLessThan(10000)
    expect(email({ to: list })).toEqual([])
    expect(email({ to: 'undisclosed-recipients:;' })).toEqual([])
    expect(isEmptyGroupList('undisclosed-recipients:;')).toBe(true)
  })

  it('one over is refused naming the field and its length; nothing else is said about it', () => {
    expect(email({ to: '1'.repeat(10001) })).toEqual(['to is 10001 characters long — at most 10000'])
    expect(email({ from: `${'f'.repeat(10001)}@example.com` })).toEqual(['from is 10013 characters long — at most 10000'])
    // Even a value that would also break another rule (a line break) is told by its length alone.
    expect(email({ to: `a@b\n${'x'.repeat(EMAIL_FIELD_MAX)}` })).toEqual([`to is ${EMAIL_FIELD_MAX + 4} characters long — at most 10000`])
  })

  it('counts as JavaScript does: 中 is one, an emoji two', () => {
    expect(email({ to: `${'中'.repeat(9988)}@example.com` })).toEqual([])
    expect(email({ to: `${'😀'.repeat(5000)}@example.com` })).toEqual(['to is 10012 characters long — at most 10000'])
  })

  it('2 MiB in to is refused in well under 2 seconds, in a deployment\'s routing and in the shared configs', () => {
    const long = '1'.repeat(2 * MiB)
    const routing = { labels: { team: ['a'] }, configs: { m: { type: 'email', to: long } }, cells: [{ match: { team: 'a' }, configs: ['m'] }] }
    const own = timed(() => generateRouting(routing, {}))
    expect(own.out.errors).toEqual([`configs.m: to is ${2 * MiB} characters long — at most 10000`])
    expect(own.ms).toBeLessThan(2000)
    const shared = timed(() => checkSharedConfigs({ configs: { m: { type: 'email', to: long } } }))
    expect(JSON.stringify(shared.out)).toContain(`to is ${2 * MiB} characters long — at most 10000`)
    expect(shared.ms).toBeLessThan(2000)
    expect(schemaProblems(sharedConfigsSchema, { configs: { m: { type: 'email', to: long } } })).toEqual([`configs.m: to is ${2 * MiB} characters long — at most 10000`])
    expect(timed(() => isEmptyGroupList(`${'x '.repeat(MiB)}:;`)).ms).toBeLessThan(2000)
  })
})
