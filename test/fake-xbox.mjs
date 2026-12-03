#!/usr/bin/env node
// A stand-in for the real `xbox` CLI, so the server can be tested without a Partner Center account.
// It answers a few commands with canned JSON and echoes everything else.
const argv = process.argv.slice(2);
const joined = argv.filter((a) => !a.startsWith("-")).slice(0, 3).join(" ");
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

if (argv[0] === "--skill") {
  process.stdout.write("---\nname: xbox-cli\n---\n# XBOX CLI (fake)\n");
  process.exit(0);
}
if (argv[0] === "help") {
  process.stdout.write(`Help for: ${argv.slice(1).join(" ") || "xbox"}\nSAFETY  Read-only.\n`);
  process.exit(0);
}
if (argv.includes("--simulate-unknown")) {
  process.stderr.write(JSON.stringify({ error: "timeout", outcomeUnknown: true }) + "\n");
  process.exit(3);
}
if (argv.includes("--simulate-fail")) {
  process.stderr.write(JSON.stringify({ code: 400, error: "InvalidParameter", errorMessage: "bad" }) + "\n");
  process.exit(1);
}
if (joined.startsWith("auth status")) {
  out({ signedIn: true, username: "dev@example.com" });
  process.exit(0);
}
if (joined.startsWith("game list")) {
  out([{ name: "Example Game", storeId: "9N0000000000", titleId: "1234ABCD" }]);
  process.exit(0);
}
if (joined.startsWith("playtest publish") && !argv.includes("--confirm")) {
  process.stderr.write("✗ Error  Needs confirmation. Pass --confirm.\n");
  process.exit(1);
}
out({ argv, output: process.env.XBOX_OUTPUT ?? null });
