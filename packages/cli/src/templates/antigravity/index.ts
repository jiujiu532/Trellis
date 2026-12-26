/**
 * Antigravity template module.
 *
 * Antigravity 1.6.x+ supports workspace customizations under `.agent/` (and
 * `.agents/`):
 * - `.agent/hooks.json` — lifecycle hooks (`SessionStart`, `PreInvocation`,
 *   `PreToolUse` for `run_command` and `invoke_subagent`)
 * - `.agent/hooks/<name>.py` — shared Python hook scripts
 * - `.agent/agents/trellis-<role>.md` — custom subagents invoked via `invoke_subagent`
 * - `.agent/workflows/<name>.md` — slash workflows with YAML frontmatter
 * - `.agent/skills/trellis-<name>/SKILL.md` — auto-triggered and bundled skills
 */

import {
  createTemplateReader,
  type AgentTemplate,
  type HookTemplate,
} from "../template-utils.js";

export type { AgentTemplate, HookTemplate };

const { listMdAgents, getSettings } = createTemplateReader(import.meta.url);

/** Sub-agent definitions (trellis-research, trellis-implement, trellis-check). */
export function getAllAgents(): AgentTemplate[] {
  return listMdAgents();
}

/** Antigravity lifecycle hook config written to `.agent/hooks.json`. */
export function getHooksConfig(): HookTemplate {
  return getSettings("hooks.json");
}
