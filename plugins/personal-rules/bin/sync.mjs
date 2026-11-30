#!/usr/bin/env node
// usage: sync.mjs setup | pull | push "<message>" | status
import { personalDir } from '../lib/personal.mjs'
import { defaultExec, isClone, migrate, pull, pushAfterEdit, setup } from '../lib/sync.mjs'

const [cmd, msg] = process.argv.slice(2)
const dir = personalDir()
const die = m => { console.error(`personal-rules sync: ${m}`); process.exit(1) }
const login = () => {
  const r = defaultExec('gh', ['api', 'user', '-q', '.login'], { timeout: 10000 })

  return r.ok && r.out ? r.out : die(`could not read the GitHub login (${r.err || 'gh not signed in?'})`)
}

if (cmd === 'setup') {
  const who = login()
  const s = setup({ login: who })
  s.log.forEach(l => console.log(l))
  if (!s.ok) process.exit(1)
  migrate({ login: who }).log.forEach(l => console.log(l))
} else if (cmd === 'pull') {
  console.log(pull(dir))
} else if (cmd === 'push') {
  const r = pushAfterEdit(dir, msg || 'personal-rules: update')
  if (!r.ok) die(r.error)
  console.log(r.skipped ? 'skipped: not a git clone' : 'pushed')
} else if (cmd === 'status') {
  if (!isClone(dir)) console.log(`${dir} is not a clone yet: run "node bin/sync.mjs setup"`)
  else console.log(defaultExec('git', ['status', '-sb'], { cwd: dir }).out)
} else die('commands: setup, pull, push "<message>", status')
