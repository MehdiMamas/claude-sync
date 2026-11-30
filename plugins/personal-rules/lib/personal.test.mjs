import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addRule, buildContext, editRule, findProjectDir, listRules, localRuleFiles, parseRemote, personalDir, SPLIT_AT } from './personal.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const hook = join(here, '..', 'hooks', 'session-start.mjs')
const tmp = () => mkdtempSync(join(tmpdir(), 'pr-'))
const repoWith = remote => {
  const d = tmp()
  execFileSync('git', ['init', '-q', d])
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: d })

  return d
}
const fakeEnv = (dir, cache = tmp()) => ({ ...process.env, CLAUDE_SYNC_PERSONAL_DIR: dir, CLAUDE_PERSONAL_RULES_CACHE_DIR: cache })
const runHook = (cwd, env) => spawnSync('node', [hook], { input: JSON.stringify({ cwd }), env, encoding: 'utf8' })

test('parseRemote handles https, ssh and non-github', () => {
  assert.deepEqual(parseRemote('https://github.com/o/n.git'), { owner: 'o', name: 'n' })
  assert.deepEqual(parseRemote('git@github.com:o/n.git'), { owner: 'o', name: 'n' })
  assert.deepEqual(parseRemote('https://github.com/o/n'), { owner: 'o', name: 'n' })
  assert.equal(parseRemote('https://gitlab.com/o/n.git'), null)
})

test('CLAUDE_SYNC_PERSONAL_DIR overrides the default', () => {
  assert.equal(personalDir({ CLAUDE_SYNC_PERSONAL_DIR: '/x/y' }), '/x/y')
  assert.match(personalDir({}), /\.claude[/\\]personal-state$/)
})

test('id prefix finds a project folder after a rename', () => {
  const dir = tmp()
  mkdirSync(join(dir, 'projects', '42-o__oldname'), { recursive: true })
  assert.equal(findProjectDir(dir, { repoId: '42' }, { owner: 'o', name: 'newname' }), join(dir, 'projects', '42-o__oldname'))
  assert.equal(findProjectDir(dir, null, { owner: 'o', name: 'newname' }), null)
  assert.equal(findProjectDir(dir, null, { owner: 'O', name: 'OldName' }), join(dir, 'projects', '42-o__oldname'))
})

test('renamed repo still loads its rules via cached ids', () => {
  const dir = tmp()
  mkdirSync(join(dir, 'projects', '42-o__oldname'), { recursive: true })
  writeFileSync(join(dir, 'projects', '42-o__oldname', 'rules.md'), '- be brief\n')
  const repo = repoWith('https://github.com/o/newname.git')
  const out = buildContext(repo, { env: fakeEnv(dir), gh: () => ({ repoId: '42', ownerId: '7' }) })
  assert.match(out, /be brief/)
  assert.match(out, /o\/newname/)
})

test('owner rules load together with project rules', () => {
  const dir = tmp()
  mkdirSync(join(dir, 'projects', '5-o__n'), { recursive: true })
  mkdirSync(join(dir, 'owners'), { recursive: true })
  writeFileSync(join(dir, 'projects', '5-o__n', 'rules.md'), '- project rule\n')
  writeFileSync(join(dir, 'owners', '7-o.md'), '- owner rule\n')
  const out = buildContext(repoWith('git@github.com:o/n.git'), { env: fakeEnv(dir), gh: () => null })
  assert.match(out, /project rule/)
  assert.match(out, /owner rule/)
})

test('hook prints nothing when nothing matches, offline, or no remote', () => {
  const dir = tmp()
  mkdirSync(join(dir, 'owners'), { recursive: true })
  writeFileSync(join(dir, 'owners', '7-someone.md'), '- x\n')
  const env = fakeEnv(dir)
  assert.equal(runHook(repoWith('https://github.com/nobody/nothing.git'), env).stdout, '')
  assert.equal(runHook(tmp(), env).stdout, '')
  assert.equal(runHook(repoWith('https://github.com/a/b.git'), fakeEnv(join(dir, 'missing'))).stdout, '')
})

