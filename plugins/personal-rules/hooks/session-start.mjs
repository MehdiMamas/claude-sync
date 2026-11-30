#!/usr/bin/env node
// SessionStart hook: injects the user's personal rules for the cwd's GitHub repo and owner. Silent on no match or any error.
import { buildContext, localRuleFiles, localRulesNote, personalDir } from '../lib/personal.mjs'
import { pull } from '../lib/sync.mjs'

try {
  let raw = ''
  for await (const c of process.stdin) raw += c
  let cwd = process.cwd()
  try { cwd = JSON.parse(raw).cwd || cwd } catch { /* no stdin json */ }
  pull(personalDir()) // 3 s cap inside, skipped when the dir is not a clone, never throws
  const local = localRuleFiles(cwd)
  const text = [buildContext(cwd), local.length && localRulesNote(local)].filter(Boolean).join('\n\n')
  if (text) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } })}\n`)
} catch {
  // never block a session start
}
