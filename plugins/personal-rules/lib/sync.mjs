// Git sync of the personal-rules mod's rules: <login>/agent-sync-personal (folder personal-rules/), else the old <login>/claude-personal-rules. Node built-ins only.
// Every function takes `exec(cmd, args, {cwd, timeout}) => {ok, out, err}` so tests can inject a fake.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { cloneDir } from './personal.mjs'

export const REPO_NAME = 'agent-sync-personal'
export const SUBDIR = 'personal-rules'
// Used until the rules are moved into REPO_NAME/SUBDIR, and for users who have no Agent Sync personal repo.
export const FALLBACK_REPO_NAME = 'claude-personal-rules'
export const OLD_REPO_NAME = 'claude-sync-personal'
export const MARKER = 'claude-sync-personal.json'
export const MOD_DIRS = ['projects', 'owners', 'memory']

export function defaultExec(cmd, args, { cwd, timeout = 20000 } = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })

  return { ok: r.status === 0 && !r.error, status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || r.error?.message || '').trim() }
}

const safe = (exec, cmd, args, opts) => {
  try { return exec(cmd, args, opts) } catch (e) { return { ok: false, out: '', err: e.message } }
}
const git = (exec, dir, args, timeout) => safe(exec, 'git', args, { cwd: dir, timeout })

// The git root for a clone or for its personal-rules/ folder, else null.
export const gitRoot = dir => {
  if (existsSync(join(dir, '.git'))) return dir
  const up = dirname(dir)

  return basename(dir) === SUBDIR && existsSync(join(up, '.git')) ? up : null
}
export const isClone = dir => gitRoot(dir) !== null

export const readme = login => `# personal rules

Private personal rules of ${login}, kept by the personal-rules mod (agent-sync-data). Cloned to \`~/.claude/personal-state\`.

- \`memory/\` : free notes
- \`projects/<repoId>-<owner>__<name>/rules.md\` : rules for one GitHub repo
- \`owners/<ownerId>-<login>.md\` : rules for every repo of one owner

The mod pulls at session start and pushes after each edit. No secrets here.
`

// Never throws: an offline start must still load the rules already on disk.
export function pull(dir, { exec = defaultExec } = {}) {
  const root = gitRoot(dir)
  if (!root) return 'skipped: not a git clone'
  const r = git(exec, root, ['pull', '--rebase', '--autostash', '-q'], 3000)

  return r.ok ? 'pulled' : `pull failed: ${r.err || 'unknown error'}`
}

