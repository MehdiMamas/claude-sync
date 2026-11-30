# personal-rules

Personal rules per repo or owner, injected at session start and edited with `bin/rule.mjs`.

## Compliance gate (gate.json)

A project folder with a `gate.json` (`{"maintainer":"<login>"}`) marks a repo whose maintainer sets rules. A Bash call that posts to it (`gh pr create|edit|comment|review`, `gh issue comment`, `gh api` writes to comments or reviews, `git push` on a branch with an open PR) is refused until a fresh reviewer helper has recorded `checks/<head sha>.json` with `rule.mjs check --record` (every rule numbered, none violated; the hook stamps `--agent` from the call's agent id, `e.agentId`, so the author session cannot record). It is also refused while the maintainer has comments not yet read: add any new rule they state, then run `rule.mjs ack-comments --pr N --repo OWNER/NAME --added <n>` (n = rules added, at least 1) or `--none "<why>"` (no new rule). A bare ack is refused.
