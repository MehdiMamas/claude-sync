// Shared logic of the personal-rules mod. Self-contained: node built-ins only.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

export const KIB = 1024
export const SPLIT_AT = 200 * KIB // claude-sync skips files over 256 KiB, so split well before
export const FILE_MAX = 256 * KIB
export const TOTAL_MAX = 16 * 1024 * KIB
export const INJECT_MAX = 48 * KIB // most that is put into one session's context
export const FULL_MAX = 8 * KIB // a rules source bigger than this is injected as a head plus a pointer to the file
export const HEAD_MAX = 2 * KIB

// The git clone: <login>/agent-sync-personal (rules under personal-rules/) or the old <login>/claude-personal-rules (rules at the root).
export const cloneDir = (env = process.env) => env.CLAUDE_SYNC_PERSONAL_DIR || join(homedir(), '.claude', 'personal-state')
// Where projects/, owners/ and memory/ live: personal-rules/ inside the clone when it exists, else the clone root.
export const personalDir = (env = process.env) => {
  const c = cloneDir(env)
  const sub = join(c, 'personal-rules')

  return existsSync(sub) ? sub : c
}
export const cacheFile = (env = process.env) => join(env.CLAUDE_PERSONAL_RULES_CACHE_DIR || join(homedir(), '.claude', 'personal-rules'), 'ids.json')

// git@github.com:o/n.git, https://github.com/o/n(.git), ssh://git@github.com/o/n.git
export function parseRemote(url) {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec((url || '').trim())

  return m ? { owner: m[1], name: m[2] } : null
}

export function remoteOf(cwd, remote = 'origin') {
  try {
    const out = execFileSync('git', ['remote', 'get-url', remote], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, windowsHide: true })

    return parseRemote(out)
  } catch {
    return null
  }
}

// every GitHub remote of the checkout, origin first (a fork has origin = fork, upstream = the repo the rules are kept under)
export function remotesOf(cwd, { env = process.env, ghParent = defaultGhParent } = {}) {
  const out = []
  try {
    const names = execFileSync('git', ['remote'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, windowsHide: true }).split('\n').map(s => s.trim()).filter(Boolean)
    names.sort((a, b) => (b === 'origin') - (a === 'origin') || (b === 'upstream') - (a === 'upstream'))
    for (const n of names) {
      const r = remoteOf(cwd, n)
      if (r && !out.some(o => o.owner.toLowerCase() === r.owner.toLowerCase() && o.name.toLowerCase() === r.name.toLowerCase())) out.push(r)
    }
    // a fork with no `upstream` remote: ask GitHub for its parent (cached, so most starts never call gh)
    if (out.length && !names.includes('upstream')) {
      const parent = parentOf(out[0], { env, ghParent })
      if (parent && !out.some(o => o.owner.toLowerCase() === parent.owner.toLowerCase() && o.name.toLowerCase() === parent.name.toLowerCase())) out.push(parent)
    }
  } catch { /* not a git folder */ }

  return out
}

export const PARENT_TTL = 7 * 24 * 3600 * 1000
export const parentCacheFile = (env = process.env) => join(env.CLAUDE_PERSONAL_RULES_CACHE_DIR || join(homedir(), '.claude', 'personal-rules'), 'parent-cache.json')

// parent {owner, name} of a fork, or null; "no parent" is cached too. A failed gh call is not cached.
export function parentOf({ owner, name }, { env = process.env, ghParent = defaultGhParent, now = Date.now() } = {}) {
  const file = parentCacheFile(env)
  const cache = readJson(file, {})
  const key = `${owner}/${name}`.toLowerCase()
  const hit = cache[key]
  if (hit && now - hit.at < PARENT_TTL) return hit.parent
  let res
  try { res = ghParent(owner, name) } catch { res = undefined }
  if (res === undefined) return hit?.parent ?? null // gh failed: origin-only (or the stale answer)
  try {
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, JSON.stringify({ ...cache, [key]: { at: now, parent: res } }, null, 2))
  } catch { /* cache is optional */ }

  return res
}

