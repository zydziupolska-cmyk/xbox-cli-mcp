import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  allowedInChange,
  allowedInRead,
  checkArgs,
  classify,
  type Mode,
  needsConfirmFlag,
  parseCommand,
} from "./safety.js";
import { audit, redactArgs, type RunnerOptions, type RunResult, runXbox } from "./runner.js";

export const VERSION = "0.1.3";

function reply(result: RunResult, extra: Record<string, unknown> = {}) {
  const body: Record<string, unknown> = { ...extra, exitCode: result.exitCode };
  if (result.data !== undefined) body.data = result.data;
  else if (result.stdout) body.stdout = result.stdout;
  if (result.error !== undefined) body.error = result.error;
  else if (result.stderr) body.stderr = result.stderr;
  if (result.note) body.note = result.note;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }],
    isError: result.exitCode !== 0,
  };
}

function refuse(message: string, extra: Record<string, unknown> = {}) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ refused: true, changed: false, message, ...extra }, null, 2) }],
    isError: true,
  };
}

const commandSchema = z
  .string()
  .describe('Command path without "xbox" and without options, e.g. "playtest list" or "playfab mps build list". xbox_help lists the commands.');
const argsSchema = z
  .array(z.string())
  .default([])
  .describe('Options and values, one per item, e.g. ["--store-id", "9N0000000000"]. Never --output, --no-input or --confirm: the server sets those.');
const sellerSchema = z.string().optional().describe("Partner Center seller ID. Defaults to the saved seller (xbox_context_get).");

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const ENABLE: Record<Mode, string> = {
  "read-only": "The user can allow changes by restarting this server with XBOX_MCP_MODE=write (or full for irreversible commands).",
  write: "Irreversible commands need XBOX_MCP_MODE=full; the user can also run them in a terminal.",
  full: "",
};

