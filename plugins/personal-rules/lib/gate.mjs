// Compliance gate (#552): a post to a gated maintainer repo needs a reviewer's check record for the current commit,
// and every new maintainer comment read. Pure functions plus thin gh/git calls; `run` is injected so tests stub it.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findProjectDir, personalDir } from './personal.mjs'

export const VERDICTS = ['complies', 'violates', 'not-verified']

// run(argv, cwd) -> { code, stdout }
export const defaultRun = (argv, cwd) => {
  const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', timeout: 20000, maxBuffer: 32 * 1024 * 1024, windowsHide: true })

  return { code: r.status ?? 1, stdout: r.stdout ?? '' }
}

// The rules folder of a gated repo ({owner,name}): the project folder when it holds gate.json, else null.
export function gatedProject(repo, { dir = personalDir(), ids = null } = {}) {
  const p = findProjectDir(dir, ids, repo)

  return p && existsSync(join(p, 'gate.json')) ? p : null
}

export const maintainerOf = dir => {
  try { return JSON.parse(readFileSync(join(dir, 'gate.json'), 'utf8')).maintainer || '' } catch { return '' }
}

// Every "- " line of rules.md (+ parts) and reference.md, numbered 1..n by position.
export function ruleBullets(dir) {
  const partNo = f => (f === 'rules.md' ? 1 : parseInt(f.replace(/\D/g, ''), 10))
  const files = readdirSync(dir).filter(f => f === 'rules.md' || /^rules\.part\d+\.md$/.test(f)).sort((a, b) => partNo(a) - partNo(b))
  if (existsSync(join(dir, 'reference.md'))) files.push('reference.md')

  return files.flatMap(f => readFileSync(join(dir, f), 'utf8').split('\n')).filter(l => l.startsWith('- ')).map(l => l.slice(2).trim())
}

// The gaps in a check record; an empty list means it is valid.
export function validRecord(rec, bullets, sha) {
  if (!rec || typeof rec !== 'object') return ['the record is not an object']
  const gaps = []
  if (rec.sha !== sha) gaps.push(`wrong sha (record ${rec.sha ?? 'none'}, HEAD ${sha})`)
  if (typeof rec.reviewer_agent_id !== 'string' || !rec.reviewer_agent_id.trim()) gaps.push('empty reviewer_agent_id')
  const v = rec.verdicts && typeof rec.verdicts === 'object' ? rec.verdicts : {}
  for (let i = 1; i <= bullets.length; i++) {
    const x = v[String(i)]
    if (x === undefined) gaps.push(`missing verdict for rule ${i}`)
    else if (!VERDICTS.includes(x)) gaps.push(`rule ${i}: verdict "${x}" is not complies|violates|not-verified`)
    else if (x === 'violates') gaps.push(`rule ${i} is violated: ${bullets[i - 1].slice(0, 80)}`)
  }

  return gaps
}

// Comments of the maintainer not yet acknowledged: [{id, url}]. ids are kind-prefixed (issue:, review-comment:, review:).
// A seen entry counts as an ack only with `added` (integer >= 1) or `none` (non-empty reason); bare ids from older records do not.
export const isAck = e => !!e && typeof e === 'object' && ((Number.isInteger(e.added) && e.added >= 1) || (typeof e.none === 'string' && e.none.trim() !== ''))

export function newMaintainerComments(repo, pr, maintainer, seen, run = defaultRun) {
  const out = []
  const acked = new Set(seen.filter(isAck).map(e => e.id))
  for (const [kind, path] of [['issue', `issues/${pr}/comments`], ['review-comment', `pulls/${pr}/comments`], ['review', `pulls/${pr}/reviews`]]) {
    const jq = `.[] | select(.user.login == "${maintainer}") | "\\(.id)\\t\\(.html_url)"`
    const r = run(['gh', 'api', '--paginate', `repos/${repo}/${path}`, '--jq', jq])
    if (r.code !== 0) continue
    for (const line of r.stdout.split('\n')) {
      const [id, url] = line.split('\t')
      if (id && !acked.has(`${kind}:${id}`)) out.push({ id: `${kind}:${id}`, url: url ?? '' })
    }
  }

  return out
}

