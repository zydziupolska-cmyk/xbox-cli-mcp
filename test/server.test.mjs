import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = dirname(fileURLToPath(import.meta.url));
const fake = join(here, "fake-xbox.mjs");
chmodSync(fake, 0o755);
const auditDir = mkdtempSync(join(tmpdir(), "xbox-mcp-"));

async function connect(mode) {
  const auditLog = join(auditDir, `${mode}.jsonl`);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(here, "..", "dist", "index.js"), `--mode=${mode}`],
    env: { ...process.env, XBOX_MCP_BIN: fake, XBOX_MCP_AUDIT_LOG: auditLog },
    stderr: "ignore",
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  return { client, auditLog };
}

const body = (r) => JSON.parse(r.content[0].text);
const call = (c, name, args = {}) => c.callTool({ name, arguments: args });

let ro, rw, full;
before(async () => {
  ro = await connect("read-only");
  rw = await connect("write");
  full = await connect("full");
});
after(async () => {
  await Promise.all([ro, rw, full].map((s) => s.client.close()));
});

test("every mode lists xbox_change; read-only refuses it", async () => {
  const names = (await ro.client.listTools()).tools.map((t) => t.name);
  for (const n of ["xbox_read", "xbox_change", "xbox_auth_logout"]) assert.ok(names.includes(n), n);
  const r = await call(ro.client, "xbox_change", {
    command: "playtest publish",
    args: ["abc", "--store-id", "9N0000000000"],
    summary: "Publish playtest abc, approved by user",
    confirm: true,
  });
  assert.equal(r.isError, true);
  assert.equal(body(r).changed, false);
  assert.match(body(r).howToEnable, /XBOX_MCP_MODE=write/);
});

test("classify says whether the mode allows a command", async () => {
  const ro_ = body(await call(ro.client, "xbox_classify", { command: "playtest publish", args: ["abc"] }));
  assert.equal(ro_.tool, "xbox_change");
  assert.equal(ro_.allowedNow, false);
  const rw_ = body(await call(rw.client, "xbox_classify", { command: "playtest publish", args: ["abc"] }));
  assert.equal(rw_.allowedNow, true);
});

test("logout runs", async () => {
  const r = await call(ro.client, "xbox_auth_logout");
  assert.equal(r.isError, false);
  assert.deepEqual(body(r).data.argv, ["auth", "logout", "--no-input"]);
});

test("change tool is annotated destructive, read tool read-only", async () => {
  const tools = (await rw.client.listTools()).tools;
  assert.equal(tools.find((t) => t.name === "xbox_change").annotations.destructiveHint, true);
  assert.equal(tools.find((t) => t.name === "xbox_read").annotations.readOnlyHint, true);
});

test("auth status parses JSON", async () => {
  const r = await call(ro.client, "xbox_auth_status");
  assert.equal(body(r).data.signedIn, true);
});

test("game list via curated tool", async () => {
  const r = await call(ro.client, "xbox_game_list");
  assert.equal(body(r).data[0].titleId, "1234ABCD");
});

test("read passes --no-input and JSON output via env", async () => {
  const r = await call(ro.client, "xbox_read", { command: "playtest list", args: ["--store-id", "9N0000000000"] });
  const d = body(r).data;
  assert.deepEqual(d.argv, ["playtest", "list", "--store-id", "9N0000000000", "--no-input"]);
  assert.equal(d.output, "json-compact");
});

test("read refuses a write", async () => {
  const r = await call(ro.client, "xbox_read", { command: "playtest delete", args: ["abc"] });
  assert.equal(r.isError, true);
  assert.equal(body(r).refused, true);
});

test("read allows playfab api Get*, refuses Set*", async () => {
  const ok = await call(ro.client, "xbox_read", { command: "playfab api", args: ["/Admin/GetTitleData"] });
  assert.equal(ok.isError, false);
  const no = await call(ro.client, "xbox_read", { command: "playfab api", args: ["/Admin/SetTitleData", "--body", "{}"] });
  assert.equal(no.isError, true);
});

test("args can't smuggle --confirm or --output", async () => {
  for (const bad of ["--confirm", "-y", "--yes", "--output=json", "--no-input"]) {
    const r = await call(rw.client, "xbox_read", { command: "game list", args: [bad] });
    assert.equal(r.isError, true, bad);
  }
});

