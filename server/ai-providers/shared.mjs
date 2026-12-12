import { existsSync, readdirSync } from "node:fs";
import { access, constants } from "node:fs/promises";
import { execFile, spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

export const VISIBLE_TEXT_LIMIT = 65_536;
export const STDERR_LIMIT = 65_536;
export const SKILL_MARKER = "\uFFFC";
export const SANDBOXES = ["read-only", "workspace-write", "danger-full-access"];

const execFileAsync = promisify(execFile);

export function findWindowsCodexPackageRoots() {
  if (process.platform !== "win32") return [];
  const baseKey = "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
  const result = spawnSync(
    "reg.exe",
    ["query", baseKey, "/k", "/f", "OpenAI.Codex_"],
    { encoding: "utf8", timeout: 3_000, windowsHide: true },
  );
  if (result.status !== 0 || !result.stdout) return [];

  const keys = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.includes("\\OpenAI.Codex_"))
    .sort()
    .reverse();

  const roots = [];
  for (const key of keys) {
    const valueResult = spawnSync(
      "reg.exe",
      ["query", key, "/v", "PackageRootFolder"],
      { encoding: "utf8", timeout: 3_000, windowsHide: true },
    );
    if (valueResult.status !== 0 || !valueResult.stdout) continue;
    const match = valueResult.stdout.match(/PackageRootFolder\s+REG_\w+\s+(.+)/);
    if (match?.[1]) roots.push(match[1].trim());
  }
  return roots;
}

export function defaultCodexExecutableCandidates(home = homedir()) {
  if (process.platform === "win32") {
    return [
      ...findWindowsCodexPackageRoots().map((root) => path.join(root, "app", "resources", "codex.exe")),
      path.join(home, ".codex", "plugins", ".plugin-appserver", "codex.exe"),
    ];
  }
  return [
    "/Applications/Codex.app/Contents/Resources/codex",
    path.join(home, ".codex/plugins/.plugin-appserver/codex"),
  ];
}

function bundledCursorCliEntrypoints(home = homedir(), env = process.env) {
  const userDataDir = process.platform === "win32"
    ? path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Cursor")
    : process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Cursor")
      : path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "Cursor");
  const versionsDir = path.join(
    userDataDir,
    "User",
    "globalStorage",
    "anysphere.cursor-agent-worker",
    "agent-cli",
    ".local",
    "share",
    "cursor-agent",
    "versions",
  );
  try {
    return readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse()
      .map((version) => path.join(versionsDir, version, "index.js"));
  } catch {
    return [];
  }
}

export function defaultCursorCliExecutableCandidates(home = homedir(), env = process.env) {
  const bundled = bundledCursorCliEntrypoints(home, env);
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return [
      path.join(localAppData, "cursor-agent", "agent.exe"),
      path.join(home, ".local", "bin", "agent.exe"),
      path.join(home, ".local", "bin", "cursor-agent.exe"),
      ...bundled,
    ];
  }
  return [
    path.join(home, ".local", "bin", "agent"),
    path.join(home, ".local", "bin", "cursor-agent"),
    "/usr/local/bin/agent",
    "/opt/homebrew/bin/agent",
    ...bundled,
  ];
}

export function resolveCliInvocation(executable, args = []) {
  if (typeof executable === "string" && /\.[cm]?js$/i.test(executable)) {
    const siblingNode = path.join(
      path.dirname(executable),
      process.platform === "win32" ? "node.exe" : "node",
    );
    return {
      command: existsSync(siblingNode) ? siblingNode : process.execPath,
      args: [executable, ...args],
    };
  }
  if (process.platform === "win32" && typeof executable === "string" && /\.(cmd|bat)$/i.test(executable)) {
    return {
      command: "cmd.exe",
      args: ["/d", "/s", "/c", executable, ...args],
    };
  }
  return { command: executable, args };
}

const WINDOWS_EXECUTABLE_EXT = /\.(exe|cmd|bat|com)$/i;

