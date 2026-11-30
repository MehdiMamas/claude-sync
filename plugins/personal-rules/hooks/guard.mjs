#!/usr/bin/env node
// PreToolUse hook (Write/Edit): refuses a write to a project rule file that would not sync between the user's PCs. Never prompts (#497).
import { relative, resolve } from 'node:path'
import { isLocalRule } from '../lib/personal.mjs'

try {
  let raw = ''
  for await (const c of process.stdin) raw += c
  const { cwd = process.cwd(), tool_input: input } = JSON.parse(raw)
  const file = resolve(cwd, input?.file_path || '')
  const rel = relative(cwd, file).split('\\').join('/')
  if (/(^|\/)CLAUDE\.local\.md$/.test(file) || isLocalRule(cwd, rel)) {
    const reason = 'Refused: personal per-project rules go to personal-rules so they sync between PCs (74b6409). Use the personal-rule skill.'
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })}\n`)
  }
} catch {
  // never block on an error
}
