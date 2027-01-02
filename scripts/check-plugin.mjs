import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { copySkills, pack } from "./pack-plugin.mjs";

const temp = mkdtempSync(join(tmpdir(), "plugin check-"));
const dir = realpathSync(await pack(temp));
const read = file => readFileSync(join(dir, file), "utf8");
const json = file => JSON.parse(read(file));
const { name, version } = json("plugin.json");
const { command, args } = json("mcp.json").mcpServers[name];
const entry = args[0].replace("${PLUGIN_ROOT}/", "");
const skillNames = readdirSync(join(dir, "skills")).sort();
const hash = createHash("sha256");
for (const file of readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(item => item.isFile()).map(item => join(item.parentPath, item.name)).sort()) {
  hash.update(file.slice(dir.length)).update("\0").update(readFileSync(file));
}
const receipt = { name, version, sha256: hash.digest("hex"), node: process.version, passed: [] };
let stage;
function check(label) {
  stage = label;
}
function passed() {
  receipt.passed.push(stage);
}

const fixture = join(temp, "offline.mjs");
const env = { HOME: temp, USERPROFILE: temp, PATH: process.env.PATH };
writeFileSync(fixture, "globalThis.fetch = () => { throw new Error('Unexpected network request'); };");
env.AMAZON_SITES_JSON = JSON.stringify({ demo: { marketplace: "amazon.com", partnerTag: "demo-20" } });
env.AMAZON_STATE_DB_PATH = join(temp, "local.sqlite");
function cli(...argv) {
  return spawnSync(process.execPath, ["--import", fixture, join(dir, "dist/cli.js"), ...argv],
    { env, cwd: temp, timeout: 8000, encoding: "utf8" });
}

async function verify() {
  check("exclude local notes and reject linked skill files");
  const source = realpathSync(mkdtempSync(join(temp, "source-")));
  const linked = join(temp, "linked");
  const output = join(temp, "copy");
  const folder = join("skills", skillNames[0]);
  const extra = join(folder, "references/local-note.md");
  copySkills(dir, source);
  mkdirSync(join(source, folder, "references"), { recursive: true });
  writeFileSync(join(source, extra), "local fixture");
  copySkills(source, output);
  assert.equal(existsSync(join(output, extra)), false);
  if (process.platform !== "win32") {
    mkdirSync(join(linked, folder), { recursive: true });
    symlinkSync(join(source, extra), join(linked, folder, "SKILL.md"));
    assert.throws(() => copySkills(realpathSync(linked), output), /Linked plugin source/);
  }
  passed();

  check("portable manifest and client adapters");
  assert.equal(command, "node");
  assert.equal(json("package.json").version, version);
  assert.ok(existsSync(join(dir, "assets/icon.png")));
  assert.equal(json(".claude-plugin/plugin.json").icon, "assets/icon.png");
  assert.equal(json(".antigravity-plugin/plugin.json").logo, "assets/icon.png");
  assert.ok(Array.isArray(json(".claude-plugin/plugin.json").network?.hosts));
  for (const file of [".codex-plugin/plugin.json", ".claude-plugin/plugin.json",
    ".antigravity-plugin/plugin.json", "gemini-extension.json"]) {
    assert.equal(json(file).name, name);
    assert.equal(json(file).version, version);
  }
  assert.deepEqual(json(".codex-plugin/plugin.json").interface, json("plugin.json").extensions["com.openai"].interface);
  assert.equal(json(".codex-plugin/plugin.json").mcpServers, "./mcp.json");
  const agy = Object.keys(json("mcp_config.json").mcpServers)[0];
  for (const [file, key, variable] of [[".mcp.json", name, "CLAUDE_PLUGIN_ROOT"],
    ["mcp_config.json", agy, "PLUGIN_ROOT"], ["gemini-extension.json", name, "extensionPath"]]) {
    assert.deepEqual(json(file).mcpServers[key], { command, args: ["${" + variable + "}/" + entry] });
  }
  assert.deepEqual(json("opencode.json").mcp.servers[name].command, [command, "./" + entry]);
  function config(format) {
    const result = spawnSync(process.execPath, [join(dir, "client-config.mjs"), format],
      { cwd: temp, env, timeout: 8000, encoding: "utf8" });
    assert.equal(result.status, 0);
    return JSON.parse(result.stdout);
  }
  const absolute = { command: process.execPath, args: [join(dir, entry)] };
  assert.deepEqual(config("stdio").mcpServers[name], absolute);
  assert.deepEqual(config("vscode").servers[name], { type: "stdio", ...absolute });
  assert.deepEqual(config("opencode").mcp.servers[name].command, [process.execPath, join(dir, entry)]);
  assert.deepEqual(skillNames, ["amazon-asin-audit", "amazon-catalog"]);
  for (const skill of skillNames) {
    const text = read("skills/" + skill + "/SKILL.md");
    assert.ok(text.startsWith("---\nname: " + skill + "\ndescription: Use when "));
    for (const [, path] of text.matchAll(/\]\((references\/[^)]+)\)/g)) assert.ok(read("skills/" + skill + "/" + path));
  }
  passed();

  check("CLI offline workflow");
  assert.equal(cli("--help").status, 0);
  const result = cli("sites", "--json");
  assert.equal(result.status, 0);
  const expected = { alias: "demo", marketplace: "www.amazon.com", partnerTag: "demo-20", region: "NA" };
  assert.deepEqual(JSON.parse(result.stdout).sites, [expected]);
  passed();
  check("invalid CLI input");
  assert.equal(cli("cache:purge", "--site", "demo", "--json").status, 1);
  passed();

  check("stdio discovery and default permissions");
  const child = spawn(process.execPath, ["--import", fixture, join(dir, entry)],
    { env, cwd: temp, stdio: ["pipe", "pipe", "inherit"], timeout: 10000 });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const message = JSON.parse((await lines.next()).value);
    assert.equal(message.id, id);
    assert.equal(message.error, undefined);
    return message.result;
  }
  try {
    const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {},
      clientInfo: { name: "offline-check", version: "1" } });
    assert.equal(init.serverInfo.version, version);
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const { tools } = await rpc("tools/list", {});
    assert.equal(tools.length, 7);
    assert.equal(tools.filter(t => t.annotations?.readOnlyHint === true).length, 7);
    for (const tool of tools) assert.ok(("mcp_" + name + "_" + agy + "_" + tool.name).length <= 64, tool.name);
    receipt.tools = tools.map(t => t.name).sort();
    for (const skill of skillNames) {
      for (const [, tool] of read("skills/" + skill + "/SKILL.md").matchAll(/`(amazon_[a-z_]+)`/g)) {
        assert.ok(receipt.tools.includes(tool), "Unknown tool " + tool);
      }
    }
    passed();
    check("MCP fixture");
    const response = await rpc("tools/call", { name: "amazon_list_sites", arguments: {} });
    assert.ok(!response.isError);
    assert.deepEqual(JSON.parse(response.content[0].text).sites, [expected]);
    passed();
  } finally {
    child.stdin.end();
    child.kill();
  }
}

try {
  await verify();
} catch (error) {
  receipt.failure = { stage, code: error.code || error.name };
  process.exitCode = 1;
  console.error(error);
} finally {
  const path = join(temp, "receipt.json");
  writeFileSync(path, JSON.stringify(receipt, null, 2) + "\n");
  console.log(JSON.stringify({ ...receipt, path }));
}
