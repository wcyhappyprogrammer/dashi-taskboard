import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

import { readCursorCliAuthStatus } from "./cli-login.mjs";
import {
  SANDBOXES,
  SKILL_MARKER,
  buildLarkCliGuidance,
  buildManageTaskboardGuidance,
  buildTaskboardContextLines,
  cappedText,
  defaultCursorCliExecutableCandidates,
  detailText,
  errorMessage,
  probeExecutable,
  resolveCliInvocation,
  resolveCommandExecutable,
  spawnJsonlProcess,
} from "./shared.mjs";

const execFileAsync = promisify(execFile);
const ANSI_PATTERN = /\u001b\[[0-9;]*m/g;
const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_MAX_BUFFER = 2 * 1024 * 1024;

const FALLBACK_CURSOR_MODELS = [
  {
    slug: "auto",
    displayName: "Auto",
    description: "Cursor automatic model selection",
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: ["low", "medium", "high"],
  },
  {
    slug: "sonnet-4",
    displayName: "Claude Sonnet",
    description: "Balanced Cursor Agent model",
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: ["low", "medium", "high"],
  },
  {
    slug: "gpt-5",
    displayName: "GPT-5",
    description: "OpenAI flagship model via Cursor CLI",
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: ["low", "medium", "high"],
  },
  {
    slug: "opus-4",
    displayName: "Claude Opus",
    description: "Highest-capability Claude model via Cursor CLI",
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: ["low", "medium", "high"],
  },
];

function stripAnsi(text) {
  return String(text || "").replace(ANSI_PATTERN, "");
}

export function parseCursorCliModels(stdout) {
  const lines = stripAnsi(stdout).split(/\r?\n/);
  const seen = new Set();
  const models = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^available models$/i.test(line) || /^no models available/i.test(line)) continue;
    const match = line.match(/^([a-z0-9][a-z0-9._:/[\],=-]*)(?:\s+-\s+(.+?))?(?:\s+\(([^)]+)\))?$/i);
    if (!match) continue;
    const slug = match[1].trim();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const displayName = (match[2] || slug).trim();
    models.push({
      provider: "cursor-cli",
      slug,
      displayName,
      description: match[3] ? `Cursor CLI (${match[3].trim()})` : "Cursor CLI model",
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: ["low", "medium", "high"],
      serviceTiers: [],
    });
  }
  return models;
}

export function buildCursorCliArgs(thread, addDirectories = []) {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--workspace",
    thread.origin.workspacePath,
    "--trust",
  ];
  if (thread.sandbox === "read-only") {
    args.push("--mode", "plan");
  } else if (thread.sandbox === "danger-full-access") {
    args.push("--force", "--approve-mcps");
  } else {
    args.push("--auto-review");
  }
  if (thread.model && thread.model !== "auto") {
    args.push("--model", thread.model);
  }
  for (const directory of addDirectories) {
    args.push("--add-dir", directory);
  }
  const sessionId = thread.providerSessionId ?? thread.codexThreadId;
  if (sessionId) {
    args.push("--resume", sessionId);
  }
  return args;
}

async function buildCursorCliPrompt(thread, { message, attachmentPaths }, skillPath, larkAvailable = false) {
  let skillBody = "";
  if (skillPath) {
    try {
      skillBody = await readFile(skillPath, "utf8");
    } catch {
      skillBody = "";
    }
  }
  const userMessage = message.replaceAll(SKILL_MARKER, "");
  const context = buildTaskboardContextLines(thread, attachmentPaths);
  const guidance = buildManageTaskboardGuidance(skillPath);
  const larkGuidance = buildLarkCliGuidance(larkAvailable);
  return [
    guidance,
    larkGuidance,
    skillBody ? `\n<manage_taskboard_skill>\n${skillBody}\n</manage_taskboard_skill>` : "",
    "",
    "<taskboard_context>",
    ...context,
    "</taskboard_context>",
    "",
    "<user_message>",
    userMessage,
    "</user_message>",
  ].filter((line, index, lines) => !(line === "" && lines[index - 1] === "")).join("\n");
}

function extractTextBlocks(content) {
  if (typeof content === "string") return cappedText(content);
  if (!Array.isArray(content)) return "";
  return cappedText(
    content
      .flatMap((block) => (block?.type === "text" && typeof block.text === "string" ? [block.text] : []))
      .join(""),
  );
}

function extractToolCallEntry(toolCall) {
  if (!toolCall || typeof toolCall !== "object") return { name: "tool", value: null };
  if (toolCall.tool && typeof toolCall.tool === "object" && typeof toolCall.tool.case === "string") {
    return { name: toolCall.tool.case, value: toolCall.tool.value ?? null };
  }
  const key = Object.keys(toolCall).find((candidate) => (
    candidate.endsWith("ToolCall") || candidate === "function"
  ));
  if (key) return { name: key, value: toolCall[key] };
  return { name: "tool", value: toolCall };
}

