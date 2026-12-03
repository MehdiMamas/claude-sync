import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gitRoot, migrate, pickRepo, pull, pushAfterEdit, setup, ensureRepoFiles } from './sync.mjs'
import { personalDir } from './personal.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'sync-'))
const put = (p, text) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, text) }

// fake exec: records calls; `gh repo clone` makes a clone dir (optionally with seed files); handlers override by "cmd arg0 arg1"
function fake({ repoExists = true, newHasRules = false, markerOnOld = false, seed = {}, fails = {}, emptyRemote = false } = {}) {
  const calls = []
  const exec = (cmd, args, opts = {}) => {
    const line = `${cmd} ${args.join(' ')}`
    calls.push(line)
    for (const [k, err] of Object.entries(fails)) if (line.startsWith(k)) return { ok: false, out: '', err }
    if (line.startsWith('gh repo view') && !repoExists) return { ok: false, out: '', err: 'not found' }
    if (line.startsWith('gh repo clone')) {
      const dest = args[3]
      mkdirSync(join(dest, '.git'), { recursive: true })
      for (const [f, t] of Object.entries(seed)) put(join(dest, f), t)
      return { ok: true, out: '', err: '' }
    }
    if (line === 'gh api repos/me/agent-sync-personal/contents/personal-rules') return newHasRules ? { ok: true, out: '', err: '' } : { ok: false, out: '', err: '404' }
    if (line.startsWith('gh api') && !markerOnOld) return { ok: false, out: '', err: '404' }
    if (line.startsWith('git ls-remote') && emptyRemote) return { ok: false, status: 2, out: '', err: '' }
    if (line.startsWith('git status --porcelain')) return { ok: true, out: ' M x', err: '' }

    return { ok: true, out: '', err: '' }
  }

  return { exec, calls }
}

test('setup creates the private repo when missing, clones it and writes a README', () => {
  const dir = join(tmp(), 'personal-state')
  const { exec, calls } = fake({ repoExists: false })
  const r = setup({ login: 'me' }, { exec, dir })
  assert.equal(r.ok, true)
  assert.ok(calls.includes('gh repo create me/claude-personal-rules --private'))
  assert.ok(existsSync(join(dir, '.git')))
  assert.match(readFileSync(join(dir, 'README.md'), 'utf8'), /projects\/<repoId>/)
})

test('setup clones an existing repo without creating it', () => {
  const dir = join(tmp(), 'personal-state')
  const { exec, calls } = fake({ seed: { 'README.md': 'x', 'owners/1-me.md': '- a\n' } })
  assert.equal(setup({ login: 'me' }, { exec, dir }).ok, true)
  assert.ok(!calls.some(c => c.startsWith('gh repo create')))
  assert.ok(existsSync(join(dir, 'owners', '1-me.md')))
})

test('setup merges a non-clone folder without overwriting and keeps the old folder', () => {
  const root = tmp()
  const dir = join(root, 'personal-state')
  put(join(dir, 'owners', '1-me.md'), '- local\n')
  put(join(dir, 'memory', 'n.md'), 'note')
  const { exec } = fake({ seed: { 'README.md': 'x', 'owners/1-me.md': '- remote\n' } })
  const r = setup({ login: 'me' }, { exec, dir, now: () => 7 })
  assert.equal(r.ok, true)
  assert.equal(readFileSync(join(dir, 'owners', '1-me.md'), 'utf8'), '- remote\n')
  assert.equal(readFileSync(join(dir, 'owners', '1-me.from-local.md'), 'utf8'), '- local\n')
  assert.equal(readFileSync(join(dir, 'memory', 'n.md'), 'utf8'), 'note')
  assert.ok(existsSync(join(root, 'personal-state.before-sync-7', 'memory', 'n.md')))
})

test('migrate copies the mod layout from the old folder, read-only', () => {
  const home = tmp()
  const old = join(home, '.claude-sync', 'personal')
  put(join(old, 'projects', '5-o__n', 'rules.md'), '- p\n')
  const dir = join(tmp(), 'ps')
  mkdirSync(join(dir, '.git'), { recursive: true })
  const { exec, calls } = fake()
  const r = migrate({ login: 'me' }, { exec, dir, home })
  assert.equal(r.copied, 1)
  assert.equal(readFileSync(join(dir, 'projects', '5-o__n', 'rules.md'), 'utf8'), '- p\n')
  assert.ok(existsSync(join(old, 'projects', '5-o__n', 'rules.md')))
  assert.ok(calls.some(c => c.startsWith('git push')))
  assert.match(r.log.join('\n'), /wait on you/)
})

test('migrate is skipped when the claude-sync-personal.json marker exists', () => {
  const home = tmp()
  const old = join(home, '.claude-sync', 'personal')
  put(join(old, 'claude-sync-personal.json'), '{}')
  put(join(old, 'projects', 'x', 'rules.md'), '- p\n')
  const dir = join(tmp(), 'ps')
  mkdirSync(join(dir, '.git'), { recursive: true })
  const r = migrate({ login: 'me' }, { exec: fake().exec, dir, home })
  assert.equal(r.copied, 0)
  assert.match(r.log[0], /skipped/)
  assert.deepEqual(readdirSync(dir), ['.git'])
})

test('pull failure does not throw, even when exec throws', () => {
  const dir = tmp()
  mkdirSync(join(dir, '.git'))
  assert.match(pull(dir, { exec: fake({ fails: { 'git pull': 'offline' } }).exec }), /pull failed: offline/)
  assert.match(pull(dir, { exec: () => { throw new Error('boom') } }), /pull failed: boom/)
  assert.match(pull(tmp(), { exec: fake().exec }), /skipped/)
})