const TOKEN = String.raw`("[^"]*"|'[^']*'|\S+)`
const unquote = s => s.replace(/^(["'])(.*)\1$/, '$2')
const repoOfUrl = url => {
  const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\s*$/.exec(url.trim())

  return m ? `${m[1]}/${m[2]}` : undefined
}

// Fills in variables the command itself sets (R=a/b; gh issue comment 9 -R $R). A value like $(...) stays unresolved.
export function expandVars(command) {
  const vars = new Map()
  for (const m of command.matchAll(/(?:^|[;&|\n])\s*(?:export\s+)?([A-Za-z_]\w*)=("[^"]*"|'[^']*'|[^\s;&|]*)/g)) {
    const v = unquote(m[2])
    if (/^[\w./:-]+$/.test(v)) vars.set(m[1], v)
    else vars.delete(m[1])
  }

  return command.replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, a, b) => vars.get(a ?? b) ?? all)
}

// Which post the command makes: {repo, pr|null, kind}, or null for anything else.
export function postTarget(rawCommand, cwd, run = defaultRun) {
  const command = expandVars(rawCommand)
  let kind
  let pr = null
  let m
  if ((m = /\bgh\s+pr\s+(create|edit|comment|review)\b(?:\s+(\d+))?/.exec(command))) {
    kind = m[1] === 'create' ? 'create' : 'pr'
    if (m[2]) pr = m[2]
  } else if ((m = /\bgh\s+issue\s+comment\b(?:\s+(\d+))?/.exec(command))) {
    kind = 'issue'
    if (m[1]) pr = m[1]
  } else if (/\bgh\s+api\b/.test(command) && /(?:-X|--method)[\s=]*(?:POST|PATCH)\b|\s(?:-f|-F|--field|--raw-field)[\s=]/i.test(command)) {
    const a = /\brepos\/[\w.-]+\/[\w.-]+\/(?:issues|pulls)\/(\d+)\/(?:comments|reviews)\b/.exec(command)
    if (!a) return null
    kind = 'api'
    pr = a[1]
  } else if (/\bgit\b[^|;&\n]*\bpush\b/.test(command)) kind = 'push'
  else return null

  const flag = new RegExp(String.raw`(?:\s-R[\s=]+|\s--repo[\s=]+)${TOKEN}`).exec(command)?.[1]
  const flagRepo = flag && unquote(flag).replace(/^https?:\/\/github\.com\//, '')
  let repo = flagRepo && /^[\w.-]+\/[\w.-]+$/.test(flagRepo) ? flagRepo : undefined
  repo ??= /\brepos\/([\w.-]+\/[\w.-]+)/.exec(command)?.[1]
  if (!repo) {
    for (const remote of ['upstream', 'origin']) {
      const r = run(['git', '-C', cwd, 'remote', 'get-url', remote], cwd)
      if (r.code === 0 && (repo = repoOfUrl(r.stdout))) break
    }
  }
  if (!repo) return null
  if (kind === 'push') {
    const b = run(['git', '-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], cwd).stdout.trim()
    const l = b && b !== 'HEAD' ? run(['gh', 'pr', 'list', '-R', repo, '--head', b, '--state', 'open', '--json', 'number', '--jq', '.[0].number'], cwd).stdout.trim() : ''
    if (!/^\d+$/.test(l)) return null
    pr = l
  }

  return { repo, pr, kind }
}

// The commit the check record must name.
export function headSha(target, cwd, run = defaultRun) {
  const local = () => run(['git', '-C', cwd, 'rev-parse', 'HEAD'], cwd).stdout.trim()
  if (target.kind === 'create' || target.kind === 'push' || !target.pr) return local()
  const r = run(['gh', 'pr', 'view', target.pr, '-R', target.repo, '--json', 'headRefOid', '--jq', '.headRefOid'], cwd)

  return r.stdout.trim() || local()
}

export const checkPath = (dir, sha) => join(dir, 'checks', `${sha}.json`)
export const seenPath = dir => join(dir, 'checks', 'comments-seen.json')
export const readSeen = dir => {
  try { return JSON.parse(readFileSync(seenPath(dir), 'utf8')) } catch { return [] }
}

export function writeJson(file, data) {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`)
}

export const RULE_BIN = fileURLToPath(new URL('../bin/rule.mjs', import.meta.url))

// Gaps of the check record for sha in the rules folder; a missing or unreadable record is one gap naming the file.
export function recordGaps(dir, sha) {
  const file = checkPath(dir, sha)
  if (!existsSync(file)) return [`no check record ${file}`]
  try { return validRecord(JSON.parse(readFileSync(file, 'utf8')), ruleBullets(dir), sha) } catch { return [`unreadable check record ${file}`] }
}

// Refusal text for a post to a gated maintainer repo, or null. Fails open on anything unreadable.
// The checkout a command acts on: a leading `cd DIR &&` or `git -C DIR`, else the session cwd.
export function commandCwd(command, cwd) {
  const m = /^\s*cd\s+("[^"]+"|'[^']+'|\S+)\s*&&/.exec(command) ?? /\bgit\s+-C\s+("[^"]+"|'[^']+'|\S+)/.exec(command)
  if (!m) return cwd
  const d = m[1].replace(/^(["'])(.*)\1$/, '$2').replace(/^~(?=\/|$)/, process.env.HOME ?? '~')

  return isAbsolute(d) ? d : resolve(cwd, d)
}

export function complianceGate(command, sessionCwd, agentId, run = defaultRun) {
  void agentId
  const cwd = commandCwd(command, sessionCwd)
  const t = postTarget(command, cwd, run)
  if (!t) return null
  const [owner, name] = t.repo.split('/')
  const dir = gatedProject({ owner, name })
  if (!dir) return null
  const sha = headSha(t, cwd, run)
  const gaps = recordGaps(dir, sha)
  if (gaps.length) {
    return `Compliance gate (#552): ${t.repo} has maintainer rules and HEAD ${sha.slice(0, 8)} has no valid check record. Gaps: ${gaps.join('; ')}. Fix: start a fresh reviewer helper; it runs \`node ${RULE_BIN} check --cwd ${cwd}\`, judges each rule against \`git diff <base>...HEAD\` and the PR body, then runs \`node ${RULE_BIN} check --cwd ${cwd} --record <file>\`.`
  }
  if (t.pr) {
    const fresh = newMaintainerComments(t.repo, t.pr, maintainerOf(dir), readSeen(dir), run)
    if (fresh.length) {
      return `Compliance gate (#552): ${fresh.length} maintainer comment(s) on ${t.repo}#${t.pr} not read yet: ${fresh.map(c => c.url).join(' ')}. For each, run \`node ${RULE_BIN} add\` for any new rule the maintainer states, then \`node ${RULE_BIN} ack-comments --pr ${t.pr} --repo ${t.repo} --added <n>\` (rules added) or \`--none "<why>"\`.`
    }
  }

  return null
}