// claude-sync/ belongs to the claude-sync app, and its copies from Windows arrive as CRLF (#557).
export function ensureRepoFiles(dir) {
  const ig = join(dir, '.gitignore')
  const cur = existsSync(ig) ? readFileSync(ig, 'utf8') : ''
  if (!/^claude-sync\/$/m.test(cur)) writeFileSync(ig, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}claude-sync/\n`)
  const ga = join(dir, '.gitattributes')
  if (!existsSync(ga)) writeFileSync(ga, '* text=auto eol=lf\n')
}

// Commit what changed, rebase on the remote, push. Returns {ok, error?} and never throws.
export function pushAfterEdit(rulesDir, message, { exec = defaultExec } = {}) {
  const dir = gitRoot(rulesDir)
  if (!dir) return { ok: true, skipped: true }
  try { ensureRepoFiles(dir) } catch { /* best effort */ }
  const steps = [['add', '-A']]
  let r = git(exec, dir, steps[0])
  if (r.ok) {
    const st = git(exec, dir, ['status', '--porcelain'])
    if (!st.ok) r = st
    else if (st.out) r = git(exec, dir, ['commit', '-q', '-m', message])
  }
  if (r.ok) {
    // ls-remote --exit-code exits 2 when the remote has no main yet (fresh empty repo): nothing to pull, push sets the upstream.
    const empty = git(exec, dir, ['ls-remote', '--exit-code', '--heads', 'origin', 'main'], 20000).status === 2
    if (empty) r = git(exec, dir, ['push', '-u', '-q', 'origin', 'main'], 20000)
    else {
      r = git(exec, dir, ['pull', '--rebase', '--autostash', '-q'], 20000)
      if (r.ok) r = git(exec, dir, ['push', '-q'], 20000)
    }
  }

  return r.ok ? { ok: true } : { ok: false, error: r.err || 'git failed' }
}

const sameFile = (a, b) => statSync(a).size === statSync(b).size && readFileSync(a).equals(readFileSync(b))

// Copy src into dst without ever overwriting: a different file with the same name is kept beside as name.from-<tag>.ext
export function copyNoOverwrite(src, dst, tag, copied = []) {
  mkdirSync(dst, { recursive: true })
  for (const e of readdirSync(src)) {
    if (e === '.git') continue
    const s = join(src, e)
    const d = join(dst, e)
    if (statSync(s).isDirectory()) { copyNoOverwrite(s, d, tag, copied); continue }
    if (!existsSync(d)) { copyFileSync(s, d); copied.push(d); continue }
    if (sameFile(s, d)) continue
    const dot = e.lastIndexOf('.')
    const alt = join(dst, dot > 0 ? `${e.slice(0, dot)}.from-${tag}${e.slice(dot)}` : `${e}.from-${tag}`)
    if (!existsSync(alt)) { copyFileSync(s, alt); copied.push(alt) }
  }

  return copied
}

const commitAndPush = (dir, message, exec) => {
  const r = pushAfterEdit(dir, message, { exec })

  return r.ok ? null : r.error
}

// The repo to use: <login>/agent-sync-personal once it holds personal-rules/, else the old one (so nothing breaks before the content moves).
// Null when GitHub could not answer: only a real 404 means "not moved yet", or an outage would make a second, empty repo.
export function pickRepo(login, exec = defaultExec) {
  const next = `${login}/${REPO_NAME}`
  const r = safe(exec, 'gh', ['api', `repos/${next}/contents/${SUBDIR}`])
  if (r.ok) return { repo: next, sub: SUBDIR }
  if (!/404|not found/i.test(r.err ?? '')) return null

  return { repo: `${login}/${FALLBACK_REPO_NAME}`, sub: '' }
}

// Clone the rules repo (the old one is created private when missing) into cloneDir.
export function setup({ login }, { exec = defaultExec, dir = cloneDir(), now = () => Date.now() } = {}) {
  const picked = pickRepo(login, exec)
  if (!picked) return { ok: false, log: ['could not reach GitHub to find the rules repo; nothing changed, try again later'] }
  const { repo, sub } = picked
  const log = []
  const fail = m => ({ ok: false, log: [...log, m] })
  if (isClone(dir)) return { ok: true, log: [`${dir} is already a clone of ${repo}`] }
  const exists = safe(exec, 'gh', ['repo', 'view', repo]).ok
  if (!exists) {
    const c = safe(exec, 'gh', ['repo', 'create', repo, '--private'])
    if (!c.ok) return fail(`could not create ${repo}: ${c.err}`)
    log.push(`created private repo ${repo}`)
  }
  try { mkdirSync(dirname(dir), { recursive: true }) } catch (e) { return fail(e.message) }
  const tmp = join(mkdtempSync(join(dirname(dir), '.personal-clone-')), 'clone')
  const c = safe(exec, 'gh', ['repo', 'clone', repo, tmp], { timeout: 60000 })
  if (!c.ok) return fail(`could not clone ${repo}: ${c.err}`)
  log.push(`cloned ${repo}`)
  ensureRepoFiles(tmp)
  const data = join(tmp, sub)
  if (!existsSync(join(data, 'README.md'))) {
    mkdirSync(data, { recursive: true })
    writeFileSync(join(data, 'README.md'), readme(login))
    const err = commitAndPush(tmp, 'personal-rules: add README', exec)
    if (err) log.push(`warning: README not pushed: ${err}`)
  }
  if (existsSync(dir)) {
    const copied = copyNoOverwrite(dir, data, 'local')
    const err = commitAndPush(tmp, 'personal-rules: merge existing local files', exec)
    if (err) log.push(`warning: merged files not pushed: ${err}`)
    const old = `${dir}.before-sync-${now()}`
    renameSync(dir, old)
    log.push(`merged ${copied.length} existing file(s); the old folder is kept at ${old}`)
  }
  renameSync(tmp, dir)
  try { rmSync(dirname(tmp), { recursive: true, force: true }) } catch { /* leftover empty temp dir */ }
  log.push(`${dir} is now the clone`)

  return { ok: true, log }
}

const hasModLayout = d => MOD_DIRS.some(n => existsSync(join(d, n)))

// Read-only on the old app folder / repo: copies content into the new clone, never moves or edits the source.
export function migrate({ login }, { exec = defaultExec, dir = cloneDir(), home = homedir() } = {}) {
  const log = []
  let src = join(home, '.claude-sync', 'personal')
  let tmpRoot = null
  if (!existsSync(src)) {
    const old = `${login}/${OLD_REPO_NAME}`
    if (!safe(exec, 'gh', ['repo', 'view', old]).ok) return { copied: 0, log: ['migration skipped: no old folder or repo'] }
    if (safe(exec, 'gh', ['api', `repos/${old}/contents/${MARKER}`]).ok) return { copied: 0, log: [`migration skipped: ${old} belongs to the claude-sync app (has ${MARKER})`] }
    tmpRoot = mkdtempSync(join(dirname(dir), '.personal-old-'))
    src = join(tmpRoot, 'old')
    if (!safe(exec, 'gh', ['repo', 'clone', old, src], { timeout: 60000 }).ok) return { copied: 0, log: [`migration skipped: could not read ${old}`] }
  }
  try {
    if (existsSync(join(src, MARKER))) return { copied: 0, log: [`migration skipped: ${src} has ${MARKER}, it belongs to the claude-sync app`] }
    if (!hasModLayout(src)) return { copied: 0, log: [`migration skipped: ${src} has no projects/, owners/ or memory/`] }
    if (!isClone(dir)) return { copied: 0, log: ['migration skipped: run setup first, the new clone is missing'] }
    const copied = []
    const dest = existsSync(join(dir, SUBDIR)) ? join(dir, SUBDIR) : dir
    for (const n of MOD_DIRS) if (existsSync(join(src, n))) copyNoOverwrite(join(src, n), join(dest, n), 'migrated', copied)
    const err = commitAndPush(dir, 'personal-rules: migrate from claude-sync-personal', exec)
    log.push(`copied ${copied.length} file(s) from ${src} into ${dir}`, ...copied.map(f => `  ${f}`))
    if (err) log.push(`warning: not pushed: ${err}`)
    log.push(`Left untouched: ${src} and the repo ${login}/${OLD_REPO_NAME}. Moving the old folder out of ~/.claude-sync and renaming or deleting the old repo wait on you.`)

    return { copied: copied.length, log }
  } finally {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true })
  }
}
