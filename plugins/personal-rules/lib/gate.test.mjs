import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commandCwd, isAck, newMaintainerComments, postTarget, ruleBullets, validRecord } from './gate.mjs'

const git = (branch = 'feat', pr = '') => argv => {
  if (argv.includes('get-url')) return argv.at(-1) === 'upstream' ? { code: 0, stdout: 'git@github.com:octo-maintainer/proj.git' } : { code: 1, stdout: '' }
  if (argv.includes('--abbrev-ref')) return { code: 0, stdout: branch }
  if (argv[0] === 'gh' && argv[1] === 'pr' && argv[2] === 'list') return { code: 0, stdout: pr }
  return { code: 1, stdout: '' }
}

test('postTarget: gh pr forms', () => {
  assert.deepEqual(postTarget('gh pr create --title x', '/c', git()), { repo: 'octo-maintainer/proj', pr: null, kind: 'create' })
  assert.deepEqual(postTarget('gh pr comment 21 -R a/b --body x', '/c', git()), { repo: 'a/b', pr: '21', kind: 'pr' })
  assert.deepEqual(postTarget('gh pr edit 3 --body x', '/c', git()), { repo: 'octo-maintainer/proj', pr: '3', kind: 'pr' })
  assert.deepEqual(postTarget('gh pr review 4 --approve --repo a/b', '/c', git()), { repo: 'a/b', pr: '4', kind: 'pr' })
})
test('postTarget: issue comment, api write, push', () => {
  assert.deepEqual(postTarget('gh issue comment 9 -R a/b -b x', '/c', git()), { repo: 'a/b', pr: '9', kind: 'issue' })
  assert.deepEqual(postTarget('gh api repos/a/b/issues/5/comments -f body=x', '/c', git()), { repo: 'a/b', pr: '5', kind: 'api' })
  assert.equal(postTarget('gh api repos/a/b/issues/5/comments', '/c', git()), null)
  assert.deepEqual(postTarget('git push origin feat', '/c', git('feat', '12')), { repo: 'octo-maintainer/proj', pr: '12', kind: 'push' })
})
test('postTarget: a repo in a variable the command sets', () => {
  const issue = { repo: 'a/b', pr: '9', kind: 'issue' }
  assert.deepEqual(postTarget('R=a/b; gh issue comment 9 -R $R -b x', '/c', git()), issue)
  assert.deepEqual(postTarget('R=a/b; gh issue comment 9 -R ${R} -b x', '/c', git()), issue)
  assert.deepEqual(postTarget('R="a/b"; gh issue comment 9 -R $R -b x', '/c', git()), issue)
  assert.deepEqual(postTarget('S=/tmp/x\nR=a/b\nSHA=$(gh api repos/$R/git/ref/heads/f --jq .object.sha)\ngh api -X POST repos/$R/git/refs -f sha=$SHA\ngh issue comment 9 -R $R -F $S/c.md', '/c', git()), issue)
  assert.deepEqual(postTarget('R=$(cat f); gh issue comment 9 -R $R -b x', '/c', git()), { repo: 'octo-maintainer/proj', pr: '9', kind: 'issue' })
  assert.deepEqual(postTarget('R=octo-maintainer/proj; gh api repos/$R/issues/5/comments -f body=x', '/c', git()), { repo: 'octo-maintainer/proj', pr: '5', kind: 'api' })
})
test('postTarget: push without an open PR, and unrelated commands', () => {
  assert.equal(postTarget('git push', '/c', git('feat', '')), null)
  assert.equal(postTarget('ls -la', '/c', git()), null)
  assert.equal(postTarget('gh pr view 3', '/c', git()), null)
})

const bullets = ['a', 'b']
test('validRecord gaps', () => {
  const ok = { sha: 's1', reviewer_agent_id: 'x', verdicts: { 1: 'complies', 2: 'not-verified' } }
  assert.deepEqual(validRecord(ok, bullets, 's1'), [])
  assert.match(validRecord(ok, bullets, 's2')[0], /wrong sha/)
  assert.match(validRecord({ ...ok, verdicts: { 1: 'complies' } }, bullets, 's1')[0], /missing verdict for rule 2/)
  assert.match(validRecord({ ...ok, verdicts: { 1: 'violates', 2: 'complies' } }, bullets, 's1')[0], /rule 1 is violated/)
  assert.match(validRecord({ ...ok, verdicts: { 1: 'maybe', 2: 'complies' } }, bullets, 's1')[0], /not complies/)
  assert.match(validRecord({ ...ok, reviewer_agent_id: ' ' }, bullets, 's1')[0], /reviewer_agent_id/)
})
test('ruleBullets numbers dash lines of rules, parts and reference', () => {
  const d = mkdtempSync(join(tmpdir(), 'gate-'))
  writeFileSync(join(d, 'rules.md'), '- one\nnot a bullet\n- two\n')
  writeFileSync(join(d, 'rules.part2.md'), '- three\n')
  writeFileSync(join(d, 'reference.md'), '# ref\n- four\n')
  assert.deepEqual(ruleBullets(d), ['one', 'two', 'three', 'four'])
})
test('newMaintainerComments filters seen ids', () => {
  const run = argv => ({ code: 0, stdout: argv[3].includes('issues/') ? '1\thttps://u/1\n2\thttps://u/2\n' : '' })
  assert.deepEqual(newMaintainerComments('a/b', '5', 'm', [{ id: 'issue:1', added: 1 }], run), [{ id: 'issue:2', url: 'https://u/2' }])
  assert.deepEqual(newMaintainerComments('a/b', '5', 'm', [{ id: 'issue:1', added: 1 }, { id: 'issue:2', none: 'x' }], run), [])
})
test('ack: a bare ack is refused', () => {
  assert.equal(isAck({ id: 'issue:1' }), false)
  assert.equal(isAck('issue:1'), false)
})
test('ack: --added 2 passes', () => assert.equal(isAck({ id: 'issue:1', added: 2 }), true))
test('ack: --none with a reason passes', () => assert.equal(isAck({ id: 'issue:1', none: 'nothing new' }), true))
test('ack: --added 0 is refused', () => assert.equal(isAck({ id: 'issue:1', added: 0 }), false))

test('commandCwd: cd prefix, git -C, else session cwd', () => {
  assert.equal(commandCwd('cd /w/t && git push', '/s'), '/w/t')
  assert.equal(commandCwd("cd '/w/a b' && gh pr create", '/s'), '/w/a b')
  assert.equal(commandCwd('cd .worktrees/x && git push', '/s'), '/s/.worktrees/x')
  assert.equal(commandCwd('git -C /w/t push origin HEAD', '/s'), '/w/t')
  assert.equal(commandCwd('gh pr comment 21 --body x', '/s'), '/s')
})