// {owner, name} of the parent, null when the repo is no fork, undefined when gh failed
function defaultGhParent(owner, name) {
  try {
    const r = spawnSync('gh', ['repo', 'view', `${owner}/${name}`, '--json', 'parent'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, windowsHide: true })
    if (r.error || r.status !== 0) return undefined
    const p = JSON.parse(r.stdout).parent

    return p?.owner?.login && p?.name ? { owner: p.owner.login, name: p.name } : null
  } catch {
    return undefined
  }
}

const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }

// Numeric ids via `gh api`, cached so most starts never call gh. Returns null when unknown or offline.
export function lookupIds({ owner, name }, { env = process.env, gh = defaultGh } = {}) {
  const file = cacheFile(env)
  const cache = readJson(file, {})
  const key = `${owner}/${name}`.toLowerCase()
  if (cache[key]?.repoId && cache[key]?.ownerId) return cache[key]
  const ids = gh(owner, name)
  if (!ids) return null
  try {
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, JSON.stringify({ ...cache, [key]: ids }, null, 2))
  } catch { /* cache is optional */ }

  return ids
}

function defaultGh(owner, name) {
  try {
    const out = execFileSync('gh', ['api', `repos/${owner}/${name}`, '-q', '[.id,.owner.id]|@tsv'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true }).trim()
    const [repoId, ownerId] = out.split('\t').map(s => s.trim())

    return /^\d+$/.test(repoId) && /^\d+$/.test(ownerId) ? { repoId, ownerId } : null
  } catch {
    return null
  }
}

const ls = d => { try { return readdirSync(d) } catch { return [] } }

// projects/<repoId>-<owner>__<name>/ : match by repo id first (survives renames), else by owner__name suffix (works offline)
export function findProjectDir(dir, ids, { owner, name }) {
  const root = join(dir, 'projects')
  const entries = ls(root)
  if (ids?.repoId) {
    const hit = entries.find(e => e.startsWith(`${ids.repoId}-`))
    if (hit) return join(root, hit)
  }
  const tail = `-${owner}__${name}`.toLowerCase()
  const hit = entries.find(e => e.toLowerCase().endsWith(tail) && /^\d+-/.test(e))

  return hit ? join(root, hit) : null
}

// owners/<ownerId>-<login>.md (plus .partN.md overflow files)
export function findOwnerBase(dir, ids, { owner }) {
  const root = join(dir, 'owners')
  const files = ls(root).filter(f => f.endsWith('.md') && !/\.part\d+\.md$/.test(f))
  if (ids?.ownerId) {
    const hit = files.find(f => f.startsWith(`${ids.ownerId}-`))
    if (hit) return join(root, hit.slice(0, -3))
  }
  const hit = files.find(f => /^\d+-/.test(f) && f.slice(0, -3).replace(/^\d+-/, '').toLowerCase() === owner.toLowerCase())

  return hit ? join(root, hit.slice(0, -3)) : null
}

// base is a path without .md; returns existing files base.md, base.part2.md, ...
export function partFiles(base) {
  const out = []
  for (let n = 1; n < 1000; n++) {
    const f = n === 1 ? `${base}.md` : `${base}.part${n}.md`
    if (!existsSync(f)) break
    out.push(f)
  }

  return out
}

// For each GitHub remote of cwd: its project folder and owner base, if any. Same lookup for the hook and for rule.mjs.
export function locateAll(cwd, { env = process.env, gh, ghParent } = {}) {
  const dir = personalDir(env)
  if (!existsSync(dir)) return []

  return remotesOf(cwd, { env, ...(ghParent && { ghParent }) }).map(repo => {
    let ids = null
    const wantIds = () => (ids ??= lookupIds(repo, { env, gh }) ?? undefined)
    // try the cheap name match first; only call gh (cached) when needed for rename-safe matching
    let pdir = findProjectDir(dir, null, repo)
    let obase = findOwnerBase(dir, null, repo)
    if ((!pdir || !obase) && (existsSync(join(dir, 'projects')) || existsSync(join(dir, 'owners')))) {
      wantIds()
      pdir ??= findProjectDir(dir, ids, repo)
      obase ??= findOwnerBase(dir, ids, repo)
    }

    return { repo, ids: ids ?? null, pdir, obase }
  })
}

