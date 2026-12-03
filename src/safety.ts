// Classifies an XBOX CLI invocation before the MCP server runs it.
//
// The rules follow the CLI's own docs (docs/safety.md, docs/commands.md):
// - only commands that read are allowed through the read tool;
// - a PlayFab operation is read-only only when its name starts with Get, List or Search;
// - a few commands create things that can never be deleted, or publish to RETAIL —
//   those are "irreversible" and need the server's most permissive mode;
// - anything the server does not recognise is treated as a change (fail safe).

export type Mode = "read-only" | "write" | "full";

export type Kind =
  | "read" // reads remote state only
  | "local" // reads remote state and writes local files (download), or changes local CLI state
  | "write" // changes remote or machine state
  | "irreversible" // changes that can't be undone through the CLI or Partner Center
  | "blocked"; // never run through MCP

export interface Classification {
  kind: Kind;
  reason: string;
}

/** Leaf verbs that only read. */
const READ_LEAVES = new Set([
  "list",
  "get",
  "status",
  "diff",
  "history",
  "is-member",
  "played-titles",
  "list-archived",
  "list-tags",
  "get-logs",
  "get-session-logs",
  "get-download-url",
  "get-upload-url",
  "wait", // job wait: polls a job that already exists
  "info",
  "upgrade", // only checks for a newer release and prints instructions
]);

/** Leaf verbs that read remote state but write local files. */
const LOCAL_FILE_LEAVES = new Set(["download"]);

/** Commands that can't be undone by the CLI or in Partner Center (docs/safety.md). */
const IRREVERSIBLE = new Set([
  "game create",
  "sandbox create",
  "xbl business-partner create",
  "xbl relying-party create",
  "xbl web-service certificate create",
  "xbl binding create", // publishes title-wide configuration of both games, RETAIL included
  "xbl binding delete",
  "playfab privacy export", // emails player data; can't be recalled
]);

/** Commands that are not useful or not safe over MCP. */
const BLOCKED: Record<string, string> = {
  "auth login": "Use the xbox_auth_login tool, which opens the browser sign-in.",
  completion: "Prints a shell completion script; not useful over MCP.",
  feedback: "Opens a browser bug report; run it yourself in a terminal.",
  "report-issue": "Opens a browser bug report; run it yourself in a terminal.",
};

const TOKEN = /^[a-z][a-z0-9-]*$/;

export function parseCommand(command: string): string[] {
  const tokens = command.trim().replace(/^xbox\s+/, "").split(/\s+/).filter(Boolean);
  if (tokens.length === 0) throw new Error("Empty command.");
  for (const t of tokens) {
    if (!TOKEN.test(t)) {
      throw new Error(
        `'${t}' is not a command word. Put the command path (e.g. "playtest list") in 'command' and every option or value in 'args'.`,
      );
    }
  }
  return tokens;
}

/** Flags that give confirmation. Only the change tool's explicit `confirm` may add one. */
const CONFIRM_FLAGS = new Set(["--confirm", "--yes", "-y"]);

/** Flags the server controls itself. */
const RESERVED_FLAGS = new Set(["--output", "-o", "--no-input", "--skill", "--help", "-h", "-?"]);

export function checkArgs(args: string[]): void {
  for (const a of args) {
    const flag = a.split("=")[0];
    if (CONFIRM_FLAGS.has(flag)) {
      throw new Error(
        `Don't pass ${flag} in args. Use xbox_change with confirm: true, after the user approved this exact change.`,
      );
    }
    if (RESERVED_FLAGS.has(flag)) {
      throw new Error(`${flag} is set by the server; remove it from args.`);
    }
  }
}

function argValue(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === name) return args[i + 1];
    if (a.startsWith(name + "=")) return a.slice(name.length + 1);
  }
  return undefined;
}

/** Name of a PlayFab operation from its API path: "/Admin/GetTitleData" -> "GetTitleData". */
export function playfabOperation(apiPath: string | undefined): string | undefined {
  if (!apiPath) return undefined;
  const parts = apiPath.split("/").filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 1] : undefined;
}