export function normalizeCursorCliEvent(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;

  if (raw.type === "system" && raw.subtype === "init") {
    const sessionId = typeof raw.session_id === "string" ? raw.session_id.trim() : "";
    if (!sessionId || sessionId.length > 256 || sessionId.includes("\0")) return null;
    return { kind: "session.started", sessionId };
  }

  if (raw.type === "assistant") {
    const text = extractTextBlocks(raw.message?.content);
    if (!text) return null;
    return {
      kind: "event",
      type: "agent_message",
      role: "assistant",
      content: text,
      data: { status: "completed" },
    };
  }

  if (raw.type === "tool_call") {
    const { name, value } = extractToolCallEntry(raw.tool_call);
    const started = raw.subtype === "started";
    const callId = typeof raw.call_id === "string" ? cappedText(raw.call_id) : "";
    const isShell = name === "shellToolCall";
    const args = value?.args;
    const result = value?.result;
    const failed = Boolean(
      !started
      && (
        result?.failure
        || result?.error
        || result?.rejected
        || result?.timeout
        || result?.permissionDenied
        || result?.case === "failure"
        || result?.case === "rejected"
        || result?.case === "timeout"
        || result?.case === "permissionDenied"
      ),
    );
    const status = started ? "in_progress" : (failed ? "failed" : "completed");

    if (isShell) {
      const command = typeof args?.command === "string" ? cappedText(args.command) : "shell";
      const output = cappedText(
        result?.success?.stdout
        || result?.failure?.stderr
        || result?.failure?.stdout
        || result?.value?.stdout
        || result?.value?.stderr
        || "",
      );
      const exitCode = result?.failure?.exitCode ?? result?.value?.exitCode;
      return {
        kind: "event",
        type: "command_execution",
        role: failed ? "error" : "activity",
        content: command,
        data: {
          status,
          command,
          ...(output ? { output } : {}),
          ...(Number.isInteger(exitCode) ? { exitCode } : {}),
          ...(callId ? { itemId: callId } : {}),
        },
      };
    }

    const toolLabel = cappedText(
      value?.args?.toolName
      || value?.args?.name
      || name.replace(/ToolCall$/, "")
      || "tool",
    );
    const detail = detailText(started ? args : (result ?? args));
    return {
      kind: "event",
      type: "mcp_tool_call",
      role: failed ? "error" : "activity",
      content: toolLabel,
      data: {
        status,
        tool: toolLabel,
        ...(detail && detail !== "{}" ? { detail } : {}),
        ...(callId ? { itemId: callId } : {}),
      },
    };
  }

  if (raw.type === "result") {
    const sessionId = typeof raw.session_id === "string" ? raw.session_id.trim() : "";
    if (raw.is_error || raw.subtype === "error") {
      return {
        kind: "event",
        type: "turn.failed",
        role: "error",
        content: errorMessage(raw.result ?? raw.error ?? raw.message ?? "Cursor CLI turn failed"),
        data: { status: "failed" },
        sessionId: sessionId || undefined,
        terminalOutcome: "failed",
      };
    }
    const usage = {};
    if (Number.isFinite(raw.usage?.inputTokens)) usage.input_tokens = raw.usage.inputTokens;
    if (Number.isFinite(raw.usage?.cacheReadTokens)) usage.cached_input_tokens = raw.usage.cacheReadTokens;
    if (Number.isFinite(raw.usage?.outputTokens)) usage.output_tokens = raw.usage.outputTokens;
    return {
      kind: "event",
      type: "turn.completed",
      role: "activity",
      content: "",
      data: {
        status: "completed",
        ...(Object.keys(usage).length > 0 ? { usage } : {}),
      },
      sessionId: sessionId || undefined,
      terminalOutcome: "completed",
    };
  }

  if (raw.type === "error") {
    return {
      kind: "event",
      type: "error",
      role: "error",
      content: errorMessage(raw.error ?? raw.message),
      data: { status: "failed" },
      terminalOutcome: "failed",
    };
  }

  return null;
}

