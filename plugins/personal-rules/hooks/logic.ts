// Pure logic for the rules-department guard (#546). No I/O: register.ts feeds it the event, home and whether the cwd is allowed.
export const reason = (path: string) =>
  `Rule changes are made in the group repo (${path}), not from this project: open that repo and edit the rule there.`

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const RULE_SKILLS = new Set(['group-memory', 'personal-rule', 'personal-rules:personal-rule'])
const RULE_NAMES = /(^|\/)(CLAUDE|AGENTS|rules)\.md$/
const slash = (p: string) => p.split(String.fromCharCode(92)).join('/')

// True when the origin URL is MehdiMamas/(claude|agent)-sync-data or MehdiMamas/(claude|agent)-sync.
export function isRulesRemote(url: string): boolean {
  return /github\.com[:/]MehdiMamas\/(claude|agent)-sync(-data)?(\.git)?\/?\s*$/i.test(url.trim())
}

// The rules-repo checkout path when <home>/Projects/claude-sync-data exists with a rules origin, else undefined (the guard then does not apply).
export async function rulesCheckoutPresent(
  home: string,
  exists: (p: string) => boolean | Promise<boolean>,
  originOf: (p: string) => string | undefined | Promise<string | undefined>,
): Promise<string | undefined> {
  const path = `${slash(home).replace(/\/$/, '')}/Projects/claude-sync-data`
  if (!(await exists(path))) return undefined
  const origin = await originOf(path)

  return origin !== undefined && isRulesRemote(origin) ? path : undefined
}

function isRuleFile(path: string, home: string): boolean {
  const p = slash(path).replace(/^~(?=\/|$)/, slash(home))
  const h = slash(home).replace(/\/$/, '')
  if (p === `${h}/.claude/CLAUDE.md`) return true
  if (p.startsWith(`${h}/.claude-sync/`) && RULE_NAMES.test(p)) return true

  return p.includes('claude-sync-personal') || p.includes('agent-sync-personal')
}