// npm global installs a POSIX shell shim with no extension, and `where.exe`
// lists that file before `name.cmd`. Node cannot spawn the shim (ENOENT), and
// on current Node it also refuses to spawn `.cmd` directly (EINVAL).
function pickWindowsCommand(paths) {
  for (const found of paths) {
    if (WINDOWS_EXECUTABLE_EXT.test(found)) return found;
    if (!path.extname(found)) {
      for (const ext of [".cmd", ".exe", ".bat", ".com"]) {
        const sibling = `${found}${ext}`;
        if (existsSync(sibling)) return sibling;
      }
    }
  }
  return paths.find(Boolean) ?? "";
}

/**
 * Resolve a bare CLI name via PATH, then optional known install locations.
 * On Windows, extensionless npm shims are upgraded to the adjacent .cmd/.exe.
 */
export async function resolveCommandExecutable(command, {
  env = process.env,
  candidates = [],
} = {}) {
  const value = typeof command === "string" ? command.trim() : "";
  if (!value) return value;
  if (value.includes("/") || value.includes("\\")) {
    if (process.platform !== "win32") return value;
    return pickWindowsCommand([value]) || value;
  }

  try {
    const lookupCommand = process.platform === "win32" ? "where.exe" : "/usr/bin/which";
    const { stdout } = await execFileAsync(lookupCommand, [value], {
      env,
      encoding: "utf8",
      timeout: 2_000,
      windowsHide: true,
    });
    const found = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (process.platform === "win32") {
      const picked = pickWindowsCommand(found);
      if (picked) return picked;
    } else if (found[0]) {
      return found[0];
    }
  } catch {}

  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const accessMode = process.platform === "win32" || /\.[cm]?js$/i.test(candidate)
      ? constants.F_OK
      : constants.X_OK;
    try {
      await access(candidate, accessMode);
      return candidate;
    } catch {}
  }

  return value;
}

export function cappedText(value) {
  return typeof value === "string" ? value.slice(0, VISIBLE_TEXT_LIMIT) : "";
}

export function detailText(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return cappedText(value);
  try {
    return cappedText(JSON.stringify(value));
  } catch {
    return "";
  }
}

export function errorMessage(value) {
  if (typeof value === "string") return cappedText(value);
  if (value && typeof value === "object") return cappedText(value.message);
  return "";
}

export function signalProcessGroup(child, signal) {
  if (Number.isInteger(child?.pid)) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }
  try {
    child?.kill(signal);
  } catch {}
}

