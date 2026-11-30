#!/usr/bin/env node
// usage: rule.mjs <add|change|remove|list|path> [--owner] [--cwd DIR] [--repo-id N --owner-id N --login L [--repo NAME]] [args]
//   check [--record FILE --agent ID] | ack-comments --pr N --repo OWNER/NAME (--added N | --none "why")   (compliance gate, #552)
//   add "<rule>" | change <number|text> "<new rule>" | remove <number|text> | list | path
import { addRule, buildContext, editRule, findOwnerBase, findProjectDir, listRules, locateAll, lookupIds, personalDir, remotesOf } from '../lib/personal.mjs'
import { pushAfterEdit } from '../lib/sync.mjs'
import { complianceGate, checkPath, gatedProject, readSeen, ruleBullets, newMaintainerComments, maintainerOf, seenPath, validRecord, writeJson } from '../lib/gate.mjs'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const flags = {}
const pos = []
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--owner') flags.owner = true
  else if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[++i]
  else pos.push(argv[i])
}
const [cmd, ...rest] = pos
if (cmd === 'gate') {
  // gate --cwd DIR --command <base64> [--agent ID]: refusal text on stdout and exit 2, else silent exit 0 (#552)
  const refusal = complianceGate(Buffer.from(flags.command ?? '', 'base64').toString('utf8'), flags.cwd || process.cwd(), flags.agent)
  if (refusal) { console.log(refusal); process.exit(2) }
  process.exit(0)
}
const die = m => { console.error(`personal-rule: ${m}`); process.exit(1) }

const dir = personalDir()
// same lookup as the session hook: any remote (origin, upstream of a fork) whose rules folder exists wins, else origin
const cwd = flags.cwd || process.cwd()
const found = flags.login ? [] : locateAll(cwd)
const hit = found.find(f => (flags.owner ? f.obase : f.pdir))
const repo = flags.login ? { owner: flags.login, name: flags.repo ?? '' } : (hit?.repo ?? remotesOf(cwd)[0])
if (!repo) die('this folder has no GitHub remote')
const ids = flags['owner-id'] ? { ownerId: flags['owner-id'], repoId: flags['repo-id'] } : (hit?.ids ?? lookupIds(repo))
const idsOf = () => ids ?? die('could not look up the GitHub ids (is gh signed in and online?). Pass --repo-id/--owner-id/--login to give them.')

let base
if (flags.owner) {
  base = findOwnerBase(dir, ids, repo) ?? (cmd === 'add' ? join(dir, 'owners', `${idsOf().ownerId}-${repo.owner}`) : null)
} else {
  const p = findProjectDir(dir, ids, repo) ?? (cmd === 'add' ? join(dir, 'projects', `${idsOf().repoId}-${repo.owner}__${repo.name}`) : null)
  base = p && join(p, 'rules')
}
if (!base && cmd !== 'list' && cmd !== 'path' && cmd !== 'show') die('no rules file here yet')

const pushed = what => {
  const r = pushAfterEdit(dir, `personal-rules: ${what} rule`)
  if (!r.ok) console.log(`warning: the rule is saved here but not pushed (${r.error}); it syncs on the next edit`)
}

try {
  if (cmd === 'add') {
    if (!rest[0]) die('give the rule text')
    const r = addRule(base, rest[0], dir)
    console.log(`added to ${r.file}`)
    r.warnings.forEach(w => console.log(`warning: ${w}`))
    pushed('add')
  } else if (cmd === 'change') {
    if (rest.length < 2) die('change <number|text> "<new rule>"')
    console.log(`changed in ${editRule(base, rest[0], rest[1]).file}`)
    pushed('change')
  } else if (cmd === 'remove') {
    if (!rest[0]) die('remove <number|text>')
    console.log(`removed "${editRule(base, rest[0]).was}"`)
    pushed('remove')
  } else if (cmd === 'list') {
    console.log(base ? listRules(base).join('\n') || '(no rules)' : '(no rules)')
  } else if (cmd === 'path') {
    console.log(base ?? '(none yet)')
  } else if (cmd === 'show') {
    console.log(buildContext(flags.cwd || process.cwd()) || '(nothing loaded here)')
  } else if (cmd === 'check') {
    // any remote may be the gated one (a fork's upstream), as in postTarget (#552)
    const gdir = [repo, ...found.map(f => f.repo), ...remotesOf(cwd)].map(r => r && gatedProject(r, { dir })).find(Boolean) ?? die('this repo has no gate.json')
    const sha = execFileSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim()
    const bullets = ruleBullets(gdir)
    if (!flags.record) {
      bullets.forEach((b, i) => console.log(`${i + 1}. ${b}`))
      console.log(JSON.stringify({ sha, reviewer_agent_id: '', verdicts: Object.fromEntries(bullets.map((_, i) => [String(i + 1), 'complies|violates|not-verified'])) }, null, 2))
    } else {
      if (!flags.agent) die('only a reviewer subagent can record a check (no agent id)')
      const rec = { ...JSON.parse(readFileSync(flags.record, 'utf8')), reviewer_agent_id: flags.agent }
      const gaps = validRecord(rec, bullets, sha)
      if (gaps.length) die(`record refused: ${gaps.join('; ')}`)
      writeJson(checkPath(gdir, sha), rec)
      console.log(`recorded ${checkPath(gdir, sha)}`)
    }
  } else if (cmd === 'ack-comments') {
    const usage = 'ack-comments --pr N --repo OWNER/NAME (--added N | --none "why")'
    if (!flags.pr || !flags.repo) die(usage)
    const added = flags.added === undefined ? undefined : Number(flags.added)
    const none = typeof flags.none === 'string' ? flags.none.trim() : undefined
    if ((added === undefined) === (none === undefined) || (added !== undefined && !(Number.isInteger(added) && added >= 1)) || (none !== undefined && !none)) die(usage)
    const [o, n] = flags.repo.split('/')
    const gdir = gatedProject({ owner: o, name: n }, { dir }) ?? die('that repo has no gate.json')
    const seen = readSeen(gdir)
    const fresh = newMaintainerComments(flags.repo, flags.pr, maintainerOf(gdir), seen)
    writeJson(seenPath(gdir), [...seen.filter(e => !fresh.some(c => c.id === (e?.id ?? e))), ...fresh.map(c => ({ id: c.id, ...(added !== undefined ? { added } : { none }) }))])
    console.log(`acknowledged ${fresh.length} comment(s)`)
  } else die('commands: add, change, remove, list, path, show, check, ack-comments')
} catch (e) {
  die(e.message)
}