const OPEN_WRITE = /\bopen\(\s*['"]([^'"]+)['"]\s*,\s*['"][wa]/g

// Drops heredoc bodies so text inside them is never matched.
function stripHeredocs(c: string): string {
  const out: string[] = []
  let tag: string | undefined
  for (const line of c.split('\n')) {
    if (tag !== undefined) {
      if (line.trim() === tag) tag = undefined
      continue
    }
    out.push(line)
    const m = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(line)
    if (m) tag = m[2]
  }

  return out.join('\n')
}

type Tok = { text: string; quoted: boolean }

// Splits into commands of unquoted/quoted words; quoted text is never an operator.
function parseCommands(c: string): Tok[][] {
  const cmds: Tok[][] = []
  let cur: Tok[] = []
  let w = ''
  let has = false
  let quoted = false
  let q = ''
  const word = () => {
    if (has) cur.push({ text: w, quoted })
    w = ''; has = false; quoted = false
  }
  const end = () => {
    word()
    if (cur.length) cmds.push(cur)
    cur = []
  }
  for (const ch of c) {
    if (q) {
      if (ch === q) q = ''
      else w += ch
    } else if (ch === '"' || ch === "'") {
      q = ch; has = true; quoted = true
    } else if (/\s/.test(ch) && ch !== '\n') word()
    else if (ch === '\n' || ch === ';' || ch === '|' || ch === '&') {
      // `>&1` and `2>&1` keep their `&` inside the word
      if (ch === '&' && w.endsWith('>')) { w += ch; has = true } else end()
    } else { w += ch; has = true }
  }
  end()

  return cmds
}

const flagless = (t: Tok[]) => t.filter((x) => x.quoted || !x.text.startsWith('-'))
const isRuleDir = (p: string, home: string) => {
  const x = slash(p).replace(/^~(?=\/|$)/, slash(home))

  return x.includes('claude-sync-personal') || x.includes('agent-sync-personal') || x.startsWith(`${slash(home).replace(/\/$/, '')}/.claude-sync/`)
}

// True when the command itself writes a rule file (redirect target, tee/sed -i/perl -i/mv/cp file, open(...,'w') path, git push from a rule folder).
function writesRuleFile(command: string, home: string): boolean {
  const rule = (p: string) => isRuleFile(p, home)
  for (const m of command.matchAll(OPEN_WRITE)) if (rule(m[1])) return true
  let dir = ''
  for (const cmd of parseCommands(stripHeredocs(command))) {
    const [head, ...rest] = cmd
    const name = head.text.split('/').pop()
    const args = rest.map((x) => x.text)
    for (let i = 0; i < cmd.length; i++) {
      const t = cmd[i]
      if (t.quoted) continue
      const m = /^[^>]*>>?\|?(.*)$/.exec(t.text)
      if (m && !m[1].startsWith('&')) {
        const target = m[1] || cmd[i + 1]?.text
        if (target && rule(target)) return true
      }
    }
    if (name === 'cd' && args[0]) dir = args[0]
    else if (name === 'tee' && flagless(rest).some((x) => rule(x.text))) return true
    else if (name === 'sed' && rest.some((x) => !x.quoted && /^-\w*i/.test(x.text)) && flagless(rest).some((x) => rule(x.text))) return true
    else if (name === 'perl' && rest.some((x) => !x.quoted && /^-\w*i/.test(x.text)) && flagless(rest).some((x) => rule(x.text))) return true
    else if ((name === 'mv' || name === 'cp') && flagless(rest).slice(-1).some((x) => rule(x.text))) return true
    else if (name === 'git' && args.includes('push')) {
      const c = args.indexOf('-C')
      if (isRuleDir(c >= 0 && args[c + 1] ? args[c + 1] : dir, home)) return true
    }
  }

  return false
}

// Reason to refuse, or undefined to allow. `allowedCwd` is true for claude-sync-data / claude-sync checkouts.
export function ruleGuard(a: { tool: string; input: Record<string, unknown>; home: string; allowedCwd: boolean; checkout: string }): string | undefined {
  if (a.allowedCwd) return undefined
  const { tool, input, home } = a
  const REASON = reason(a.checkout)
  if (EDIT_TOOLS.has(tool)) {
    const f = input.file_path ?? input.notebook_path
    return typeof f === 'string' && isRuleFile(f, home) ? REASON : undefined
  }
  if (tool === 'Bash') {
    const c = input.command
    return typeof c === 'string' && writesRuleFile(c, home) ? REASON : undefined
  }
  if (tool === 'Skill') {
    const s = input.skill ?? input.name
    return typeof s === 'string' && RULE_SKILLS.has(s) ? REASON : undefined
  }

  return undefined
}

// Cheap test for the commands that post to GitHub (#552); only these pay for the gate CLI.
export function isPostShape(command: string): boolean {
  return /\bgh\s+(?:pr\s+(?:create|edit|comment|review)|issue\s+comment)\b/.test(command)
    || (/\bgh\s+api\b/.test(command) && /(?:-X|--method)[\s=]*(?:POST|PATCH)\b|\s(?:-f|-F|--field|--raw-field)[\s=]/i.test(command))
    || /\bgit\b[^|;&\n]*\bpush\b/.test(command)
}

// `rule.mjs check --record` must name the reviewer: the hook sets --agent from the call's agent id.
// Returns {command} (stamped), {deny} (author session, no agent id), or null (not a record command).
export function stampAgent(command: string, agentId?: string): { command: string } | { deny: string } | null {
  if (!/\brule\.mjs\s+check\b[^|;&\n]*--record\b/.test(command)) return null
  if (!agentId) return { deny: 'Only a fresh reviewer helper may record a compliance check (#552), never the author session. Start a reviewer with the Agent tool and have it run this command.' }

  return { command: `${command.replace(/\s--agent[\s=]+\S+/g, '')} --agent ${agentId}` }
}