export function classify(path: string[], args: string[]): Classification {
  const joined = path.join(" ");
  const leaf = path[path.length - 1];

  for (const [prefix, reason] of Object.entries(BLOCKED)) {
    if (joined === prefix || joined.startsWith(prefix + " ")) return { kind: "blocked", reason };
  }

  if (joined === "help") return { kind: "read", reason: "Help." };

  if (path[0] === "auth") {
    if (leaf === "status") return { kind: "read", reason: "Reads sign-in state." };
    return { kind: "local", reason: "Changes local sign-in state." };
  }

  if (path[0] === "context") {
    if (leaf === "get" || leaf === "list") return { kind: "read", reason: "Reads saved context." };
    return { kind: "local", reason: "Changes saved defaults in local CLI state." };
  }

  // Raw PlayFab passthrough: the operation decides.
  if (joined === "playfab api") {
    const op = playfabOperation(args.find((a) => a.startsWith("/")));
    if (!op) return { kind: "write", reason: "PlayFab API path not found in args; treated as a change." };
    if (/^(Get|List|Search)/.test(op)) return { kind: "read", reason: `PlayFab ${op} only reads.` };
    return { kind: "write", reason: `PlayFab ${op} changes state (only Get*, List* and Search* read).` };
  }

  if (IRREVERSIBLE.has(joined)) {
    return { kind: "irreversible", reason: `'${joined}' can't be undone by the CLI or in Partner Center.` };
  }

  if (joined === "xbl config publish") {
    if (args.includes("--validate-only")) return { kind: "read", reason: "Validate-only publish changes nothing." };
    const scope = argValue(args, "--scope");
    const sandbox = argValue(args, "--sandbox-id");
    const source = argValue(args, "--source-sandbox-id");
    if (scope === "title" || scope === "account") {
      return { kind: "irreversible", reason: `--scope ${scope} goes live in every sandbox, RETAIL included.` };
    }
    if (!sandbox) {
      return { kind: "irreversible", reason: "No --sandbox-id: the saved default could be RETAIL. Pass it explicitly." };
    }
    if (["RETAIL", "CERT", "CERT.DEBUG", "ALL", "HIDDEN"].includes(sandbox.toUpperCase())) {
      return { kind: "irreversible", reason: `Publishing to ${sandbox} affects released or certification configuration.` };
    }
    if (source && source !== sandbox) {
      return { kind: "irreversible", reason: "Cross-sandbox publish replaces the destination's global title storage files." };
    }
    return { kind: "write", reason: `Publishes configuration to sandbox ${sandbox}.` };
  }

  if (READ_LEAVES.has(leaf)) return { kind: "read", reason: "Reads only." };
  if (LOCAL_FILE_LEAVES.has(leaf)) return { kind: "local", reason: "Reads remote state and writes local files." };

  return { kind: "write", reason: `'${joined}' changes state.` };
}

/** Which kinds each mode allows, per tool. */
export function allowedInRead(kind: Kind): boolean {
  return kind === "read" || kind === "local";
}

export function allowedInChange(kind: Kind, mode: Mode): boolean {
  if (kind === "blocked") return false;
  if (kind === "irreversible") return mode === "full";
  return mode === "write" || mode === "full";
}

/** Commands whose CLI asks for confirmation, so the change tool must pass --confirm. */
export function needsConfirmFlag(path: string[], args: string[]): boolean {
  const joined = path.join(" ");
  const op = joined === "playfab api" ? playfabOperation(args.find((a) => a.startsWith("/"))) : undefined;
  if (op && /^(Delete|Shutdown)/.test(op)) return true;
  if (path[0] === "playfab" && /^(delete|shutdown|revoke)$/.test(path[path.length - 1])) return true;
  return [
    "audience create",
    "audience update",
    "game create",
    "playtest create",
    "playtest update",
    "playtest publish",
    "playtest delete",
    "sandbox create",
    "test-account batch create",
    "test-account batch update",
    "test-account batch delete",
    "xbl binding create",
    "xbl binding delete",
    "xbl business-partner create",
    "xbl global-storage delete",
    "xbl relying-party create",
    "xbl web-service delete",
    "xbl web-service certificate create",
    "xbl config publish",
    "pc sandbox set",
    "playfab api-policy set",
    "playfab service-principal revoke",
    "playfab economy inventory operation execute",
  ].includes(joined);
}
