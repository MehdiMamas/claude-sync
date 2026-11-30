import type { Register } from 'claude-code'
import { isPostShape, stampAgent } from './logic.ts'

export const register: Register = on => {
  on('tool.call', async ($, e, next) => {
    try {
      if (e.tool !== 'Bash' && e.tool !== 'Skill' && !['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(e.tool)) return next(e)
      const input = e as unknown as Record<string, unknown>
      // Rule-file guard (#546) is off: any session may edit the rule files when the owner asks (owner 2026-11-26).
      if (e.tool === 'Bash' && typeof input.command === 'string') {
        // The hook context carries the subagent id as e.agentId (undefined in the main session).
        const agentId = (e as unknown as { agentId?: string }).agentId
        const stamped = stampAgent(input.command, agentId)
        if (stamped && 'deny' in stamped) return { deny: stamped.deny }
        if (isPostShape(input.command)) {
          const cwd = await $.session.cwd()
          const bin = new URL('../bin/rule.mjs', import.meta.url).pathname
          const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(input.command)))
          const r = await $.process.run(['node', bin, 'gate', '--cwd', cwd, '--command', b64, ...(agentId ? ['--agent', agentId] : [])], { timeoutMs: 30000 })
          if (r.exitCode === 2) return { deny: r.stdout.trim() }
        }
        if (stamped && 'command' in stamped) return next({ ...e, command: stamped.command } as typeof e)
      }
    } catch {
      // A broken guard must never block work.
    }

    return next(e)
  }).catch(($, e, next) => next(e))
}
