#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { runnerOptionsFromEnv } from "./runner.js";
import type { Mode } from "./safety.js";
import { createServer, VERSION } from "./server.js";

const MODES: Mode[] = ["read-only", "write", "full"];

function parseMode(): Mode {
  const flag = process.argv.find((a) => a.startsWith("--mode="))?.slice(7);
  const value = (flag || process.env.XBOX_MCP_MODE || "read-only").toLowerCase() as Mode;
  if (!MODES.includes(value)) {
    console.error(`xbox-mcp: unknown mode '${value}'. Use one of: ${MODES.join(", ")}.`);
    process.exit(2);
  }
  return value;
}

if (process.argv.includes("--version")) {
  console.log(VERSION);
  process.exit(0);
}

const mode = parseMode();
const server = createServer(runnerOptionsFromEnv(), mode);
await server.connect(new StdioServerTransport());
console.error(`xbox-mcp ${VERSION} running on stdio (mode: ${mode})`);
