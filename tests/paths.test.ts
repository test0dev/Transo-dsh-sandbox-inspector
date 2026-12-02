import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { validateAllowedMountPath } from '../src/shared/paths.ts'

const MOUNTS = {
  user: '/data/user',
  shared: '/data/shared',
  lake: '/data/lake',
  skill_data: '/data/skills',
}

void describe('validateAllowedMountPath', () => {
  void it('accepts paths within any allowed mount root and normalizes duplicate slashes', () => {
    assert.equal(validateAllowedMountPath('/data/user', MOUNTS), '/data/user')
    assert.equal(validateAllowedMountPath('/data/user//sessions/s1/.jobs/j1.log', MOUNTS), '/data/user/sessions/s1/.jobs/j1.log')
    assert.equal(validateAllowedMountPath('/data/lake/ref.fa', MOUNTS), '/data/lake/ref.fa')
  })

  void it('rejects traversal, relative paths, backslashes, null bytes, and outside roots', () => {
    assert.throws(() => validateAllowedMountPath('/etc/passwd', MOUNTS), /超出允许访问/)
    assert.throws(() => validateAllowedMountPath('/data/user2/secret', MOUNTS), /超出允许访问/)
    assert.throws(() => validateAllowedMountPath('/data/user/../etc/passwd', MOUNTS), /\.\./)
    assert.throws(() => validateAllowedMountPath('data/user/a.txt', MOUNTS), /绝对 POSIX/)
    assert.throws(() => validateAllowedMountPath('/data/user\\a.txt', MOUNTS), /非法字符/)
    assert.throws(() => validateAllowedMountPath('/data/user/a\0b', MOUNTS), /非法字符/)
  })
})