test('hook emits additionalContext JSON for the owner rule (name match, no gh needed)', () => {
  const dir = tmp()
  mkdirSync(join(dir, 'owners'), { recursive: true })
  writeFileSync(join(dir, 'owners', '99-acme.md'), '- not my repos: post only replies I would write myself\n')
  const r = runHook(repoWith('https://github.com/acme/some-repo'), fakeEnv(dir))
  const j = JSON.parse(r.stdout)
  assert.equal(j.hookSpecificOutput.hookEventName, 'SessionStart')
  assert.match(j.hookSpecificOutput.additionalContext, /post only replies I would write myself/)
})

test('addRule, change and remove keep one bullet per rule', () => {
  const dir = tmp()
  const base = join(dir, 'projects', '1-o__n', 'rules')
  addRule(base, 'first', dir)
  addRule(base, '- second', dir)
  assert.deepEqual(listRules(base), ['1. first', '2. second'])
  editRule(base, '2', 'second v2')
  editRule(base, 'first')
  assert.equal(readFileSync(`${base}.md`, 'utf8'), '- second v2\n')
  assert.throws(() => editRule(base, 'nope'))
})

test('size warning near 200 KiB and a new part file at 200 KiB', () => {
  const dir = tmp()
  const base = join(dir, 'owners', '1-o')
  mkdirSync(join(dir, 'owners'))
  writeFileSync(`${base}.md`, `${'- x'.padEnd(1000, 'x')}\n`.repeat(Math.ceil((SPLIT_AT * 0.95) / 1001)))
  const near = addRule(base, 'one more', dir)
  assert.match(near.warnings.join(' '), /near/)
  writeFileSync(`${base}.md`, `${'- x'.padEnd(1000, 'x')}\n`.repeat(Math.ceil(SPLIT_AT / 1001) + 1))
  const split = addRule(base, 'overflow', dir)
  assert.equal(split.file, `${base}.part2.md`)
  assert.match(split.warnings.join(' '), /new part file/)
})

test('part files are loaded after the base file', () => {
  const dir = tmp()
  mkdirSync(join(dir, 'owners'))
  writeFileSync(join(dir, 'owners', '1-o.md'), '- base\n')
  writeFileSync(join(dir, 'owners', '1-o.part2.md'), '- overflow\n')
  assert.match(buildContext(repoWith('https://github.com/o/n.git'), { env: fakeEnv(dir), gh: () => null }), /base\n- overflow/)
})

test('rules.md in the project folder is loaded by the hook', () => {
  const dir = tmp()
  mkdirSync(join(dir, 'projects', '5-o__n'), { recursive: true })
  writeFileSync(join(dir, 'projects', '5-o__n', 'rules.md'), '# Project rules\n- unique-rule-text\n')
  const r = runHook(repoWith('https://github.com/o/n.git'), fakeEnv(dir))
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /unique-rule-text/)
})

test('a fork loads the rules kept under its upstream remote', () => {
  const dir = tmp()
  mkdirSync(join(dir, 'projects', '5-up__n'), { recursive: true })
  writeFileSync(join(dir, 'projects', '5-up__n', 'rules.md'), '- upstream rule\n')
  const repo = repoWith('https://github.com/me/n.git')
  execFileSync('git', ['remote', 'add', 'upstream', 'https://github.com/up/n.git'], { cwd: repo })
  const out = buildContext(repo, { env: fakeEnv(dir), gh: () => null })
  assert.match(out, /upstream rule/)
  assert.match(out, /up\/n/)
})

