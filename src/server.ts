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

export const VERSION = "0.1.1";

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
    content: [{ type: "text" as const, text: JSON.stringify({ refused: true, message, ...extra }, null, 2) }],
    isError: true,
  };
}

const commandSchema = z
  .string()
  .describe('Command path without "xbox" and without options, e.g. "playtest list" or "playfab mps build list".');
const argsSchema = z
  .array(z.string())
  .default([])
  .describe('Options and values, one per item, e.g. ["--store-id", "9N0000000000"]. Never --output, --no-input or --confirm.');

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

export function createServer(opts: RunnerOptions, mode: Mode): McpServer {
  const server = new McpServer(
    { name: "xbox-cli", version: VERSION },
    {
      instructions: [
        "Tools for the XBOX CLI (`xbox`): Partner Center games, sandboxes, playtests and test accounts, XBOX services configuration, and PlayFab.",
        "Start with xbox_auth_status, then xbox_context_get to see which seller and titles are the defaults. Confirm the title with the user once before anything substantive.",
        "Read xbox_help for a command before running it: the installed CLI is the authority on its options. Read the xbox://skill resource (or xbox_skill) once per session.",
        `This server runs in '${mode}' mode.` +
          (mode === "read-only"
            ? " Only reads are available; tell the user to set XBOX_MCP_MODE=write if they want changes."
            : " Before xbox_change, tell the user exactly what will change and on which title or seller, and wait for approval."),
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
      description: "Returns `xbox --skill`: where to start common tasks and where to find how XBOX services behave. Read once per session.",
      annotations: READ_ONLY,
    },
    async () => reply(await runXbox(opts, ["--skill"], { interactive: true })),
  );

  server.registerTool(
    "xbox_help",
    {
      title: "Help for an XBOX CLI command",
      description:
        "Shows the installed CLI's Help for a command: its options, output, exit codes, and a SAFETY section saying whether it reads or changes something. Omit command for the top-level list.",
      inputSchema: { command: z.string().optional().describe('e.g. "playtest create" or "playfab mps build"') },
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
      description: 'Whether someone is signed in to the XBOX CLI, and as whom. {"signedIn":false} means nobody is.',
      annotations: READ_ONLY,
    },
    async () => reply(await runXbox(opts, ["auth", "status"])),
  );

  server.registerTool(
    "xbox_auth_login",
    {
      title: "Sign in (opens a browser)",
      description:
        "Opens the system browser on the user's machine to sign in with Microsoft Entra ID. Only call when xbox_auth_status says nobody is signed in, and tell the user to finish the sign-in in the browser.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      const r = await runXbox(opts, ["auth", "login"], { interactive: true });
      await audit(opts, { tool: "xbox_auth_login", exitCode: r.exitCode });
      return reply(r);
    },
  );

  server.registerTool(
    "xbox_context_get",
    {
      title: "Saved defaults",
      description: "Saved default seller, title, sandbox and PlayFab title that commands use when no flag is passed.",
      inputSchema: { profile: z.string().optional() },
      annotations: READ_ONLY,
    },
    async ({ profile }) => reply(await runXbox(opts, ["context", "get", ...(profile ? ["--profile", profile] : [])])),
  );

  server.registerTool(
    "xbox_context_set",
    {
      title: "Save a default",
      description:
        "Saves a default for later commands (local CLI state only). Keys: seller-id, title-id, sandbox-id, playfab-title-id. Changing a default changes what later commands act on, so say so to the user.",
      inputSchema: {
        key: z.enum(["seller-id", "title-id", "sandbox-id", "playfab-title-id"]),
        value: z.string().min(1),
        profile: z.string().optional(),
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

  const curated: Array<{ name: string; title: string; path: string[]; description: string; flags?: Record<string, string> }> = [
    { name: "xbox_seller_list", title: "List sellers", path: ["seller", "list"], description: "Partner Center sellers available to the signed-in user." },
    { name: "xbox_game_list", title: "List games", path: ["game", "list"], description: "The seller's games with their Store IDs and XBOX title IDs. Can take a minute for large sellers." },
    { name: "xbox_sandbox_list", title: "List sandboxes", path: ["sandbox", "list"], description: "The seller's XBOX sandboxes." },
  ];
  for (const c of curated) {
    server.registerTool(
      c.name,
      {
        title: c.title,
        description: c.description,
        inputSchema: { seller_id: z.string().optional().describe("Defaults to the saved seller."), args: argsSchema },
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
      description: "Playtests of one game, by Store ID or XBOX title ID.",
      inputSchema: { store_id: z.string().optional(), title_id: z.string().optional(), args: argsSchema },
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
        "Without running anything, says whether a command reads or changes state, whether it can be undone, which tool can run it in this server's mode, and the exact command line.",
      inputSchema: { command: commandSchema, args: argsSchema },
      annotations: { ...READ_ONLY, openWorldHint: false },
    },
    async ({ command, args }) => {
      const path = parseCommand(command);
      const c = classify(path, args);
      const tool = allowedInRead(c.kind) ? "xbox_read" : allowedInChange(c.kind, mode) ? "xbox_change" : null;
      const body = {
        ...c,
        mode,
        tool,
        needsConfirm: needsConfirmFlag(path, args),
        commandLine: ["xbox", ...path, ...args, "--no-input", "--output", "json-compact"].join(" "),
        ...(tool ? {} : { why: c.kind === "irreversible" ? "Needs XBOX_MCP_MODE=full." : c.kind === "blocked" ? c.reason : "Needs XBOX_MCP_MODE=write." }),
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }] };
    },
  );

  server.registerTool(
    "xbox_read",
    {
      title: "Run a read-only XBOX CLI command",
      description:
        "Runs any XBOX CLI command that only reads (list, get, status, diff, history, download, …), including `playfab api` with a Get*, List* or Search* operation. Refuses anything that changes state. Output is JSON.",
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
          hint: c.kind === "blocked" ? undefined : mode === "read-only" ? "This server is read-only." : "Use xbox_change after the user approves.",
        });
      }
      return reply(await runXbox(opts, [...path, ...args]), { kind: c.kind });
    },
  );

  if (mode !== "read-only") {
    server.registerTool(
      "xbox_change",
      {
        title: "Run an XBOX CLI command that changes something",
        description: [
          "Runs an XBOX CLI command that changes Partner Center, XBOX services, PlayFab, or this PC's sandbox, acting with the signed-in user's permissions, often on production titles.",
          "Before calling: read the command's xbox_help, tell the user exactly what will change and on which title, seller and sandbox, and get their approval.",
          "Pass confirm: true only after that approval; commands that ask for confirmation refuse without it.",
          mode === "full"
            ? "This server allows irreversible commands (game/sandbox create, RETAIL publishes, …). Check the docs before proposing one."
            : "Irreversible commands (game/sandbox create, RETAIL publishes, …) are refused in this mode.",
          "Exit code 3 means the outcome is unknown: read the state before retrying.",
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
          await audit(opts, { tool: "xbox_change", refused: true, kind: c.kind, argv: [...path, ...redactArgs(args)], summary });
          return refuse(`Refused: ${c.reason}`, {
            kind: c.kind,
            hint: c.kind === "irreversible" ? "The user can run it in a terminal, or restart this server with XBOX_MCP_MODE=full." : undefined,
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
  }

  return server;
}
