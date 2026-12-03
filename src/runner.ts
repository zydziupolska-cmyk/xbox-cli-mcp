import { execFile } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  data?: unknown; // stdout parsed as JSON, when it is JSON
  error?: unknown; // stderr parsed as JSON, when it is JSON
  note?: string; // what the exit code means
  timedOut?: boolean;
  durationMs: number;
}

export interface RunnerOptions {
  bin: string;
  timeoutMs: number;
  maxOutputBytes: number;
  auditLog: string | null;
}

export function runnerOptionsFromEnv(env = process.env): RunnerOptions {
  const audit = env.XBOX_MCP_AUDIT_LOG;
  return {
    bin: env.XBOX_MCP_BIN || "xbox",
    timeoutMs: Number(env.XBOX_MCP_TIMEOUT_MS) || 10 * 60 * 1000,
    maxOutputBytes: Number(env.XBOX_MCP_MAX_OUTPUT_BYTES) || 200_000,
    auditLog: audit === "off" ? null : audit || join(homedir(), ".xbox-mcp", "audit.jsonl"),
  };
}

const EXIT_NOTES: Record<number, string> = {
  1: "The command failed. See the error.",
  3: "OUTCOME UNKNOWN: the change was sent but may or may not have been applied. Read the affected state before running it again. Do not retry blindly.",
  4: "The request was accepted but the wait ended. Do not run it again; follow the job with the command's job/status subcommand.",
  130: "Interrupted. If it stopped at a confirmation, nothing changed; otherwise check stderr for whether a change was sent.",
};

function tryJson(text: string): unknown {
  const t = text.trim();
  if (!t || !(t.startsWith("{") || t.startsWith("["))) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    // stderr may hold several JSON lines or a row before the JSON; try the last line
    const last = t.split("\n").pop()!;
    try {
      return JSON.parse(last);
    } catch {
      return undefined;
    }
  }
}

function truncate(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text;
  return text.slice(0, max) + `\n… [truncated by xbox-mcp at ${max} bytes; narrow the query or use --limit]`;
}

export async function runXbox(
  opts: RunnerOptions,
  argv: string[],
  { interactive = false }: { interactive?: boolean } = {},
): Promise<RunResult> {
  const cliArgs = interactive ? argv : [...argv, "--no-input"];
  // A JavaScript file as XBOX_MCP_BIN runs under this Node, so it works on Windows too,
  // where a script can't be started directly.
  const viaNode = /\.(c|m)?js$/i.test(opts.bin);
  const file = viaNode ? process.execPath : opts.bin;
  const fullArgs = viaNode ? [opts.bin, ...cliArgs] : cliArgs;
  const started = Date.now();
  return new Promise((resolve) => {
    const child = execFile(
      file,
      fullArgs,
      {
        timeout: opts.timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          XBOX_OUTPUT: "json-compact", // ignored by commands that don't write data
          NO_COLOR: "1",
        },
      },
      (err, stdout, stderr) => {
        const durationMs = Date.now() - started;
        let exitCode = 0;
        let timedOut = false;
        if (err) {
          const e = err as NodeJS.ErrnoException & { code?: unknown; killed?: boolean; signal?: string };
          if (e.code === "ENOENT") {
            resolve({
              exitCode: 127,
              stdout: "",
              stderr: `The xbox CLI was not found at '${opts.bin}'. Install it (winget install XBOX.cli, or the install script from https://github.com/xbox/cli) or set XBOX_MCP_BIN.`,
              durationMs,
            });
            return;
          }
          timedOut = Boolean(e.killed && e.signal === "SIGTERM");
          exitCode = typeof e.code === "number" ? e.code : timedOut ? 124 : 1;
        }
        const result: RunResult = {
          exitCode,
          stdout: truncate(stdout, opts.maxOutputBytes),
          stderr: truncate(stderr, opts.maxOutputBytes),
          durationMs,
        };
        const data = tryJson(stdout);
        if (data !== undefined) {
          result.data = data;
          result.stdout = "";
        }
        const error = tryJson(stderr);
        if (error !== undefined) result.error = error;
        if (timedOut) {
          result.timedOut = true;
          result.note = `Timed out after ${opts.timeoutMs} ms. If this was a change, its outcome is unknown: read the state before retrying.`;
        } else if (EXIT_NOTES[exitCode]) {
          result.note = EXIT_NOTES[exitCode];
        }
        resolve(result);
      },
    );
    child.stdin?.end();
  });
}

const SECRET_FLAG = /^--(body|data|operations|password|secret|token|item)$/i;

export function redactArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const [flag, inline] = a.split(/=(.*)/s);
    if (SECRET_FLAG.test(flag)) {
      if (inline !== undefined) out.push(`${flag}=<redacted>`);
      else {
        out.push(a, "<redacted>");
        i++;
      }
    } else out.push(a);
  }
  return out;
}

export async function audit(opts: RunnerOptions, entry: Record<string, unknown>): Promise<void> {
  if (!opts.auditLog) return;
  try {
    await mkdir(dirname(opts.auditLog), { recursive: true });
    await appendFile(opts.auditLog, JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n");
  } catch {
    // auditing must never break a command
  }
}