test('a rules file over 8 KiB is cut to its start plus a pointer to the file', () => {
  const dir = tmp()
  const p = join(dir, 'projects', '5-o__n')
  mkdirSync(p, { recursive: true })
  writeFileSync(join(p, 'rules.md'), `# Big\n${'- filler rule line\n'.repeat(1000)}- tail-marker\n`)
  const out = buildContext(repoWith('https://github.com/o/n.git'), { env: fakeEnv(dir), gh: () => null })
  assert.doesNotMatch(out, /tail-marker/)
  assert.match(out, /# Big/)
  assert.ok(out.includes(`Read the full file ${join(p, 'rules.md')} before working`))
  assert.ok(Buffer.byteLength(out) < 4 * 1024)
})

test('rule.mjs writes to the file the hook reads, also in a fork', () => {
  const dir = tmp()
  const p = join(dir, 'projects', '5-up__n')
  mkdirSync(p, { recursive: true })
  writeFileSync(join(p, 'rules.md'), '- old\n')
  const repo = repoWith('https://github.com/me/n.git')
  execFileSync('git', ['remote', 'add', 'upstream', 'https://github.com/up/n.git'], { cwd: repo })
  const rule = join(here, '..', 'bin', 'rule.mjs')
  const r = spawnSync('node', [rule, 'path', '--cwd', repo], { env: { ...fakeEnv(dir) }, encoding: 'utf8' })
  assert.equal(r.stdout.trim(), join(p, 'rules'))
})

test('rule.mjs show prints owner rules in a repo with no project rules', () => {
  const dir = tmp()
  mkdirSync(join(dir, 'owners'), { recursive: true })
  writeFileSync(join(dir, 'owners', '7-me.md'), '- owner rule\n')
  const repo = repoWith('https://github.com/me/n.git')
  const rule = join(here, '..', 'bin', 'rule.mjs')
  const r = spawnSync('node', [rule, 'show', '--cwd', repo], { env: { ...fakeEnv(dir) }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /owner rule/)
})

const forkSetup = () => {
  const dir = tmp()
  mkdirSync(join(dir, 'projects', '5-up__n'), { recursive: true })
  writeFileSync(join(dir, 'projects', '5-up__n', 'rules.md'), '- parent rule\n')

  return { dir, repo: repoWith('https://github.com/me/n.git') }
}

test('a fork with origin only gets the parent rules through gh', () => {
  const { dir, repo } = forkSetup()
  const out = buildContext(repo, { env: fakeEnv(dir), gh: () => null, ghParent: () => ({ owner: 'up', name: 'n' }) })
  assert.match(out, /parent rule/)
})

test('a cached parent makes no gh call, also a cached "no parent"', () => {
  const { dir, repo } = forkSetup()
  const env = fakeEnv(dir)
  let calls = 0
  const ghParent = () => { calls++; return { owner: 'up', name: 'n' } }
  buildContext(repo, { env, gh: () => null, ghParent })
  assert.match(buildContext(repo, { env, gh: () => null, ghParent }), /parent rule/)
  assert.equal(calls, 1)
  const { dir: d2, repo: r2 } = forkSetup()
  const env2 = fakeEnv(d2)
  let c2 = 0
  const none = () => { c2++; return null }
  buildContext(r2, { env: env2, gh: () => null, ghParent: none })
  buildContext(r2, { env: env2, gh: () => null, ghParent: none })
  assert.equal(c2, 1)
})

test('a gh failure gives origin-only results and is not cached', () => {
  const { dir, repo } = forkSetup()
  const env = fakeEnv(dir)
  assert.equal(buildContext(repo, { env, gh: () => null, ghParent: () => undefined }), '')
  assert.equal(buildContext(repo, { env, gh: () => null, ghParent: () => { throw new Error('boom') } }), '')
  assert.match(buildContext(repo, { env, gh: () => null, ghParent: () => ({ owner: 'up', name: 'n' }) }), /parent rule/)
})

// ---- local-only rule files (#532) ----
const guard = join(here, '..', 'hooks', 'guard.mjs')
const runGuard = (cwd, file) => spawnSync('node', [guard], { input: JSON.stringify({ cwd, tool_name: 'Write', tool_input: { file_path: file } }), encoding: 'utf8' })
const refused = r => r.stdout.includes('"permissionDecision":"deny"')
const sh = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'ignore' })
const ghRepo = () => repoWith('https://github.com/o/n.git')