// Whole text when small; head plus a pointer to the files when over FULL_MAX, so a big rules file is read on demand
function fit(base, label) {
  const files = partFiles(base)
  const text = files.map(f => readFileSync(f, 'utf8').trim()).filter(Boolean).join('\n')
  if (!text || Buffer.byteLength(text) <= FULL_MAX) return text
  let head = text.slice(0, HEAD_MAX)
  head = head.slice(0, head.lastIndexOf('\n') > 0 ? head.lastIndexOf('\n') : HEAD_MAX)

  return `${head}\n[${label}: the rules are ${Math.round(Buffer.byteLength(text) / KIB)} KiB, only the start is shown. Read the full file${files.length > 1 ? 's' : ''} ${files.join(', ')} before working in this repo.]`
}

// the project's CLAUDE.md already @-imports a file in dir, so Claude Code loads it and the hook must not print it again
export function importedBy(cwd, dir) {
  for (const rel of ['CLAUDE.md', '.claude/CLAUDE.md']) {
    let text = ''
    try { text = readFileSync(join(cwd, rel), 'utf8') } catch { continue }
    for (const [, ref] of text.matchAll(/(?:^|\s)@(\S+)/g)) {
      const abs = ref.startsWith('~/') ? join(homedir(), ref.slice(2)) : isAbsolute(ref) ? ref : resolve(cwd, ref)
      if (abs === dir || abs.startsWith(join(dir, '/'))) return true
    }
  }

  return false
}

export function buildContext(cwd, opts = {}) {
  const seen = new Set()
  const parts = []
  for (const { repo, pdir, obase } of locateAll(cwd, opts)) {
    const name = `${repo.owner}/${repo.name}`
    if (pdir && !seen.has(pdir) && !importedBy(cwd, pdir)) {
      seen.add(pdir)
      const t = fit(join(pdir, 'rules'), name)
      if (t) parts.push(`Your personal rules for the repo ${name}:\n${t}`)
    }
    if (obase && !seen.has(obase)) {
      seen.add(obase)
      const t = fit(obase, `owner ${repo.owner}`)
      if (t) parts.push(`Your personal rules for every repo of the owner ${repo.owner}:\n${t}`)
    }
  }
  if (!parts.length) return ''
  let text = `These are the user's own personal rules (kept private, synced between their PCs). Follow them in this repo.\n\n${parts.join('\n\n')}`
  if (Buffer.byteLength(text) > INJECT_MAX) text = `${text.slice(0, INJECT_MAX)}\n[personal rules cut at ${INJECT_MAX / KIB} KiB]`

  return text
}

// ---- project rule files that would not sync ----

const git = (cwd, args) => spawnSync('git', args, { cwd, stdio: 'ignore', timeout: 3000, windowsHide: true }).status === 0
const LOCAL_ONLY = ['CLAUDE.local.md', '.claude/CLAUDE.local.md']
const PROJECT_DOCS = ['CLAUDE.md', '.claude/CLAUDE.md']

// rel (relative to the project root) is a rule file that stays on this PC: CLAUDE.local.md, or a CLAUDE.md that is gitignored or in a folder with no GitHub remote (a new, untracked one in a repo is project docs on its way to a commit)
export function isLocalRule(cwd, rel) {
  if (LOCAL_ONLY.includes(rel)) return true
  if (!PROJECT_DOCS.includes(rel)) return false

  return !remoteOf(cwd) || git(cwd, ['check-ignore', '-q', rel])
}