test('push failure returns a warning instead of throwing', () => {
  const dir = tmp()
  mkdirSync(join(dir, '.git'))
  const r = pushAfterEdit(dir, 'm', { exec: fake({ fails: { 'git push': 'rejected' } }).exec })
  assert.deepEqual(r, { ok: false, error: 'rejected' })
  const ok = fake()
  assert.equal(pushAfterEdit(dir, 'm', { exec: ok.exec }).ok, true)
  assert.ok(ok.calls.some(c => c.startsWith('git commit')))
})

test('empty remote: push -u origin main with no pull', () => {
  const dir = tmp()
  mkdirSync(join(dir, '.git'))
  const f = fake({ emptyRemote: true })
  assert.equal(pushAfterEdit(dir, 'm', { exec: f.exec }).ok, true)
  assert.ok(f.calls.some(c => c.startsWith('git push -u -q origin main')))
  assert.ok(!f.calls.some(c => c.startsWith('git pull')))
})

test('existing remote: pull then plain push', () => {
  const dir = tmp()
  mkdirSync(join(dir, '.git'))
  const f = fake()
  assert.equal(pushAfterEdit(dir, 'm', { exec: f.exec }).ok, true)
  const pi = f.calls.findIndex(c => c.startsWith('git pull'))
  assert.ok(pi >= 0 && f.calls[pi + 1] === 'git push -q')
  assert.ok(!f.calls.some(c => c.includes('push -u')))
})

test('setup on an empty remote pushes with -u and no pull', () => {
  const f = fake({ emptyRemote: true })
  const r = setup({ login: 'me' }, { exec: f.exec, dir: join(tmp(), 'ps') })
  assert.ok(!r.log.some(l => l.includes('not pushed')))
  assert.ok(f.calls.some(c => c.startsWith('git push -u -q origin main')))
  assert.ok(!f.calls.some(c => c.startsWith('git pull')))
})

test('ensureRepoFiles: ignores claude-sync/ and stores text as LF, idempotent (#557)', () => {
  const d = mkdtempSync(join(tmpdir(), 'ps-'))
  writeFileSync(join(d, '.gitignore'), 'x')
  ensureRepoFiles(d)
  ensureRepoFiles(d)
  assert.equal(readFileSync(join(d, '.gitignore'), 'utf8'), 'x\nclaude-sync/\n')
  assert.equal(readFileSync(join(d, '.gitattributes'), 'utf8'), '* text=auto eol=lf\n')
})

test('pickRepo uses agent-sync-personal once it holds personal-rules/, else the old repo', () => {
  assert.deepEqual(pickRepo('me', fake({ newHasRules: true }).exec), { repo: 'me/agent-sync-personal', sub: 'personal-rules' })
  assert.deepEqual(pickRepo('me', fake().exec), { repo: 'me/claude-personal-rules', sub: '' })
  // an outage is not "missing": no fallback, so setup never creates a second repo
  const f = fake({ fails: { 'gh api': 'HTTP 502: Bad Gateway' } })
  assert.equal(pickRepo('me', f.exec), null)
  const r = setup({ login: 'me' }, { exec: f.exec, dir: join(tmp(), 'personal-state') })
  assert.equal(r.ok, false)
  assert.ok(!f.calls.some(c => c.startsWith('gh repo create')), f.calls.join('\n'))
})

test('setup clones agent-sync-personal and the rules live in personal-rules/', () => {
  const dir = join(tmp(), 'personal-state')
  const { exec, calls } = fake({ newHasRules: true, seed: { 'personal-rules/owners/1-me.md': '- a\n', 'devices.json': '{}' } })
  assert.equal(setup({ login: 'me' }, { exec, dir }).ok, true)
  assert.ok(calls.some(c => c.startsWith('gh repo clone me/agent-sync-personal ')))
  assert.ok(!calls.some(c => c.startsWith('gh repo create')))
  assert.ok(existsSync(join(dir, 'personal-rules', 'owners', '1-me.md')))
  assert.equal(gitRoot(join(dir, 'personal-rules')), dir)
})

test('setup falls back to claude-personal-rules while the new repo has no personal-rules/', () => {
  const dir = join(tmp(), 'personal-state')
  const { exec, calls } = fake({ seed: { 'README.md': 'x' } })
  assert.equal(setup({ login: 'me' }, { exec, dir }).ok, true)
  assert.ok(calls.some(c => c.startsWith('gh repo clone me/claude-personal-rules ')))
  assert.equal(gitRoot(dir), dir)
})

test('pull and push on personal-rules/ run git in the clone root', () => {
  const dir = join(tmp(), 'personal-state')
  mkdirSync(join(dir, '.git'), { recursive: true })
  mkdirSync(join(dir, 'personal-rules'))
  const cwds = []
  const exec = (cmd, args, o = {}) => { cwds.push(o.cwd); return { ok: true, out: '', err: '' } }
  assert.equal(pull(join(dir, 'personal-rules'), { exec }), 'pulled')
  assert.equal(pushAfterEdit(join(dir, 'personal-rules'), 'm', { exec }).ok, true)
  assert.ok(cwds.every(c => c === dir))
})

test('personalDir is the personal-rules/ folder when the clone has one, else the clone', () => {
  const dir = tmp()
  assert.equal(personalDir({ CLAUDE_SYNC_PERSONAL_DIR: dir }), dir)
  mkdirSync(join(dir, 'personal-rules'))
  assert.equal(personalDir({ CLAUDE_SYNC_PERSONAL_DIR: dir }), join(dir, 'personal-rules'))
})