test('localRuleFiles flags CLAUDE.local.md, an ignored CLAUDE.md, and a folder with no remote', () => {
  const a = ghRepo()
  writeFileSync(join(a, 'CLAUDE.local.md'), 'x')
  writeFileSync(join(a, 'CLAUDE.md'), 'x')
  assert.deepEqual(localRuleFiles(a), ['CLAUDE.local.md']) // an untracked CLAUDE.md in a repo with a remote is project docs

  const b = ghRepo()
  writeFileSync(join(b, '.gitignore'), 'CLAUDE.md\n')
  writeFileSync(join(b, 'CLAUDE.md'), 'x')
  assert.deepEqual(localRuleFiles(b), ['CLAUDE.md'])

  const c = tmp()
  execFileSync('git', ['init', '-q', c])
  writeFileSync(join(c, 'CLAUDE.md'), 'x')
  sh(c, 'add', 'CLAUDE.md')
  assert.deepEqual(localRuleFiles(c), ['CLAUDE.md']) // tracked, but no remote
})

test('localRuleFiles skips a tracked CLAUDE.md in a repo with a remote, and symlinks', () => {
  const a = ghRepo()
  writeFileSync(join(a, 'CLAUDE.md'), 'x')
  sh(a, 'add', 'CLAUDE.md')
  assert.deepEqual(localRuleFiles(a), [])

  const b = ghRepo()
  writeFileSync(join(b, 'upstream.md'), 'x')
  symlinkSync('upstream.md', join(b, 'CLAUDE.md'))
  assert.deepEqual(localRuleFiles(b), [])
})

test('the guard refuses and allows the same cases', () => {
  const a = ghRepo()
  assert.ok(refused(runGuard(a, join(a, 'CLAUDE.local.md'))))
  assert.ok(!refused(runGuard(a, join(a, 'CLAUDE.md')))) // new project doc in a repo with a remote
  writeFileSync(join(a, 'CLAUDE.md'), 'x')
  sh(a, 'add', 'CLAUDE.md')
  assert.ok(!refused(runGuard(a, join(a, 'CLAUDE.md')))) // tracked project doc
  assert.ok(!refused(runGuard(a, join(a, 'README.md'))))

  const b = ghRepo()
  writeFileSync(join(b, '.gitignore'), 'CLAUDE.md\n')
  assert.ok(refused(runGuard(b, join(b, 'CLAUDE.md'))))

  const c = tmp()
  execFileSync('git', ['init', '-q', c])
  assert.ok(refused(runGuard(c, join(c, 'CLAUDE.md')))) // no remote
})

test('the session start hook adds the local-only note', () => {
  const d = ghRepo()
  writeFileSync(join(d, 'CLAUDE.local.md'), 'x')
  const r = runHook(d, fakeEnv(tmp()))
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /Local-only rules in CLAUDE\.local\.md/)
})

test('project rules the project CLAUDE.md already imports are not printed twice', () => {
  const dir = tmp()
  const pdir = join(dir, 'projects', '5-o__n')
  mkdirSync(pdir, { recursive: true })
  mkdirSync(join(dir, 'owners'), { recursive: true })
  writeFileSync(join(pdir, 'rules.md'), '- project rule\n')
  writeFileSync(join(dir, 'owners', '7-o.md'), '- owner rule\n')
  const repo = repoWith('https://github.com/o/n.git')
  const opts = { env: fakeEnv(dir), gh: () => null }
  assert.match(buildContext(repo, opts), /project rule/)
  writeFileSync(join(repo, 'CLAUDE.md'), `# x\n\n@${join(pdir, 'rules.md')}\n`)
  const out = buildContext(repo, opts)
  assert.doesNotMatch(out, /project rule/)
  assert.match(out, /owner rule/)
})
