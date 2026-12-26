/**
 * Integration tests for Antigravity 1.6.x+ lifecycle hooks, cross-platform
 * handoff hints, rootConversationId subagent sharing, and legacy update cleanup.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, execSync } from "node:child_process";
import { init } from "../../src/commands/init.js";
import { update } from "../../src/commands/update.js";
import { computeHash } from "../../src/utils/template-hash.js";
import { scrubAntigravityHooksJson } from "../../src/utils/uninstall-scrubbers.js";

const PYTHON_CMD = process.platform === "win32" ? "python" : "python3";

const FOREIGN_PROJECT_DIR_VARS = [
  "CLAUDE_PROJECT_DIR",
  "CURSOR_PROJECT_DIR",
  "CODEBUDDY_PROJECT_DIR",
  "FACTORY_PROJECT_DIR",
  "GEMINI_PROJECT_DIR",
  "QODER_PROJECT_DIR",
  "KIRO_PROJECT_DIR",
  "COPILOT_PROJECT_DIR",
  "TRAE_PROJECT_DIR",
  "ZCODE_PROJECT_DIR",
] as const;

function runHook(
  hookRelPath: string,
  cwd: string,
  payload: Record<string, unknown>,
  envExtra: Record<string, string> = {},
): string {
  const foreignKeys = new Set<string>(FOREIGN_PROJECT_DIR_VARS);
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !foreignKeys.has(k)),
  );
  return execFileSync(PYTHON_CMD, [hookRelPath], {
    cwd,
    input: JSON.stringify(payload),
    encoding: "utf-8",
    env: {
      ...cleanEnv,
      PYTHONIOENCODING: "utf-8",
      ...envExtra,
    },
  }).trim();
}

function initGitRepo(dir: string, branch = "feat/ag-test"): void {
  execSync("git init -q", { cwd: dir });
  execSync('git config user.email "test@example.com"', { cwd: dir });
  execSync('git config user.name "Test User"', { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# Test\n", "utf-8");
  execSync("git add README.md", { cwd: dir });
  execSync('git commit -q -m "init"', { cwd: dir });
  execSync(`git checkout -q -b ${branch}`, { cwd: dir });
}

describe("Antigravity 1.6.x lifecycle hooks integration", () => {
  let tmpBase: string;
  let repoDir: string;
  let originalCwd: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-agy-test-"));
    // Include both spaces and Chinese characters (mirrors Windows repos like
    // `DMGHG PC` and `漫画下载\manga_scraper`).
    repoDir = path.join(tmpBase, "DMGHG PC 漫画");
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir, "feat/overview-ops");

    process.chdir(repoDir);
    await init({ yes: true, antigravity: true, user: "jiujiu" });
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it("SessionStart emits strict protojson injectSteps from relative .agent CWD and surfaces non-binding handoff hints", () => {
    // Seed a branch task + a recent Claude session pointing to its parent task.
    const parentDir = path.join(
      repoDir,
      ".trellis",
      "tasks",
      "12-25-parent-plan",
    );
    const childDir = path.join(
      repoDir,
      ".trellis",
      "tasks",
      "12-25-child-impl",
    );
    fs.mkdirSync(parentDir, { recursive: true });
    fs.mkdirSync(childDir, { recursive: true });
    fs.writeFileSync(
      path.join(parentDir, "task.json"),
      JSON.stringify({
        id: "parent-plan",
        title: "总规划任务",
        status: "planning",
        branch: null,
      }),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(childDir, "task.json"),
      JSON.stringify({
        id: "child-impl",
        title: "子实现任务",
        status: "in_progress",
        branch: "feat/overview-ops",
        parent: "12-25-parent-plan",
      }),
      "utf-8",
    );
    const sessionsDir = path.join(
      repoDir,
      ".trellis",
      ".runtime",
      "sessions",
    );
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, "claude_abc-123.json"),
      JSON.stringify({
        platform: "claude",
        last_seen_at: "2026-12-25T12:00:00Z",
        current_task: ".trellis/tasks/12-25-parent-plan",
      }),
      "utf-8",
    );

    // Antigravity invokes hooks with CWD = directory containing hooks.json (`.agent/`).
    const raw = runHook(
      "hooks/session-start.py",
      path.join(repoDir, ".agent"),
      {
        hookEventName: "SessionStart",
        conversationId: "conv-agy-1",
        rootConversationId: "conv-agy-1",
        cwd: repoDir,
        workspacePaths: [repoDir],
      },
    );

    const parsed = JSON.parse(raw) as {
      injectSteps?: { systemMessage?: { systemMessage?: string } }[];
    };
    expect(Object.keys(parsed)).toEqual(["injectSteps"]);
    const msg = parsed.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(msg).toContain("<session-context>");
    expect(msg).toContain("Status: NO ACTIVE TASK");
    expect(msg).toContain("Handoff candidates on branch `feat/overview-ops`");
    expect(msg).toContain(".trellis/tasks/12-25-child-impl");
    expect(msg).toContain("Recent claude session: `.trellis/tasks/12-25-parent-plan`");
    expect(msg).toContain("task.py start <task-dir>");

    // PR #608 invariant: SessionStart must NEVER auto-bind an Antigravity session file.
    expect(
      fs.existsSync(path.join(sessionsDir, "antigravity_conv-agy-1.json")),
    ).toBe(false);
  });

  it("PreInvocation gates on invocationNum == 0, respects lastUserInput skip keyword, and deduplicates across turns", () => {
    const artifactDir = path.join(tmpBase, "artifacts");
    const basePayload = {
      hookEventName: "PreInvocation",
      conversationId: "conv-agy-2",
      rootConversationId: "conv-agy-2",
      cwd: repoDir,
      workspacePaths: [repoDir],
      artifactDirectoryPath: artifactDir,
      lastUserInput: "继续开发概览页面",
    };

    // invocationNum > 0 (tool loop) -> silent `{}`
    const loopOut = runHook(
      "hooks/inject-workflow-state.py",
      path.join(repoDir, ".agent"),
      { ...basePayload, invocationNum: 1 },
    );
    expect(JSON.parse(loopOut)).toEqual({});

    // skip keyword in lastUserInput -> silent `{}`
    const skipOut = runHook(
      "hooks/inject-workflow-state.py",
      path.join(repoDir, ".agent"),
      { ...basePayload, invocationNum: 0, lastUserInput: "no-trellis quick check" },
    );
    expect(JSON.parse(skipOut)).toEqual({});

    // Turn 1 (invocationNum == 0) -> injects <workflow-state> with 3-tier triage
    const turn1 = JSON.parse(
      runHook(
        "hooks/inject-workflow-state.py",
        path.join(repoDir, ".agent"),
        { ...basePayload, invocationNum: 0 },
      ),
    ) as { injectSteps?: { systemMessage?: { systemMessage?: string } }[] };
    const text1 = turn1.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(text1).toContain("<workflow-state>");
    expect(text1).toContain("Status: no_task");
    expect(text1).toContain("Read-only");
    expect(text1).toContain("task-creation consent");

    // Turns 2..6 with unchanged state -> deduplicated (`{}`), turn 7 refreshes (interval=6)
    for (let i = 0; i < 5; i++) {
      const dedupOut = JSON.parse(
        runHook(
          "hooks/inject-workflow-state.py",
          path.join(repoDir, ".agent"),
          { ...basePayload, invocationNum: 0 },
        ),
      );
      expect(dedupOut).toEqual({});
    }
    const refreshTurn = JSON.parse(
      runHook(
        "hooks/inject-workflow-state.py",
        path.join(repoDir, ".agent"),
        { ...basePayload, invocationNum: 0 },
      ),
    ) as { injectSteps?: { systemMessage?: { systemMessage?: string } }[] };
    expect(
      refreshTurn.injectSteps?.[0]?.systemMessage?.systemMessage,
    ).toContain("<workflow-state>");
  });

  it("PreToolUse(run_command) bridges session ticket and shares active task with subagents via rootConversationId", () => {
    const taskDir = path.join(repoDir, ".trellis", "tasks", "12-26-bridge-ok");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify({
        id: "bridge-ok",
        title: "桥接实测",
        status: "planning",
        branch: null,
      }),
      "utf-8",
    );

    // Non-task.py run_command -> emits `{"decision": "allow"}` without creating a ticket.
    const nonTaskOut = JSON.parse(
      runHook(
        "hooks/inject-shell-session-context.py",
        path.join(repoDir, ".agent"),
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-parent-99",
          rootConversationId: "conv-parent-99",
          cwd: repoDir,
          toolCall: {
            id: "call-0",
            name: "run_command",
            args: { CommandLine: "git status -sb" },
          },
        },
      ),
    );
    expect(nonTaskOut).toEqual({ decision: "allow" });
    const ticketsDir = path.join(repoDir, ".trellis", ".runtime", "shell-tickets");
    expect(
      fs.existsSync(ticketsDir) ? fs.readdirSync(ticketsDir) : [],
    ).toEqual([]);

    // Chained PowerShell `;` after `task.py start <ref>` must NOT attach `;` to `task_ref`.
    const startCmd = `${PYTHON_CMD} ./.trellis/scripts/task.py start ".trellis/tasks/12-26-bridge-ok"; Write-Output "done"`;
    const hookOut = JSON.parse(
      runHook(
        "hooks/inject-shell-session-context.py",
        path.join(repoDir, ".agent"),
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-parent-99",
          rootConversationId: "conv-parent-99",
          cwd: repoDir,
          toolCall: {
            id: "call-1",
            name: "run_command",
            args: { CommandLine: startCmd },
          },
        },
      ),
    );
    expect(hookOut).toEqual({ decision: "allow" });

    // Running `task.py start` now consumes the ticket and writes antigravity_conv-parent-99.json.
    execFileSync(
      PYTHON_CMD,
      [".trellis/scripts/task.py", "start", ".trellis/tasks/12-26-bridge-ok"],
      { cwd: repoDir, encoding: "utf-8" },
    );

    const sessionFile = path.join(
      repoDir,
      ".trellis",
      ".runtime",
      "sessions",
      "antigravity_conv-parent-99.json",
    );
    expect(fs.existsSync(sessionFile)).toBe(true);

    // Subagent (different conversationId, same rootConversationId) invokes `task.py current`.
    const currentCmd = `${PYTHON_CMD} ./.trellis/scripts/task.py current --source`;
    runHook(
      "hooks/inject-shell-session-context.py",
      path.join(repoDir, ".agent"),
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-child-777",
        rootConversationId: "conv-parent-99",
        cwd: repoDir,
        toolCall: {
          id: "call-2",
          name: "run_command",
          args: { CommandLine: currentCmd },
        },
      },
    );

    const currentOut = execFileSync(
      PYTHON_CMD,
      [".trellis/scripts/task.py", "current", "--source"],
      { cwd: repoDir, encoding: "utf-8" },
    );
    expect(currentOut).toContain(".trellis/tasks/12-26-bridge-ok");
    expect(currentOut).toContain("session:antigravity_conv-parent-99");
  });

  it("PreToolUse(invoke_subagent) injects implement.jsonl specs for both single-call and batched Antigravity payloads", () => {
    const specFile = path.join(
      repoDir,
      ".trellis",
      "spec",
      "backend",
      "leaf-rule.md",
    );
    fs.mkdirSync(path.dirname(specFile), { recursive: true });
    fs.writeFileSync(specFile, "# Leaf Rule\nNEVER_HARDCODE_SECRET\n", "utf-8");

    const taskDir = path.join(repoDir, ".trellis", "tasks", "12-26-sub-inject");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify({ id: "sub-inject", title: "子代理注入", status: "in_progress" }),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(taskDir, "prd.md"),
      "# PRD\nACCEPTANCE_TOKEN_XYZ\n",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(taskDir, "implement.jsonl"),
      JSON.stringify({
        file: ".trellis/spec/backend/leaf-rule.md",
        reason: "curated leaf",
      }) + "\n",
      "utf-8",
    );
    const sessionsDir = path.join(repoDir, ".trellis", ".runtime", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, "antigravity_conv-sub-1.json"),
      JSON.stringify({
        platform: "antigravity",
        current_task: ".trellis/tasks/12-26-sub-inject",
      }),
      "utf-8",
    );

    // Shape 1: single-call invoke_subagent
    const singleOut = JSON.parse(
      runHook(
        "hooks/inject-subagent-context.py",
        path.join(repoDir, ".agent"),
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-sub-1",
          rootConversationId: "conv-sub-1",
          cwd: repoDir,
          toolCall: {
            id: "sub-1",
            name: "invoke_subagent",
            args: {
              TypeName: "trellis-implement",
              Role: "Implement Agent",
              Prompt: "Implement feature X",
              Model: "inherit",
            },
          },
        },
      ),
    ) as { decision: string; overwrite?: { Prompt?: string } };
    expect(singleOut.decision).toBe("allow");
    expect(singleOut.overwrite?.Prompt).toContain("<!-- trellis-hook-injected -->");
    expect(singleOut.overwrite?.Prompt).toContain("NEVER_HARDCODE_SECRET");
    expect(singleOut.overwrite?.Prompt).toContain("ACCEPTANCE_TOKEN_XYZ");
    expect(singleOut.overwrite?.Prompt).toContain("Implement feature X");

    // Shape 2: batched Subagents list
    const batchOut = JSON.parse(
      runHook(
        "hooks/inject-subagent-context.py",
        path.join(repoDir, ".agent"),
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-sub-1",
          rootConversationId: "conv-sub-1",
          cwd: repoDir,
          toolCall: {
            id: "sub-2",
            name: "invoke_subagent",
            args: {
              Subagents: [
                {
                  TypeName: "trellis-implement",
                  Role: "Worker",
                  Prompt: "Batch implement",
                },
                {
                  TypeName: "research",
                  Role: "Built-in research",
                  Prompt: "Untouched",
                },
              ],
            },
          },
        },
      ),
    ) as {
      decision: string;
      overwrite?: { Subagents?: { TypeName: string; Prompt: string }[] };
    };
    expect(batchOut.decision).toBe("allow");
    expect(batchOut.overwrite?.Subagents?.[0]?.Prompt).toContain(
      "NEVER_HARDCODE_SECRET",
    );
    expect(batchOut.overwrite?.Subagents?.[1]?.Prompt).toBe("Untouched");

    // Non-Trellis subagent -> allow without overwrite
    const passthrough = JSON.parse(
      runHook(
        "hooks/inject-subagent-context.py",
        path.join(repoDir, ".agent"),
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-sub-1",
          rootConversationId: "conv-sub-1",
          cwd: repoDir,
          toolCall: {
            id: "sub-3",
            name: "invoke_subagent",
            args: { TypeName: "self", Role: "Helper", Prompt: "Ping" },
          },
        },
      ),
    ) as { decision: string; overwrite?: unknown };
    expect(passthrough).toEqual({ decision: "allow" });
    // Unbound Antigravity session must NEVER hijack a sole foreign Claude session (PR #608).
    fs.rmSync(path.join(sessionsDir, "antigravity_conv-sub-1.json"));
    fs.writeFileSync(
      path.join(sessionsDir, "claude_other-window.json"),
      JSON.stringify({
        platform: "claude",
        current_task: ".trellis/tasks/12-26-sub-inject",
      }),
      "utf-8",
    );
    const isolatedOut = JSON.parse(
      runHook(
        "hooks/inject-subagent-context.py",
        path.join(repoDir, ".agent"),
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-unbound-agy",
          rootConversationId: "conv-unbound-agy",
          cwd: repoDir,
          toolCall: {
            id: "sub-4",
            name: "invoke_subagent",
            args: {
              TypeName: "trellis-implement",
              Role: "Implement Agent",
              Prompt: "Should not inherit Claude task",
            },
          },
        },
      ),
    ) as { decision: string; overwrite?: unknown };
    expect(isolatedOut).toEqual({ decision: "allow" });
  });

  it("foreign *_PROJECT_DIR env vars do not hijack Antigravity hooks and pure Antigravity task.py create scaffolds JSONL", () => {
    // Lingering CLAUDE_PROJECT_DIR pointing elsewhere must NOT hijack Antigravity hooks.
    const wrongDir = path.join(tmpBase, "not-a-repo");
    fs.mkdirSync(wrongDir, { recursive: true });
    const sessionRaw = runHook(
      "hooks/session-start.py",
      path.join(repoDir, ".agent"),
      {
        hookEventName: "SessionStart",
        conversationId: "conv-env-test",
        rootConversationId: "conv-env-test",
        cwd: repoDir,
        workspacePaths: [wrongDir, repoDir],
      },
      { CLAUDE_PROJECT_DIR: wrongDir },
    );
    const sessionParsed = JSON.parse(sessionRaw) as {
      injectSteps?: { systemMessage?: { systemMessage?: string } }[];
    };
    expect(Object.keys(sessionParsed)).toEqual(["injectSteps"]);
    expect(sessionParsed.injectSteps?.[0]?.systemMessage?.systemMessage).toContain(
      "<session-context>",
    );

    const preInvRaw = runHook(
      "hooks/inject-workflow-state.py",
      path.join(repoDir, ".agent"),
      {
        hookEventName: "PreInvocation",
        invocationNum: "0",
        conversationId: "conv-env-test",
        rootConversationId: "conv-env-test",
        cwd: repoDir,
        workspacePaths: [wrongDir, repoDir],
        lastUserInput: "继续干活",
      },
      { CLAUDE_PROJECT_DIR: wrongDir },
    );
    const preInvParsed = JSON.parse(preInvRaw) as {
      injectSteps?: { systemMessage?: { systemMessage?: string } }[];
    };
    expect(Object.keys(preInvParsed)).toEqual(["injectSteps"]);
    expect(preInvParsed.injectSteps?.[0]?.systemMessage?.systemMessage).toContain(
      "<workflow-state>",
    );

    // Pure Antigravity project (`task.py create`) must scaffold implement.jsonl + check.jsonl.
    const createOut = execFileSync(
      PYTHON_CMD,
      [
        ".trellis/scripts/task.py",
        "create",
        "Pure Antigravity Task",
        "--slug",
        "pure-agy",
        "--description",
        "Verify Antigravity JSONL scaffolding",
      ],
      { cwd: repoDir, encoding: "utf-8" },
    );
    const createdRel = createOut.trim().split(/\r?\n/).pop()?.trim() ?? "";
    const createdAbs = path.isAbsolute(createdRel)
      ? createdRel
      : path.join(repoDir, createdRel);
    expect(fs.existsSync(path.join(createdAbs, "implement.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(createdAbs, "check.jsonl"))).toBe(true);
  });

  it("trellis update cleans up pristine legacy .agent/workflows/start.md while keeping tracked-modified or untracked start.md intact", async () => {
    const startPath = path.join(repoDir, ".agent", "workflows", "start.md");
    const hashFile = path.join(repoDir, ".trellis", ".template-hashes.json");

    // 1. Pristine legacy start.md matching recorded hash -> dry-run must NOT
    //    drop its hash on disk, and the following real update must remove it.
    const legacyStart = "# Start Session\n\nLegacy content without frontmatter.\n";
    fs.writeFileSync(startPath, legacyStart, "utf-8");
    const rawHashes = JSON.parse(fs.readFileSync(hashFile, "utf-8")) as {
      __version: number;
      hashes: Record<string, string>;
    };
    rawHashes.hashes[".agent/workflows/start.md"] = computeHash(legacyStart);
    fs.writeFileSync(hashFile, JSON.stringify(rawHashes, null, 2), "utf-8");

    await update({ dryRun: true });
    expect(fs.existsSync(startPath)).toBe(true);

    await update({ force: true });
    expect(fs.existsSync(startPath)).toBe(false);

    // 2. Tracked legacy start.md that keeps `# Start Session\n` heading but modified body -> preserved
    const modifiedHeadingStart =
      "# Start Session\n\nTeam-specific onboarding steps.\n";
    fs.writeFileSync(startPath, modifiedHeadingStart, "utf-8");
    const hashes2 = JSON.parse(fs.readFileSync(hashFile, "utf-8")) as {
      __version: number;
      hashes: Record<string, string>;
    };
    hashes2.hashes[".agent/workflows/start.md"] = computeHash(legacyStart);
    fs.writeFileSync(hashFile, JSON.stringify(hashes2, null, 2), "utf-8");

    await update({ force: true });
    expect(fs.existsSync(startPath)).toBe(true);
    expect(fs.readFileSync(startPath, "utf-8")).toBe(modifiedHeadingStart);

    // 3. Untracked user start.md (even with `# Start Session\n`) -> preserved
    await update({ force: true });
    expect(fs.existsSync(startPath)).toBe(true);
    expect(fs.readFileSync(startPath, "utf-8")).toBe(modifiedHeadingStart);
  });

  it("scrubAntigravityHooksJson removes trellis group while preserving custom hook groups", () => {
    const deletedPaths = [
      ".agent/hooks/session-start.py",
      ".agent/hooks/inject-workflow-state.py",
      ".agent/hooks/inject-shell-session-context.py",
      ".agent/hooks/inject-subagent-context.py",
    ];
    const trellisOnly = fs.readFileSync(
      path.join(repoDir, ".agent", "hooks.json"),
      "utf-8",
    );
    const fullScrub = scrubAntigravityHooksJson(trellisOnly, deletedPaths);
    expect(fullScrub.fullyEmpty).toBe(true);

    const mixed = JSON.stringify(
      {
        ...JSON.parse(trellisOnly),
        "team-linter": {
          PostToolUse: [
            {
              matcher: "edit_file",
              hooks: [{ type: "command", command: "npm run lint" }],
            },
          ],
        },
      },
      null,
      2,
    );
    const partialScrub = scrubAntigravityHooksJson(mixed, deletedPaths);
    expect(partialScrub.fullyEmpty).toBe(false);
    const remaining = JSON.parse(partialScrub.content) as Record<string, unknown>;
    expect(remaining.trellis).toBeUndefined();
    expect(remaining["team-linter"]).toBeDefined();
  });

  it("Antigravity subagent templates declare full native write/command tools and model: inherit", () => {
    for (const agentFile of [
      "trellis-implement.md",
      "trellis-check.md",
      "trellis-research.md",
    ]) {
      const content = fs.readFileSync(
        path.join(repoDir, ".agent", "agents", agentFile),
        "utf-8",
      );
      expect(content).toContain("subagent: true");
      expect(content).toContain("mainAgent: false");
      expect(content).toContain("model: inherit");
      expect(content).toContain(
        "tools: [read_file, edit_file, write_file, run_command, manage_task, search_web]",
      );
    }
  });

  it("PreToolUse(invoke_subagent) keeps oversized 70KB+ context under 28KB, places original prompt first, and preserves overflow spec index lines", () => {
    const taskDir = path.join(repoDir, ".trellis", "tasks", "12-26-large-plan");
    fs.mkdirSync(path.join(taskDir, "research"), { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify({ id: "large-plan", title: "大规划截断防护", status: "in_progress" }),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(taskDir, "prd.md"),
      "# PRD\nPRD_CORE_SENTINEL\n" + "中文需求说明。\n".repeat(200),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(taskDir, "design.md"),
      "# Design\nDESIGN_CORE_SENTINEL\n" + "架构边界与字段契约。\n".repeat(500),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(taskDir, "implement.md"),
      "# Implement\nIMPL_PLAN_SENTINEL\n" + "步骤与验收命令。\n".repeat(450),
      "utf-8",
    );

    const specPaths: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const rel = `.trellis/spec/app/big-spec-${i}.md`;
      const abs = path.join(repoDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(
        abs,
        `# Spec ${i}\n` + `SPEC_${i}_BODY_中文规范内容。\n`.repeat(500),
        "utf-8",
      );
      specPaths.push(rel);
    }
    const reviewRel = ".trellis/tasks/12-26-large-plan/research/review-cases.md";
    fs.writeFileSync(
      path.join(repoDir, reviewRel),
      "# Review Cases\n" + "反例清单测试。\n".repeat(200),
      "utf-8",
    );
    specPaths.push(reviewRel);

    fs.writeFileSync(
      path.join(taskDir, "implement.jsonl"),
      specPaths
        .map((file, idx) => JSON.stringify({ file, reason: `spec reason #${idx + 1}` }))
        .join("\n") + "\n",
      "utf-8",
    );

    const sessionsDir = path.join(repoDir, ".trellis", ".runtime", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, "antigravity_conv-large-1.json"),
      JSON.stringify({
        platform: "antigravity",
        current_task: ".trellis/tasks/12-26-large-plan",
      }),
      "utf-8",
    );

    const callerPrompt =
      "Active task: .trellis/tasks/12-26-large-plan\n" +
      "EXCLUSIVE_WRITE_BOUNDARY_HEAD\n" +
      "详细写边界说明。\n".repeat(40) +
      "EXCLUSIVE_WRITE_BOUNDARY_TAIL_MUST_SURVIVE";

    const out = JSON.parse(
      runHook(
        "hooks/inject-subagent-context.py",
        path.join(repoDir, ".agent"),
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-large-1",
          rootConversationId: "conv-large-1",
          cwd: repoDir,
          toolCall: {
            id: "sub-large-1",
            name: "invoke_subagent",
            args: {
              TypeName: "trellis-implement",
              Role: "Implement Agent",
              Prompt: callerPrompt,
            },
          },
        },
      ),
    ) as { decision: string; overwrite?: { Prompt?: string } };

    expect(out.decision).toBe("allow");
    const rewritten = out.overwrite?.Prompt ?? "";
    const byteLen = Buffer.byteLength(rewritten, "utf-8");
    expect(byteLen).toBeLessThanOrEqual(28000);

    // Caller prompt must stay completely intact and appear BEFORE injected context.
    expect(rewritten).toContain("EXCLUSIVE_WRITE_BOUNDARY_HEAD");
    expect(rewritten).toContain("EXCLUSIVE_WRITE_BOUNDARY_TAIL_MUST_SURVIVE");
    expect(rewritten.indexOf("## Your Task")).toBeLessThan(
      rewritten.indexOf("## Your Context"),
    );

    // Task artifacts prioritized ahead of oversized JSONL specs.
    expect(rewritten).toContain("PRD_CORE_SENTINEL");
    expect(rewritten).toContain("DESIGN_CORE_SENTINEL");

    // Every overflow JSONL entry must remain discoverable via index notice (none clipped).
    for (const rel of specPaths) {
      expect(rewritten).toContain(rel);
    }
  });

  it("task.py finish warns softly on core specs >16 KB without blocking exit 0", () => {
    const taskDir = path.join(repoDir, ".trellis", "tasks", "12-26-finish-warn");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify({ id: "finish-warn", name: "finish-warn", status: "in_progress" }),
      "utf-8",
    );

    const backendSpecDir = path.join(repoDir, ".trellis", "spec", "backend");
    const refsDir = path.join(backendSpecDir, "references");
    const guidesDir = path.join(repoDir, ".trellis", "spec", "guides");
    fs.mkdirSync(refsDir, { recursive: true });
    fs.mkdirSync(guidesDir, { recursive: true });

    // Core spec > 16 KB should trigger warning.
    fs.writeFileSync(
      path.join(backendSpecDir, "oversized-core.md"),
      "# Oversized Core\n" + "rule line\n".repeat(1800),
      "utf-8",
    );
    // Excluded paths (> 16 KB) must NOT trigger warnings.
    fs.writeFileSync(
      path.join(refsDir, "large-ref.md"),
      "# Large Ref\n" + "detail line\n".repeat(1800),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(backendSpecDir, "index.md"),
      "# Index\n" + "index line\n".repeat(1800),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(guidesDir, "large-guide.md"),
      "# Guide\n" + "guide line\n".repeat(1800),
      "utf-8",
    );

    runHook("hooks/inject-shell-session-context.py", path.join(repoDir, ".agent"), {
      hookEventName: "PreToolUse",
      conversationId: "conv-finish-warn",
      rootConversationId: "conv-finish-warn",
      cwd: repoDir,
      toolCall: {
        id: "cmd-start-1",
        name: "run_command",
        args: {
          CommandLine:
            "python .trellis/scripts/task.py start .trellis/tasks/12-26-finish-warn",
        },
      },
    });
    execFileSync(
      PYTHON_CMD,
      [".trellis/scripts/task.py", "start", ".trellis/tasks/12-26-finish-warn"],
      { cwd: repoDir, encoding: "utf-8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } },
    );

    runHook("hooks/inject-shell-session-context.py", path.join(repoDir, ".agent"), {
      hookEventName: "PreToolUse",
      conversationId: "conv-finish-warn",
      rootConversationId: "conv-finish-warn",
      cwd: repoDir,
      toolCall: {
        id: "cmd-finish-1",
        name: "run_command",
        args: {
          CommandLine: "python .trellis/scripts/task.py finish",
        },
      },
    });
    const finishOut = execFileSync(
      PYTHON_CMD,
      [".trellis/scripts/task.py", "finish"],
      { cwd: repoDir, encoding: "utf-8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } },
    );
    expect(finishOut).toContain("Cleared current task");
    expect(finishOut).toContain("Spec budget warning (>16 KB)");
    expect(finishOut).toContain(".trellis/spec/backend/oversized-core.md");
    expect(finishOut).not.toContain("large-ref.md");
    expect(finishOut).not.toContain("index.md");
    expect(finishOut).not.toContain("large-guide.md");
  });

  it("task.py finish stays silent when all core specs are <= 16 KB", () => {
    const taskDir = path.join(repoDir, ".trellis", "tasks", "12-26-finish-clean");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify({ id: "finish-clean", name: "finish-clean", status: "in_progress" }),
      "utf-8",
    );

    const backendSpecDir = path.join(repoDir, ".trellis", "spec", "backend");
    const refsDir = path.join(backendSpecDir, "references");
    fs.mkdirSync(refsDir, { recursive: true });
    fs.writeFileSync(
      path.join(backendSpecDir, "slim-core.md"),
      "# Slim Core\n" + "rule line\n".repeat(400),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(refsDir, "big-ref.md"),
      "# Big Ref\n" + "detail line\n".repeat(2000),
      "utf-8",
    );

    runHook("hooks/inject-shell-session-context.py", path.join(repoDir, ".agent"), {
      hookEventName: "PreToolUse",
      conversationId: "conv-finish-clean",
      rootConversationId: "conv-finish-clean",
      cwd: repoDir,
      toolCall: {
        id: "cmd-start-2",
        name: "run_command",
        args: {
          CommandLine:
            "python .trellis/scripts/task.py start .trellis/tasks/12-26-finish-clean",
        },
      },
    });
    execFileSync(
      PYTHON_CMD,
      [".trellis/scripts/task.py", "start", ".trellis/tasks/12-26-finish-clean"],
      { cwd: repoDir, encoding: "utf-8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } },
    );

    runHook("hooks/inject-shell-session-context.py", path.join(repoDir, ".agent"), {
      hookEventName: "PreToolUse",
      conversationId: "conv-finish-clean",
      rootConversationId: "conv-finish-clean",
      cwd: repoDir,
      toolCall: {
        id: "cmd-finish-2",
        name: "run_command",
        args: {
          CommandLine: "python .trellis/scripts/task.py finish",
        },
      },
    });
    const finishOut = execFileSync(
      PYTHON_CMD,
      [".trellis/scripts/task.py", "finish"],
      { cwd: repoDir, encoding: "utf-8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } },
    );
    expect(finishOut).toContain("Cleared current task");
    expect(finishOut).not.toContain("Spec budget warning");
  });
});
