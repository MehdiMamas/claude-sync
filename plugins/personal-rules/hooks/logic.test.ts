import { expect, test } from 'claude-code/testing'
import { isPostShape, isRulesRemote, reason, rulesCheckoutPresent, ruleGuard, stampAgent } from './logic.ts'

const home = '/Users/me'
const checkout = '/Users/me/Projects/claude-sync-data'
const REASON = reason(checkout)
const g = (tool: string, input: Record<string, unknown>, allowedCwd = false) => ruleGuard({ tool, input, home, allowedCwd, checkout })

test('remote check', () => {
  expect(isRulesRemote('https://github.com/MehdiMamas/claude-sync-data.git\n')).toBe(true)
  expect(isRulesRemote('git@github.com:MehdiMamas/claude-sync.git')).toBe(true)
  expect(isRulesRemote('git@github.com:MehdiMamas/agent-sync-data.git')).toBe(true)
  expect(isRulesRemote('https://github.com/MehdiMamas/other.git')).toBe(false)
})
test('refuses edits to global CLAUDE.md', () => {
  for (const t of ['Edit', 'Write', 'MultiEdit']) expect(g(t, { file_path: '/Users/me/.claude/CLAUDE.md' })).toBe(REASON)
  expect(g('NotebookEdit', { notebook_path: '/Users/me/.claude/CLAUDE.md' })).toBe(REASON)
  expect(g('Edit', { file_path: '~/.claude/CLAUDE.md' })).toBe(REASON)
})
test('refuses claude-sync rule files and personal clones', () => {
  expect(g('Edit', { file_path: '/Users/me/.claude-sync/groups/x/CLAUDE.md' })).toBe(REASON)
  expect(g('Write', { file_path: '/Users/me/.claude-sync/personal/rules.md' })).toBe(REASON)
  expect(g('Edit', { file_path: '/Users/me/.claude-sync/a/AGENTS.md' })).toBe(REASON)
  expect(g('Edit', { file_path: '/Users/me/x/claude-sync-personal/p/rules.md' })).toBe(REASON)
})
test('refuses Bash writes to rule files', () => {
  for (const c of ['echo x >> ~/.claude/CLAUDE.md', 'sed -i "" s/a/b/ ~/.claude/CLAUDE.md', 'tee ~/.claude/CLAUDE.md', 'perl -pi -e 1 ~/.claude/CLAUDE.md',
    "python3 -c \"open('/Users/me/.claude/CLAUDE.md','w')\"", 'mv a ~/.claude/CLAUDE.md', 'cp a ~/.claude-sync/groups/g/CLAUDE.md', 'cd ~/.claude-sync/claude-sync-personal && git push'])
    expect(g('Bash', { command: c })).toBe(REASON)
})
test('refuses Bash writes through a redirect, sed -i or cp onto a rule file', () => {
  for (const c of ['echo x > ~/.claude/CLAUDE.md', 'echo x >~/.claude/CLAUDE.md', 'cat a | tee -a ~/.claude/CLAUDE.md', 'sed -i.bak s/a/b/ ~/.claude/CLAUDE.md', 'cp -f a ~/.claude/CLAUDE.md'])
    expect(g('Bash', { command: c })).toBe(REASON)
})
test('allows a heredoc script that only mentions a rule file', () => {
  const c = "cat > /tmp/s.mjs <<'EOF'\nconst f = () => 1 // reads ~/.claude/CLAUDE.md\nEOF\nnode /tmp/s.mjs"
  expect(g('Bash', { command: c })).toBeUndefined()
  expect(g('Bash', { command: 'grep foo ~/.claude/CLAUDE.md > /tmp/out.txt' })).toBeUndefined()
  expect(g('Bash', { command: 'echo "see ~/.claude/CLAUDE.md => x" > notes.txt' })).toBeUndefined()
  expect(g('Bash', { command: 'git push origin f' })).toBeUndefined()
})
test('refuses rule skills', () => {
  for (const s of ['group-memory', 'personal-rule', 'personal-rules:personal-rule']) expect(g('Skill', { skill: s })).toBe(REASON)
})
test('allows inside the rules checkouts', () => {
  expect(g('Edit', { file_path: '/Users/me/.claude/CLAUDE.md' }, true)).toBeUndefined()
  expect(g('Skill', { skill: 'group-memory' }, true)).toBeUndefined()
  expect(g('Bash', { command: 'echo x >> ~/.claude/CLAUDE.md' }, true)).toBeUndefined()
})
test('never refuses reads', () => {
  expect(g('Read', { file_path: '/Users/me/.claude/CLAUDE.md' })).toBeUndefined()
  expect(g('Bash', { command: 'cat ~/.claude/CLAUDE.md' })).toBeUndefined()
  expect(g('Bash', { command: 'grep foo ~/.claude/CLAUDE.md' })).toBeUndefined()
})
test('project CLAUDE.md, AGENTS.md, memory and other skills stay editable', () => {
  expect(g('Edit', { file_path: '/Users/me/Projects/app/CLAUDE.md' })).toBeUndefined()
  expect(g('Edit', { file_path: '/Users/me/Projects/app/AGENTS.md' })).toBeUndefined()
  expect(g('Write', { file_path: '/Users/me/.claude/projects/-x/memory/MEMORY.md' })).toBeUndefined()
  expect(g('Edit', { file_path: '/Users/me/.claude-sync/groups/x/settings.json' })).toBeUndefined()
  expect(g('Skill', { skill: 'init' })).toBeUndefined()
  expect(g('Bash', { command: 'echo x > notes.txt' })).toBeUndefined()
})

test('post shapes for the compliance gate', () => {
  for (const c of ['gh pr create --title x', 'gh pr comment 3 -b x', 'gh pr edit 3', 'gh pr review 3', 'gh issue comment 4 -b x', 'gh api repos/o/r/issues/1/comments -f body=x', 'git push origin f']) expect(isPostShape(c)).toBe(true)
  for (const c of ['ls', 'gh pr view 3', 'gh api repos/o/r/issues/1/comments', 'git status']) expect(isPostShape(c)).toBe(false)
})
test('stampAgent stamps the reviewer and refuses the author session', () => {
  expect(stampAgent('ls', 'a')).toBe(null)
  expect(stampAgent('node r/rule.mjs check --record f.json', undefined)).toHaveProperty('deny')
  expect(stampAgent('node r/rule.mjs check --record f.json --agent evil', 'a1')).toEqual({ command: 'node r/rule.mjs check --record f.json --agent a1' })
})
test('reason names the found path', () => {
  expect(reason('/x/rules')).toContain('project_dir /x/rules,')
  expect(reason('/x/rules')).not.toContain('~/Projects')
})
test('rulesCheckoutPresent', async () => {
  const dir = '/Users/me/Projects/claude-sync-data'
  expect(await rulesCheckoutPresent(home, () => false, () => 'https://github.com/MehdiMamas/claude-sync-data.git')).toBeUndefined()
  expect(await rulesCheckoutPresent(home, (p) => p === dir, () => 'https://github.com/MehdiMamas/claude-sync-data.git')).toBe(dir)
  expect(await rulesCheckoutPresent(home, () => true, () => 'https://github.com/MehdiMamas/other.git')).toBeUndefined()
  expect(await rulesCheckoutPresent(home, () => true, () => undefined)).toBeUndefined()
})
