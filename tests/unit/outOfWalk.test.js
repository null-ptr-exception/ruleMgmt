// outOfWalk says why the walk never looks into a folder as a noun phrase
// ("a link", "the Templates folder"): its callers put it in their own
// sentence ("<at> is <why>, which AlertForge does not look into").
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs/promises'
import path from 'path'
import os from 'os'
import { outOfWalk } from '../../server/repo/walk.js'
import { openRepo } from '../../server/repo/openRepo.js'

let dir
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'out-of-walk-'))
  await fs.mkdir(path.join(dir, 'deployments/s/a'), { recursive: true })
  await fs.symlink('s', path.join(dir, 'deployments/t'))
})
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }) })

describe('outOfWalk', () => {
  it('a link on the way is "a link", with no clause of its own', async () => {
    const out = await outOfWalk(openRepo(dir), 'deployments/t/a')
    expect(out).toEqual({ at: 'deployments/t', why: 'a link' })
    // As newDeploymentProblem puts it: one "which" clause.
    expect(`${out.at} is ${out.why}, which AlertForge does not look into`).toBe('deployments/t is a link, which AlertForge does not look into')
  })

  it('a folder the walk looks into, through no link, is null', async () => {
    expect(await outOfWalk(openRepo(dir), 'deployments/s/a')).toBeNull()
  })
})
