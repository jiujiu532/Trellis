import { AI_TOOLS } from "../types/ai-tools.js";
import {
  getAllAgents,
  getHooksConfig,
} from "../templates/antigravity/index.js";
import {
  collectSharedHooks,
  collectSkillTemplates,
  resolveBundledSkills,
  resolveCommands,
  resolvePlaceholders,
  resolveSkills,
  wrapWithCommandFrontmatter,
} from "./shared.js";

/**
 * The Antigravity file set — written at init and diffed by `trellis update`.
 * - `.agent/workflows/` — continue + finish-work with YAML frontmatter
 * - `.agent/skills/trellis-{name}/SKILL.md` — auto-triggered & bundled skills
 * - `.agent/agents/trellis-{role}.md` — custom subagents (`model: inherit`)
 * - `.agent/hooks/` + `.agent/hooks.json` — lifecycle hooks (SessionStart,
 *   PreInvocation, PreToolUse for run_command & invoke_subagent)
 */
export function collectAntigravityTemplates(): Map<string, string> {
  const ctx = AI_TOOLS.antigravity.templateContext;
  const files = new Map<string, string>();

  // 1. Workflows (wrapped with YAML frontmatter so Antigravity 1.6.x+ parses cleanly).
  for (const cmd of resolveCommands(ctx)) {
    files.set(
      `.agent/workflows/${cmd.name}.md`,
      wrapWithCommandFrontmatter(cmd.name, cmd.content),
    );
  }

  // 2. Skills (auto-triggered + bundled) → `.agent/skills/`.
  for (const [filePath, content] of collectSkillTemplates(
    ".agent/skills",
    resolveSkills(ctx),
    resolveBundledSkills(ctx),
  )) {
    files.set(filePath, content);
  }

  // 3. Custom subagents → `.agent/agents/`.
  for (const agent of getAllAgents()) {
    files.set(`.agent/agents/${agent.name}.md`, agent.content);
  }

  // 4. Shared Python hooks → `.agent/hooks/`.
  for (const [filePath, content] of collectSharedHooks(
    ".agent/hooks",
    "antigravity",
  )) {
    files.set(filePath, content);
  }

  // 5. Antigravity lifecycle hooks config → `.agent/hooks.json`.
  files.set(".agent/hooks.json", resolvePlaceholders(getHooksConfig().content));

  return files;
}