// the existing, non-symlink rule files of cwd that would not sync (a symlink points to an upstream guide, #282)
export function localRuleFiles(cwd) {
  return [...LOCAL_ONLY, ...PROJECT_DOCS].filter(rel => {
    try { return !lstatSync(join(cwd, rel)).isSymbolicLink() && isLocalRule(cwd, rel) } catch { return false }
  })
}

export const localRulesNote = files => `Local-only rules in ${files.join(', ')}: they do not reach the user's other PCs. Move each personal rule with the personal-rule skill (\`rule.mjs add\`, \`--owner\` for all of an owner's repos), then delete the local file. A folder with no GitHub repo first becomes a private repo of its owner; ask the user before creating it.`

// ---- editing (used by the skill script) ----

export function dirTotal(dir) {
  let total = 0
  const walk = d => {
    for (const e of ls(d)) {
      const p = join(d, e)
      const s = statSync(p)
      if (s.isDirectory()) walk(p)
      else total += s.size
    }
  }
  walk(dir)

  return total
}

const bullets = text => text.split('\n').filter(l => l.trim())

// Which file a new rule goes to: the last part, or a new part when it is >= 200 KiB.
export function writableFile(base) {
  const files = partFiles(base)
  if (!files.length) return { file: `${base}.md`, split: false }
  const last = files[files.length - 1]
  if (statSync(last).size >= SPLIT_AT) return { file: `${base}.part${files.length + 1}.md`, split: true }

  return { file: last, split: false }
}

export function addRule(base, rule, dir) {
  const text = rule.trim().replace(/\s*\n\s*/g, ' ')
  if (!text) throw new Error('empty rule')
  const { file, split } = writableFile(base)
  const total = dirTotal(dir)
  if (total + text.length > TOTAL_MAX) throw new Error(`personal rules would exceed the ${TOTAL_MAX / KIB / KIB} MiB total that claude-sync syncs`)
  mkdirSync(join(file, '..'), { recursive: true })
  const cur = existsSync(file) ? readFileSync(file, 'utf8') : ''
  writeFileSync(file, `${cur && !cur.endsWith('\n') ? `${cur}\n` : cur}- ${text.replace(/^[-*]\s+/, '')}\n`)
  const warnings = []
  if (split) warnings.push(`the previous file reached ${SPLIT_AT / KIB} KiB, so this rule went to a new part file (${file}); claude-sync skips files over ${FILE_MAX / KIB} KiB`)
  else if (statSync(file).size >= SPLIT_AT * 0.9) warnings.push(`${file} is near ${SPLIT_AT / KIB} KiB: the next rule will start a new part file`)
  if (total > TOTAL_MAX * 0.9) warnings.push('personal rules are near the 16 MiB total that claude-sync syncs')

  return { file, warnings }
}

// Remove (replacement === undefined) or change the rule at 1-based index over all parts, or the single rule containing `match`.
export function editRule(base, selector, replacement) {
  const files = partFiles(base)
  const all = files.flatMap(f => readFileSync(f, 'utf8').split('\n').map((line, i) => ({ f, i, line })).filter(x => x.line.trim()))
  let hits
  if (/^\d+$/.test(selector)) hits = all.slice(Number(selector) - 1, Number(selector))
  else hits = all.filter(x => x.line.toLowerCase().includes(selector.toLowerCase()))
  if (hits.length !== 1) throw new Error(hits.length ? `${hits.length} rules match, be more specific or use the number` : 'no such rule')
  const { f, i } = hits[0]
  const lines = readFileSync(f, 'utf8').split('\n')
  if (replacement === undefined) lines.splice(i, 1)
  else lines[i] = `- ${replacement.trim().replace(/\s*\n\s*/g, ' ').replace(/^[-*]\s+/, '')}`
  writeFileSync(f, lines.join('\n'))

  return { file: f, was: hits[0].line }
}

export const listRules = base => partFiles(base).flatMap(f => readFileSync(f, 'utf8').split('\n')).filter(l => l.trim()).map((l, i) => `${i + 1}. ${l.replace(/^[-*]\s+/, '')}`)

export { bullets }