export function createCursorCliProvider(options = {}) {
  const defaultExecutable = options.executable ?? "agent";
  const manageTaskboardSkillPath = options.manageTaskboardSkillPath;

  async function resolveExecutable(providerConfig, env = process.env) {
    const requested = providerConfig?.executable || defaultExecutable;
    if (requested.includes("/") || requested.includes("\\")) return requested;
    const fromPath = await resolveCommandExecutable(requested, { env, candidates: [] });
    if (fromPath !== requested) return fromPath;
    if (requested === "agent") {
      const alias = await resolveCommandExecutable("cursor-agent", { env, candidates: [] });
      if (alias !== "cursor-agent") return alias;
    }
    const candidates = defaultCursorCliExecutableCandidates(undefined, env);
    return resolveCommandExecutable(requested, { env, candidates });
  }

  return {
    id: "cursor-cli",
    displayName: "Cursor CLI",
    supportsSkills: false,
    supportsSandbox: true,
    requiresSessionId: false,
    supportsCliLogin: true,

    async probeAvailability(env, providerConfig = {}) {
      const executable = await resolveExecutable(providerConfig, env);
      const versionCall = resolveCliInvocation(executable, ["--version"]);
      const installed = await probeExecutable(versionCall.command, versionCall.args, env, 8_000);
      if (!installed.available) return installed;
      const statusCall = resolveCliInvocation(executable, ["status"]);
      const auth = await readCursorCliAuthStatus(statusCall, env);
      if (!auth.loggedIn) {
        return { available: false, reason: auth.detail || "未登录，请先点击「登录」" };
      }
      return { available: true, detail: auth.detail };
    },

    async startLogin({ env = process.env, providerConfig = {} } = {}) {
      const { startCliLogin } = await import("./cli-login.mjs");
      const executable = await resolveExecutable(providerConfig, env);
      const loginCall = resolveCliInvocation(executable, ["login"]);
      return startCliLogin({
        providerId: "cursor-cli",
        executable: loginCall.command,
        args: loginCall.args,
        env,
        label: "Cursor CLI",
      });
    },

    async discoverCatalog({ processEnv = process.env, providerConfig = {} } = {}) {
      const executable = await resolveExecutable(providerConfig, processEnv);
      let models = [];
      try {
        const modelsCall = resolveCliInvocation(executable, ["models"]);
        const { stdout } = await execFileAsync(modelsCall.command, modelsCall.args, {
          env: processEnv,
          encoding: "utf8",
          timeout: CATALOG_TIMEOUT_MS,
          maxBuffer: CATALOG_MAX_BUFFER,
          windowsHide: true,
        });
        models = parseCursorCliModels(stdout);
      } catch {
        models = [];
      }

      if (models.length === 0) {
        models = FALLBACK_CURSOR_MODELS.map((model) => ({
          provider: "cursor-cli",
          serviceTiers: [],
          ...model,
        }));
      }

      const preferred = providerConfig.defaultModel;
      if (preferred) {
        models.sort((left, right) => (
          (right.slug === preferred ? 1 : 0) - (left.slug === preferred ? 1 : 0)
        ));
      }

      return {
        models,
        skills: [],
        sandboxes: [...SANDBOXES],
      };
    },

    async startTurn({
      thread,
      addDirectories,
      attachmentPaths,
      message,
      processEnv,
      larkAvailable = false,
      providerConfig = {},
      onEvent,
    }) {
      const executable = await resolveExecutable(providerConfig, processEnv);
      const resumeSessionId = thread.providerSessionId ?? thread.codexThreadId ?? null;
      const turnArgs = buildCursorCliArgs(
        { ...thread, providerSessionId: resumeSessionId },
        addDirectories,
      );
      const invocation = resolveCliInvocation(executable, turnArgs);
      const prompt = await buildCursorCliPrompt(
        thread,
        { message, attachmentPaths },
        manageTaskboardSkillPath,
        larkAvailable,
      );

      let startedSessionId = null;
      let terminalOutcome = null;
      let terminalError = "";

      const { child, completion } = spawnJsonlProcess({
        executable: invocation.command,
        args: invocation.args,
        cwd: thread.origin.workspacePath,
        prompt,
        env: processEnv,
        label: "Cursor CLI",
        onRawEvent: (raw) => {
          const normalized = normalizeCursorCliEvent(raw);
          if (!normalized) return;
          if (normalized.kind === "session.started") {
            startedSessionId = normalized.sessionId;
            onEvent(normalized);
            return;
          }
          if (normalized.sessionId && !startedSessionId) {
            startedSessionId = normalized.sessionId;
            onEvent({ kind: "session.started", sessionId: normalized.sessionId });
          }
          if (normalized.terminalOutcome === "completed" && terminalOutcome === null) {
            terminalOutcome = "completed";
          } else if (normalized.terminalOutcome === "failed") {
            terminalOutcome = "failed";
            terminalError ||= normalized.content;
          }
          if (normalized.kind === "event") onEvent(normalized);
        },
      });

      return {
        child,
        completion,
        getTerminalOutcome: () => terminalOutcome,
        getTerminalError: () => terminalError,
        getStartedSessionId: () => startedSessionId,
        getResumeSessionId: () => resumeSessionId,
        label: "Cursor CLI",
      };
    },
  };
}