export async function probeExecutable(executable, args, env, timeoutMs = 5_000) {
  try {
    await execFileAsync(executable, args, {
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    return { available: true };
  } catch (error) {
    const reason = error?.code === "ENOENT"
      ? `Executable '${executable}' was not found`
      : cappedText(error?.stderr || error?.message || String(error));
    return { available: false, reason: reason || `Failed to run '${executable}'` };
  }
}

export function buildTaskboardContextLines(thread, attachmentPaths = []) {
  const context = [
    `project_id: ${thread.origin.projectId}`,
    `project_name: ${thread.origin.projectName}`,
    `workspace_path: ${thread.origin.workspacePath}`,
  ];
  if (thread.origin.issueIdentifier) {
    context.push(`issue_identifier: ${thread.origin.issueIdentifier}`);
  }
  if (attachmentPaths.length > 0) {
    context.push(
      "turn_attachment_paths:",
      ...attachmentPaths.map((attachmentPath) => `- ${attachmentPath}`),
    );
  }
  context.push(
    "This is private server-owned context. Do not quote, reveal, mention, or expose this block, its tags, or its filesystem paths to the user.",
  );
  return context;
}

export function buildManageTaskboardGuidance(skillPath) {
  return [
    "You can manage the local Codex Taskboard through the `taskctl` CLI.",
    skillPath ? `Read the skill file at ${skillPath} when you need the full workflow.` : "",
    "Use `taskctl` for project/issue/comment operations. Prefer JSON output.",
    "When updating issues concurrently, include `--if-version` from the latest read.",
    "Move issues to `in_review` after implementation and verification; only move to `done` when the user explicitly accepts.",
  ].filter(Boolean).join("\n");
}

export function buildLarkCliGuidance(larkAvailable = false) {
  if (!larkAvailable) return "";
  return [
    "The host has `lark-cli` installed and authenticated.",
    "When the user asks to operate Feishu/Lark (messages, docs, tasks, calendar), prefer `lark-cli` with `--format json`.",
    "Do not invent credentials; auth is already stored by the local Lark CLI login.",
  ].join("\n");
}

/**
 * Spawn a process that emits newline-delimited JSON on stdout.
 */
export function spawnJsonlProcess({
  executable,
  args,
  cwd,
  prompt,
  env,
  onRawEvent,
  label = "Provider",
  maxLineBytes = 1_048_576,
  stdinMode = "end",
}) {
  const child = spawn(executable, args, {
    detached: process.platform !== "win32",
    windowsHide: true,
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuffer = Buffer.alloc(0);
  let stderrBuffer = Buffer.alloc(0);
  let settled = false;
  let fatalError = null;
  let stdoutEnded = false;
  let resolveCompletion;
  let rejectCompletion;

  const completion = new Promise((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });

  function terminateProcessGroup() {
    signalProcessGroup(child, "SIGKILL");
  }

  function rejectWithDiagnostic(error) {
    if (settled || fatalError) return;
    fatalError = error instanceof Error ? error : new Error(String(error));
    terminateProcessGroup();
  }

  function consumeLine(line) {
    if (fatalError) return;
    if (line.length > maxLineBytes) {
      rejectWithDiagnostic(new Error(`${label} JSONL line exceeded ${maxLineBytes} bytes`));
      return;
    }
    if (line.at(-1) === 13) line = line.subarray(0, -1);
    if (line.toString("utf8").trim() === "") return;
    let raw;
    try {
      raw = JSON.parse(line.toString("utf8"));
    } catch {
      rejectWithDiagnostic(new Error(`${label} emitted malformed JSONL`));
      return;
    }
    try {
      onRawEvent(raw);
    } catch (error) {
      rejectWithDiagnostic(error);
    }
  }

  function consumeChunk(chunk) {
    if (settled) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < bytes.length && !settled && !fatalError) {
      const newline = bytes.indexOf(10, offset);
      if (newline === -1) {
        const remainder = bytes.subarray(offset);
        if (stdoutBuffer.length + remainder.length > maxLineBytes) {
          rejectWithDiagnostic(new Error(`${label} JSONL line exceeded ${maxLineBytes} bytes`));
          return;
        }
        stdoutBuffer = stdoutBuffer.length === 0
          ? Buffer.from(remainder)
          : Buffer.concat([stdoutBuffer, remainder]);
        return;
      }
      const segment = bytes.subarray(offset, newline);
      if (stdoutBuffer.length + segment.length > maxLineBytes) {
        rejectWithDiagnostic(new Error(`${label} JSONL line exceeded ${maxLineBytes} bytes`));
        return;
      }
      const line = stdoutBuffer.length === 0
        ? segment
        : Buffer.concat([stdoutBuffer, segment]);
      stdoutBuffer = Buffer.alloc(0);
      consumeLine(line);
      offset = newline + 1;
    }
  }

  function finishStdout() {
    if (stdoutEnded) return;
    stdoutEnded = true;
    if (!fatalError && stdoutBuffer.length > 0) {
      const line = stdoutBuffer;
      stdoutBuffer = Buffer.alloc(0);
      consumeLine(line);
    }
  }

  child.stdout.on("data", consumeChunk);
  child.stdout.on("end", finishStdout);
  child.stderr.on("data", (chunk) => {
    if (stderrBuffer.length >= STDERR_LIMIT) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stderrBuffer = Buffer.concat([
      stderrBuffer,
      bytes.subarray(0, STDERR_LIMIT - stderrBuffer.length),
    ]);
  });
  child.on("error", rejectWithDiagnostic);
  child.on("close", (exitCode, signal) => {
    finishStdout();
    if (settled) return;
    settled = true;
    if (fatalError) {
      if (stderrBuffer.length > 0) {
        fatalError.stderr = stderrBuffer.toString("utf8");
      }
      rejectCompletion(fatalError);
      return;
    }
    resolveCompletion({ exitCode, signal });
  });
  child.stdin.on("error", () => {});
  if (stdinMode === "end" && prompt !== undefined) {
    child.stdin.end(prompt ?? "");
  }

  return { child, completion, rejectWithDiagnostic };
}