test("command words are validated (no shell tricks)", async () => {
  const r = await call(ro.client, "xbox_read", { command: "game list; rm -rf /" });
  assert.equal(r.isError, true);
});

test("validate-only publish is a read", async () => {
  const r = await call(ro.client, "xbox_read", {
    command: "xbl config publish",
    args: ["--title-id", "1234ABCD", "--sandbox-id", "RETAIL", "--validate-only"],
  });
  assert.equal(r.isError, false);
});

test("change needs confirm for commands that ask", async () => {
  const no = await call(rw.client, "xbox_change", {
    command: "playtest publish",
    args: ["abc", "--store-id", "9N0000000000"],
    summary: "Publish playtest abc for Example Game, approved by user",
  });
  assert.equal(no.isError, true);
  const yes = await call(rw.client, "xbox_change", {
    command: "playtest publish",
    args: ["abc", "--store-id", "9N0000000000"],
    summary: "Publish playtest abc for Example Game, approved by user",
    confirm: true,
  });
  assert.equal(yes.isError, false);
  assert.ok(body(yes).data.argv.includes("--confirm"));
});

test("write mode refuses irreversible; full allows", async () => {
  const args = { command: "sandbox create", args: ["--seller-id", "1"], summary: "Create a sandbox, approved by user", confirm: true };
  assert.equal((await call(rw.client, "xbox_change", args)).isError, true);
  assert.equal((await call(full.client, "xbox_change", args)).isError, false);
});

test("RETAIL publish and missing sandbox are irreversible", async () => {
  const base = { command: "xbl config publish", summary: "Publish config, approved by user", confirm: true };
  assert.equal((await call(rw.client, "xbox_change", { ...base, args: ["--title-id", "1", "--sandbox-id", "RETAIL"] })).isError, true);
  assert.equal((await call(rw.client, "xbox_change", { ...base, args: ["--title-id", "1"] })).isError, true);
  assert.equal((await call(rw.client, "xbox_change", { ...base, args: ["--title-id", "1", "--sandbox-id", "ABCD.1"] })).isError, false);
});

test("exit code 3 reports unknown outcome", async () => {
  const r = await call(rw.client, "xbox_change", {
    command: "xbl config save",
    args: ["--title-id", "1", "--sandbox-id", "ABCD.1", "--simulate-unknown"],
    summary: "Save achievements config, approved by user",
  });
  assert.equal(r.isError, true);
  assert.match(body(r).note, /OUTCOME UNKNOWN/);
  assert.equal(body(r).error.outcomeUnknown, true);
});

test("audit log records changes with secrets redacted", async () => {
  await call(rw.client, "xbox_change", {
    command: "playfab title-data set",
    args: ["--key", "motd", "--data", "secret-value"],
    summary: "Set message of the day, approved by user",
  });
  const lines = readFileSync(rw.auditLog, "utf8").trim().split("\n").map(JSON.parse);
  const last = lines.at(-1);
  assert.equal(last.tool, "xbox_change");
  assert.ok(last.argv.includes("<redacted>"));
  assert.ok(!JSON.stringify(last).includes("secret-value"));
});

test("classify explains without running", async () => {
  const r = await call(rw.client, "xbox_classify", { command: "game create", args: ["--name", "X"] });
  const d = body(r);
  assert.equal(d.kind, "irreversible");
  assert.equal(d.tool, "xbox_change");
  assert.equal(d.allowedNow, false);
  assert.match(d.howToEnable, /full/);
});

test("help and skill", async () => {
  assert.match(body(await call(ro.client, "xbox_help", { command: "playtest create" })).stdout, /playtest create/);
  const res = await ro.client.readResource({ uri: "xbox://skill" });
  assert.match(res.contents[0].text, /XBOX CLI/);
});

test("missing CLI gives install hint", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(here, "..", "dist", "index.js")],
    env: { ...process.env, XBOX_MCP_BIN: "/nonexistent/xbox", XBOX_MCP_AUDIT_LOG: "off" },
    stderr: "ignore",
  });
  const c = new Client({ name: "t", version: "0" });
  await c.connect(transport);
  const r = await call(c, "xbox_auth_status");
  assert.match(body(r).stderr, /winget install XBOX.cli/);
  await c.close();
});
