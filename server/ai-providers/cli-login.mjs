import { spawn } from "node:child_process";
import { promisify } from "node:util";
import { execFile } from "node:child_process";

import { cappedText } from "./shared.mjs";

const execFileAsync = promisify(execFile);
const LOGIN_URL_WAIT_MS = 20_000;
const LOGIN_KEEPALIVE_MS = 15 * 60_000;
const URL_PATTERN = /https?:\/\/[^\s"'<>]+/i;
const ANSI_PATTERN = /\u001b\[[0-9;]*m/g;

const activeLogins = new Map();

function killLogin(providerId) {
  const active = activeLogins.get(providerId);
  if (!active) return;
  activeLogins.delete(providerId);
  clearTimeout(active.timer);
  try {
    active.child.kill("SIGTERM");
  } catch {}
}

async function openUrl(url) {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url.trim())) {
    return false;
  }
  try {
    if (process.platform === "win32") {
      await execFileAsync("rundll32.exe", ["url.dll,FileProtocolHandler", url.trim()], {
        timeout: 5_000,
        windowsHide: true,
      });
      return true;
    }
    await execFileAsync("open", [url.trim()], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Run CLI login in macOS Terminal so the OAuth callback listener
 * (localhost:1455) is not tied to the Taskboard Node process lifetime.
 */
export async function startExternalTerminalLogin({
  providerId,
  executable,
  args = [],
  label = providerId,
}) {
  if (process.platform !== "darwin") {
    return startCliLogin({
      providerId,
      executable,
      args,
      label,
    });
  }

  killLogin(providerId);

  const command = [executable, ...args].map(shellQuote).join(" ");
  const script = [
    `clear`,
    `echo "正在启动 ${label} 登录…"`,
    `echo "请在浏览器完成授权；成功前不要关闭本窗口。"`,
    `echo`,
    command,
    `status=$?`,
    `echo`,
    `if [ "$status" -eq 0 ]; then echo "${label} 登录完成，请回到 Taskboard 点「检测连接」。"; else echo "${label} 登录未完成（exit $status）。"; fi`,
    `echo`,
    `read -n 1 -s -r -p "按任意键关闭…"`,
    `echo`,
  ].join("; ");

  try {
    await execFileAsync("osascript", [
      "-e",
      `tell application "Terminal"\nactivate\ndo script ${JSON.stringify(script)}\nend tell`,
    ], {
      timeout: 10_000,
    });
    return {
      ok: true,
      providerId,
      loginUrl: null,
      deviceCode: null,
      openedInBrowser: true,
      detail: `已在「终端」启动 ${label} 浏览器登录。请完成授权并保持终端窗口打开，成功后回来点「检测连接」。`,
    };
  } catch (error) {
    return {
      ok: false,
      providerId,
      detail: cappedText(
        error?.message
        || `无法打开终端启动 ${label} 登录，请手动执行：${command}`,
      ),
    };
  }
}

function stripAnsi(text) {
  return String(text || "").replace(ANSI_PATTERN, "");
}

function extractLoginUrl(text) {
  const clean = stripAnsi(text);
  // Prefer device-auth URL — it does not need a local callback listener on :1455.
  const device = clean.match(/https?:\/\/auth\.openai\.com\/codex\/device[^\s"'<>]*/i);
  if (device) return device[0];
  const match = clean.match(URL_PATTERN);
  return match?.[0] ?? null;
}

function extractDeviceCode(text) {
  const clean = stripAnsi(text);
  const labeled = clean.match(/one-time code[^\n]*\n+\s*([A-Z0-9]{4,}-[A-Z0-9]{4,})/i);
  if (labeled?.[1]) return labeled[1];
  const generic = clean.match(/\b([A-Z0-9]{4,5}-[A-Z0-9]{4,6})\b/);
  return generic?.[1] ?? null;
}

/**
 * Start a CLI login flow that may print a browser URL / device code.
 * Keeps the child alive so OAuth/device callbacks can complete.
 */
export function startCliLogin({
  providerId,
  executable,
  args,
  env = process.env,
  label = providerId,
  expectDeviceCode = false,
}) {
  killLogin(providerId);

  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let buffer = "";
    let settled = false;
    let loginUrl = null;
    let deviceCode = null;

    const timer = setTimeout(() => {
      activeLogins.delete(providerId);
      try {
        child.kill("SIGTERM");
      } catch {}
    }, LOGIN_KEEPALIVE_MS);

    activeLogins.set(providerId, { child, timer, startedAt: Date.now() });

    const finish = async (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(urlWait);
      resolve(payload);
    };

    const maybeCapture = async (chunk) => {
      buffer = cappedText(`${buffer}${chunk}`);
      if (settled) return;
      const foundUrl = extractLoginUrl(buffer);
      const foundCode = extractDeviceCode(buffer);
      if (!foundUrl) return;
      if (expectDeviceCode && !foundCode) return;

      loginUrl = foundUrl;
      deviceCode = foundCode;
      const opened = await openUrl(loginUrl);
      const detail = deviceCode
        ? (
          opened
            ? `已打开登录页。请输入设备码 ${deviceCode}，完成后回来点「检测连接」`
            : `请打开登录链接并输入设备码 ${deviceCode}，完成后点「检测连接」`
        )
        : (
          opened
            ? `已打开 ${label} 登录页，请在浏览器完成授权后回来点「检测连接」（勿重启服务，需保持登录进程）`
            : `请打开登录链接完成授权，然后回来点「检测连接」`
        );
      await finish({
        ok: true,
        providerId,
        loginUrl,
        deviceCode,
        openedInBrowser: opened,
        detail,
      });
    };

    child.stdout.on("data", (chunk) => {
      void maybeCapture(chunk.toString("utf8"));
    });
    child.stderr.on("data", (chunk) => {
      void maybeCapture(chunk.toString("utf8"));
    });

    child.on("error", (error) => {
      killLogin(providerId);
      void finish({
        ok: false,
        providerId,
        detail: error?.code === "ENOENT"
          ? `Executable '${executable}' was not found`
          : cappedText(error?.message || String(error)),
      });
    });

    child.on("exit", (code, signal) => {
      const stillTracked = activeLogins.get(providerId)?.child === child;
      if (stillTracked) {
        activeLogins.delete(providerId);
        clearTimeout(timer);
      }
      if (settled) return;
      if (code === 0) {
        void finish({
          ok: true,
          providerId,
          loginUrl,
          deviceCode,
          detail: `${label} 登录流程已结束，请点「检测连接」确认状态`,
        });
        return;
      }
      void finish({
        ok: false,
        providerId,
        detail: cappedText(
          stripAnsi(buffer).trim()
          || `${label} login exited (${signal || code || "unknown"})`,
        ),
      });
    });

    const urlWait = setTimeout(() => {
      if (settled) return;
      // Some CLIs open the system browser without printing a URL promptly.
      void finish({
        ok: true,
        providerId,
        loginUrl: null,
        deviceCode: null,
        openedInBrowser: false,
        detail: `已启动 ${label} 登录，请在弹出的浏览器/终端中完成授权，然后点「检测连接」`,
      });
    }, LOGIN_URL_WAIT_MS);
  });
}

export async function readClaudeAuthStatus(executable, env = process.env) {
  try {
    const { stdout, stderr } = await execFileAsync(executable, ["auth", "status", "--json"], {
      env,
      encoding: "utf8",
      timeout: 8_000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    const text = String(stdout || stderr || "").trim();
    const parsed = JSON.parse(text);
    return {
      loggedIn: parsed?.loggedIn === true,
      authMethod: parsed?.authMethod ?? null,
      detail: parsed?.loggedIn === true
        ? `已登录${parsed?.authMethod ? `（${parsed.authMethod}）` : ""}`
        : "未登录，请先点击「登录」",
      raw: parsed,
    };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { loggedIn: false, detail: `Executable '${executable}' was not found`, raw: null };
    }
    // `claude auth status --json` exits 1 when logged out, but still prints JSON on stdout.
    const text = String(error?.stdout || error?.stderr || "").trim();
    if (text.startsWith("{")) {
      try {
        const parsed = JSON.parse(text);
        return {
          loggedIn: parsed?.loggedIn === true,
          authMethod: parsed?.authMethod ?? null,
          detail: parsed?.loggedIn === true
            ? `已登录${parsed?.authMethod ? `（${parsed.authMethod}）` : ""}`
            : "未登录，请先点击「登录」",
          raw: parsed,
        };
      } catch {}
    }
    return {
      loggedIn: false,
      detail: cappedText(text || error?.message || String(error)) || "未登录，请先点击「登录」",
      raw: null,
    };
  }
}

export async function readCodexAuthStatus(executable, env = process.env) {
  try {
    const { stdout, stderr } = await execFileAsync(executable, ["login", "status"], {
      env,
      encoding: "utf8",
      timeout: 8_000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    const text = String(stdout || stderr || "").trim();
    const loggedIn = /logged in/i.test(text) && !/not logged in/i.test(text);
    return {
      loggedIn,
      detail: loggedIn ? cappedText(text.split("\n")[0] || "已登录") : "未登录，请先点击「登录」",
      raw: text,
    };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { loggedIn: false, detail: `Executable '${executable}' was not found`, raw: null };
    }
    const detail = cappedText(error?.stderr || error?.message || String(error));
    const loggedIn = /logged in/i.test(detail) && !/not logged in/i.test(detail);
    return { loggedIn, detail: loggedIn ? detail : (detail || "未登录，请先点击「登录」"), raw: detail };
  }
}

export async function readCursorCliAuthStatus(invocation, env = process.env) {
  const command = typeof invocation === "string" ? invocation : invocation?.command;
  const args = typeof invocation === "string" ? ["status"] : (invocation?.args ?? ["status"]);
  if (
    (typeof env?.CURSOR_API_KEY === "string" && env.CURSOR_API_KEY.trim())
    || (typeof env?.GROK_BUILD_API_KEY === "string" && env.GROK_BUILD_API_KEY.trim())
  ) {
    return { loggedIn: true, detail: "已通过环境变量 API Key 鉴权", raw: "api-key" };
  }
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      env,
      encoding: "utf8",
      timeout: 8_000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    const text = stripAnsi(`${stdout || ""}\n${stderr || ""}`).trim();
    const loggedIn = /logged in|authenticated/i.test(text)
      && !/not logged in|unauthenticated|partially authenticated/i.test(text);
    const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    return {
      loggedIn,
      detail: loggedIn ? cappedText(firstLine || "已登录") : (cappedText(firstLine) || "未登录，请先点击「登录」"),
      raw: text,
    };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { loggedIn: false, detail: `Executable '${command}' was not found`, raw: null };
    }
    const text = stripAnsi(error?.stdout || error?.stderr || error?.message || String(error)).trim();
    const loggedIn = /logged in|authenticated/i.test(text)
      && !/not logged in|unauthenticated|partially authenticated/i.test(text);
    const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    return {
      loggedIn,
      detail: cappedText(firstLine) || "未登录，请先点击「登录」",
      raw: text,
    };
  }
}
