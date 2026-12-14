# Accelerate

Agent skills for shipping faster without losing track of what's shipping.

| Skill | What it does |
| --- | --- |
| [`human-review`](skills/human-review/) | Turns a branch, PR, or uncommitted work into one self-contained HTML page (annotated diffs, before/after wireframes, data-model and API summaries, a reading order, and a comment loop back to the agent) so a person can review it in minutes. |
| [`change-review`](skills/change-review/) | Finds the defects in everything a worktree has changed, before a pull request. Two independent reviewers (Claude and Codex, run headless and read-only) report facts, fixed rules withhold what is minor or outside the change, and a checker confirms the rest. The report says what to fix, what to ask you about first, which older problems to offer you as follow-ups, and what was withheld, so an agent can act on it without you reading it first. |

Each skill is self-contained: everything it needs at runtime is in its folder.

## Install

### As a Claude Code plugin

```
/plugin marketplace add MattFlower/accelerate
/plugin install accelerate@accelerate
```

Plugin skills are namespaced, so the skills are invoked as
`/accelerate:human-review` and `/accelerate:change-review`. Claude also picks
them up when you ask: `human-review` for a page that helps you understand a
change, `change-review` for a hunt for defects before a pull request.

### As a standalone skill

Copy the skill folder into your personal or project skills directory:

```bash
cp -R skills/human-review ~/.claude/skills/
```

```bash
cp -R skills/human-review .claude/skills/
```

The first command installs it for you; the second installs it for one project.
Either way it's invoked as `/human-review`. The same goes for
`skills/change-review`, invoked as `/change-review`.

## Requirements

- Bun or Node.js 18+ (either works)
- git
- The GitHub CLI (`gh`), only for `human-review` of pull requests by number
- Claude Code (`claude`) or Codex (`codex`), for `change-review`'s reviewers
  (both is better)