export function createServer(opts: RunnerOptions, mode: Mode): McpServer {
  const server = new McpServer(
    { name: "xbox-cli", version: VERSION },
    {
      instructions: [
        "Tools for Microsoft's XBOX CLI (`xbox`): Partner Center games, sellers, sandboxes, playtests and test accounts; XBOX services configuration; PlayFab.",
        "Start with xbox_auth_status (sign in with xbox_auth_login if needed), then xbox_context_get to see the default seller and titles. Confirm the title with the user once before anything substantive.",
        "For common lookups use xbox_seller_list, xbox_game_list, xbox_sandbox_list and xbox_playtest_list. For any other read, look the command up with xbox_help and run it with xbox_read.",
        "To change something: xbox_help for the command, xbox_classify to see whether it can be undone, tell the user exactly what will change on which title, seller and sandbox, get approval, then xbox_change.",
        `This server runs in '${mode}' mode.` + (ENABLE[mode] ? ` ${ENABLE[mode]}` : " All commands are allowed after user approval."),
      ].join("\n"),
    },
  );

  // ---------- skill & help ----------

  server.registerResource(
    "xbox-skill",
    "xbox://skill",
    { title: "XBOX CLI agent skill", description: "Output of `xbox --skill`: how an agent should use the CLI.", mimeType: "text/markdown" },
    async (uri) => {
      const r = await runXbox(opts, ["--skill"], { interactive: true });
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: r.stdout || r.stderr }] };
    },
  );

  server.registerTool(
    "xbox_skill",
    {
      title: "Read the XBOX CLI agent skill",
      description:
        "Returns the agent guide built into the installed XBOX CLI (`xbox --skill`): which command starts each common task and where the XBOX documentation explains how the services behave. Read it once per session, before the first substantive task. Changes nothing.",
      annotations: READ_ONLY,
    },
    async () => reply(await runXbox(opts, ["--skill"], { interactive: true })),
  );

  server.registerTool(
    "xbox_help",
    {
      title: "Help for an XBOX CLI command",
      description:
        "Returns the installed CLI's Help for a command: its options, output, exit codes, and a SAFETY section saying whether it reads or changes something. Use it before running any command through xbox_read or xbox_change, because the installed CLI is the authority on its options. Omit command to list all commands. Changes nothing.",
      inputSchema: { command: z.string().optional().describe('e.g. "playtest create" or "playfab mps build". Omit for the top-level list.') },
      annotations: READ_ONLY,
    },
    async ({ command }) => {
      const path = command ? parseCommand(command) : [];
      return reply(await runXbox(opts, ["help", ...path], { interactive: true }));
    },
  );

  // ---------- auth & context ----------

  server.registerTool(
    "xbox_auth_status",
    {
      title: "Sign-in status",
      description:
        'Returns whether someone is signed in to the XBOX CLI and as whom, e.g. {"signedIn":true,"username":"dev@studio.com"}; {"signedIn":false} means nobody is. Call it first in a session. Changes nothing.',
      annotations: READ_ONLY,
    },
    async () => reply(await runXbox(opts, ["auth", "status"])),
  );

  server.registerTool(
    "xbox_auth_login",
    {
      title: "Sign in (opens a browser)",
      description:
        "Opens the system browser on the user's machine to sign in to the XBOX CLI with Microsoft Entra ID, and waits until the sign-in finishes. Use it only when xbox_auth_status reports signedIn:false, and tell the user to complete the sign-in in their browser. Changes only local sign-in state.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      const r = await runXbox(opts, ["auth", "login"], { interactive: true });
      await audit(opts, { tool: "xbox_auth_login", exitCode: r.exitCode });
      return reply(r);
    },
  );

  server.registerTool(
    "xbox_auth_logout",
    {
      title: "Sign out",
      description:
        "Signs the XBOX CLI out on this machine and removes its cached credentials. Use it when the user asks to sign out or to switch accounts (then xbox_auth_login). Changes only local sign-in state; nothing in Partner Center.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const r = await runXbox(opts, ["auth", "logout"]);
      await audit(opts, { tool: "xbox_auth_logout", exitCode: r.exitCode });
      return reply(r);
    },
  );

  server.registerTool(
    "xbox_context_get",
    {
      title: "Saved defaults",
      description:
        "Returns the saved defaults (seller ID, XBOX title ID, sandbox ID, PlayFab title ID) that commands use when no flag is passed. Check it before any change, so you know which title and sandbox the change would hit. Changes nothing.",
      inputSchema: { profile: z.string().optional().describe("Profile name. Defaults to XBOX_PROFILE, then 'default'.") },
      annotations: READ_ONLY,
    },
    async ({ profile }) => reply(await runXbox(opts, ["context", "get", ...(profile ? ["--profile", profile] : [])])),
  );

  server.registerTool(
    "xbox_context_set",
    {
      title: "Save a default",
      description:
        "Saves a default seller ID, title ID, sandbox ID or PlayFab title ID for later commands. Changes only local CLI state, but every later command without that flag will act on the new value, so tell the user what it now points at.",
      inputSchema: {
        key: z.enum(["seller-id", "title-id", "sandbox-id", "playfab-title-id"]).describe("Which default to save."),
        value: z.string().min(1).describe("The ID, e.g. a seller ID from xbox_seller_list or a title ID from xbox_game_list."),
        profile: z.string().optional().describe("Profile name. Defaults to XBOX_PROFILE, then 'default'."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ key, value, profile }) => {
      const argv = ["context", "set", key, value, ...(profile ? ["--profile", profile] : [])];
      const r = await runXbox(opts, argv);
      await audit(opts, { tool: "xbox_context_set", argv, exitCode: r.exitCode });
      return reply(r);
    },
  );

  // ---------- curated reads ----------

  const curated: Array<{ name: string; title: string; path: string[]; description: string }> = [
    {
      name: "xbox_seller_list",
      title: "List sellers",
      path: ["seller", "list"],
      description:
        "Lists the Partner Center sellers (developer accounts) the signed-in user belongs to, with their seller IDs. Use it to find the seller ID for other commands or for xbox_context_set. Changes nothing.",
    },
    {
      name: "xbox_game_list",
      title: "List games",
      path: ["game", "list"],
      description:
        "Lists a seller's games with their names, Store IDs (e.g. 9N0000000000) and XBOX title IDs (e.g. 1234ABCD), which most other commands need. Can take a minute for sellers with many games. Changes nothing.",
    },
    {
      name: "xbox_sandbox_list",
      title: "List sandboxes",
      path: ["sandbox", "list"],
      description:
        "Lists a seller's XBOX sandboxes (development environments such as ABCD.1, plus CERT and RETAIL) with their IDs. Use it to pick the sandbox for XBOX services configuration and test accounts. Changes nothing.",
    },
  ];
  for (const c of curated) {
    server.registerTool(
      c.name,
      {
        title: c.title,
        description: c.description,
        inputSchema: { seller_id: sellerSchema, args: argsSchema },
        annotations: READ_ONLY,
      },
      async ({ seller_id, args }) => {
        checkArgs(args);
        return reply(await runXbox(opts, [...c.path, ...(seller_id ? ["--seller-id", seller_id] : []), ...args]));
      },
    );
  }

  server.registerTool(
    "xbox_playtest_list",
    {
      title: "List playtests",
      description:
        "Lists the playtests of one game with their IDs, names, status (Draft, Scheduled, Live) and dates. Pass the game's Store ID or XBOX title ID from xbox_game_list. Changes nothing.",
      inputSchema: {
        store_id: z.string().optional().describe("Store ID of the game, e.g. 9N0000000000."),
        title_id: z.string().optional().describe("XBOX title ID of the game, e.g. 1234ABCD. Used when store_id is omitted."),
        args: argsSchema,
      },
      annotations: READ_ONLY,
    },
    async ({ store_id, title_id, args }) => {
      checkArgs(args);
      if (!store_id && !title_id) return refuse("Pass store_id or title_id. xbox_game_list shows both.");
      const id = store_id ? ["--store-id", store_id] : ["--title-id", title_id!];
      return reply(await runXbox(opts, ["playtest", "list", ...id, ...args]));
    },
  );

  // ---------- generic ----------

  server.registerTool(
    "xbox_classify",
    {
      title: "Check what a command would do",
      description:
        "Use this when the user asks what a command would do, whether it is safe, or whether it can be undone, and before proposing any change. Without running anything, it reports whether an XBOX CLI command reads or changes state, whether the change can be undone, which tool runs it (xbox_read or xbox_change), whether this server's mode allows it, and the exact command line. xbox_help explains the command's options; this tool tells you what this server will let it do.",
      inputSchema: { command: commandSchema, args: argsSchema },
      annotations: { ...READ_ONLY, openWorldHint: false },
    },
    async ({ command, args }) => {
      const path = parseCommand(command);
      const c = classify(path, args);
      const tool = c.kind === "blocked" ? null : allowedInRead(c.kind) ? "xbox_read" : "xbox_change";
      const allowedNow = tool === "xbox_read" || (tool === "xbox_change" && allowedInChange(c.kind, mode));
      const body = {
        ...c,
        mode,
        tool,
        allowedNow,
        needsConfirm: needsConfirmFlag(path, args),
        commandLine: ["xbox", ...path, ...args, "--no-input", "--output", "json-compact"].join(" "),
        ...(allowedNow ? {} : { howToEnable: c.kind === "blocked" ? c.reason : c.kind === "irreversible" ? "Needs XBOX_MCP_MODE=full." : "Needs XBOX_MCP_MODE=write." }),
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }] };
    },
  );

  server.registerTool(
    "xbox_read",
    {
      title: "Run a read-only XBOX CLI command",
      description:
        "Runs any XBOX CLI command that only reads: list, get, status, diff, history, download, and `playfab api` with a Get*, List* or Search* operation. Use it for reads that the xbox_*_list tools don't cover; look the command up with xbox_help first. Refuses anything that changes state. Returns the command's JSON output, or its error and what the exit code means.",
      inputSchema: { command: commandSchema, args: argsSchema },
      annotations: READ_ONLY,
    },
    async ({ command, args }) => {
      const path = parseCommand(command);
      checkArgs(args);
      const c = classify(path, args);
      if (!allowedInRead(c.kind)) {
        return refuse(`'${path.join(" ")}' isn't read-only: ${c.reason}`, {
          kind: c.kind,
          hint: c.kind === "blocked" ? undefined : "Use xbox_change after the user approves.",
        });
      }
      return reply(await runXbox(opts, [...path, ...args]), { kind: c.kind });
    },
  );

  server.registerTool(
    "xbox_change",
    {
      title: "Run an XBOX CLI command that changes something",
      description: [
        "Runs an XBOX CLI command that changes Partner Center (games, playtests, audiences, test accounts, sandboxes), XBOX services configuration, PlayFab, or this PC's sandbox, with the signed-in user's permissions, often on production titles.",
        "Before calling: read the command's xbox_help, check it with xbox_classify, tell the user exactly what will change on which title, seller and sandbox, and get their approval. Pass confirm: true only after that approval.",
        "Allowed by mode: read-only allows nothing (the tool explains how to enable it), write allows reversible changes, full also allows irreversible ones (game/sandbox create, RETAIL publishes).",
        "Returns the command's output. Exit code 3 means the outcome is unknown: read the state with xbox_read before retrying.",
      ].join(" "),
      inputSchema: {
        command: commandSchema,
        args: argsSchema,
        summary: z.string().min(10).describe("One sentence for the audit log: what changes, on which title/seller/sandbox, and that the user approved it."),
        confirm: z.boolean().default(false).describe("Adds --confirm. Only after the user approved this exact change."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ command, args, summary, confirm }) => {
      const path = parseCommand(command);
      checkArgs(args);
      const c = classify(path, args);
      if (allowedInRead(c.kind)) return refuse(`'${path.join(" ")}' only reads; use xbox_read.`);
      if (!allowedInChange(c.kind, mode)) {
        await audit(opts, { tool: "xbox_change", refused: true, mode, kind: c.kind, argv: [...path, ...redactArgs(args)], summary });
        return refuse(c.kind === "blocked" ? `Refused: ${c.reason}` : `Not allowed in '${mode}' mode: ${c.reason}`, {
          kind: c.kind,
          mode,
          howToEnable: c.kind === "blocked" ? undefined : ENABLE[mode],
        });
      }
      const needs = needsConfirmFlag(path, args);
      if (needs && !confirm) {
        return refuse("This command asks for confirmation. Show the user the change, then call again with confirm: true.", { kind: c.kind });
      }
      const argv = [...path, ...args, ...(confirm ? ["--confirm"] : [])];
      const r = await runXbox(opts, argv);
      await audit(opts, {
        tool: "xbox_change",
        kind: c.kind,
        argv: [...path, ...redactArgs(args), ...(confirm ? ["--confirm"] : [])],
        summary,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
      });
      return reply(r, { kind: c.kind });
    },
  );

  return server;
}
