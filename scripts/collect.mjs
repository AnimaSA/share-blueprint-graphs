#!/usr/bin/env node
// Exports Blueprint graphs as T3D through UE-MCP for posting to blueprintUE.
// Read-only: every UE-MCP call here is blueprint(list_graphs), blueprint(diff)
// or blueprint(export_nodes_t3d). The T3D goes to files, never to stdout.
//
//   node collect.mjs --base <git ref>              changed Blueprints since <ref> (PR / uncommitted work)
//   node collect.mjs --asset /Game/X/BP_Y [--from <git rev>]
//                                                  one Blueprint: diff from <rev>, or all graphs (visualize)
//   [--out <dir>]                                  default <project>/Saved/BlueprintUE/<timestamp>
//
// Run it from inside the Unreal project's git repository: the repository is the
// working directory's git top level, wherever the skill itself is installed.
//
// The head side is always the asset as the running editor has it loaded, so the
// PR head must be checked out and every shared Blueprint saved. The base side is
// loaded with `against: revision:<sha>` from the provider's history.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CALL_TIMEOUT_MS = 240_000;
// export_nodes_t3d takes `against` from 1.4.16.
const UE_MCP_PACKAGE = "ue-mcp@^1.4.16";

function fail(message) {
  console.error(`collect: ${message}`);
  process.exit(1);
}

// The repository is the working directory's, not the skill's: the skill may be a
// submodule, a user-level install or a plain copy, at any depth.
function findRepoRoot() {
  let top;
  try {
    top = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    fail(`${process.cwd()} is not inside a git repository. Run from the Unreal project's repository.`);
  }
  if (resolve(top) === resolve(dirname(fileURLToPath(import.meta.url)), "..")) {
    fail("the working directory is the skill's own repository. Run from the Unreal project's repository.");
  }
  return resolve(top);
}

const repoRoot = findRepoRoot();

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith("--")) fail(`unexpected argument ${key}`);
    args[key.slice(2)] = argv[++i];
  }
  if (!args.base === !args.asset) fail("pass exactly one of --base <git ref> or --asset <path>");
  if (args.from && !args.asset) fail("--from goes with --asset");
  return args;
}

function git(...gitArgs) {
  return execFileSync("git", gitArgs, { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 << 20 }).trim();
}

function loadConfig() {
  const path = join(repoRoot, ".blueprintue.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

// config.project names the .uproject; otherwise the one .uproject at the
// repository root, or else the one in a folder directly below it.
function findProject(config) {
  if (config.project) {
    const path = resolve(repoRoot, config.project);
    if (!path.endsWith(".uproject") || !existsSync(path)) fail(`project ${config.project} in .blueprintue.json is not a .uproject file`);
    return path;
  }
  const uprojects = (dir) => readdirSync(dir).filter((f) => f.endsWith(".uproject")).map((f) => join(dir, f));
  const subdirs = readdirSync(repoRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => join(repoRoot, d.name));
  for (const found of [uprojects(repoRoot), subdirs.flatMap(uprojects)]) {
    if (found.length === 1) return found[0];
    if (found.length > 1) fail(`several .uproject files (${found.map((f) => f.slice(repoRoot.length + 1)).join(", ")}); set "project" in .blueprintue.json`);
  }
  fail(`no .uproject at the repository root or one folder below; set "project" in .blueprintue.json`);
}

// The UE-MCP server to launch: a local checkout when ueMcpRoot names one,
// otherwise the published package through npx, as MCP clients launch it.
function ueMcpLaunch(uproject, config) {
  if (config.ueMcpRoot) {
    const root = resolve(repoRoot, config.ueMcpRoot);
    const entry = join(root, "dist", "index.js");
    if (!existsSync(entry)) fail(`ueMcpRoot ${config.ueMcpRoot} has no dist/index.js; build it there with npm ci && npm run prepublishOnly`);
    return { command: process.execPath, args: [entry, uproject], cwd: root, shell: false };
  }
  // npx is a .cmd on Windows, which only a shell can run, so it gets one
  // quoted command line there.
  if (process.platform === "win32") return { command: `npx -y ${UE_MCP_PACKAGE} "${uproject}"`, args: [], cwd: dirname(uproject), shell: true };
  return { command: "npx", args: ["-y", UE_MCP_PACKAGE, uproject], cwd: dirname(uproject), shell: false };
}

// A minimal MCP client over stdio: newline-delimited JSON-RPC, enough for
// initialize, tools/list and tools/call. No dependencies, so the skill runs
// wherever Node does.
class McpClient {
  constructor({ command, args, cwd, shell }) {
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = "";
    this.stderr = "";
    this.child = spawn(command, args, { cwd, shell, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.receive(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => { this.stderr = (this.stderr + chunk).slice(-2000); });
    this.child.on("error", (error) => this.abort(error));
    this.child.on("exit", (code) => { this.exited = true; this.abort(new Error(`UE-MCP exited (code ${code}). ${this.stderr.trim()}`)); });
  }

  receive(chunk) {
    this.buffer += chunk;
    for (let nl = this.buffer.indexOf("\n"); nl >= 0; nl = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.method && message.id !== undefined) {
        // A request from the server: answer ping, refuse anything else.
        this.write(message.method === "ping" ? { id: message.id, result: {} } : { id: message.id, error: { code: -32601, message: "not supported" } });
      } else if (this.pending.has(message.id)) {
        const { resolve, reject, timer } = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(timer);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      }
    }
  }

  write(message) {
    if (!this.exited) this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  request(method, params, timeoutMs = CALL_TIMEOUT_MS) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`no answer to ${method} in ${timeoutMs / 1000} s`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  abort(error) {
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(error); }
    this.pending.clear();
  }

  async connect() {
    await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "share-blueprint-graphs", version: "1" } });
    this.write({ method: "notifications/initialized" });
    const names = new Set();
    let cursor;
    do {
      const page = await this.request("tools/list", cursor ? { cursor } : {});
      for (const tool of page.tools ?? []) names.add(tool.name);
      cursor = page.nextCursor;
    } while (cursor);
    return names;
  }

  // The server exits when its stdin closes; a shell-launched npx is killed as a tree.
  async close() {
    this.child.stdin.end();
    await new Promise((done) => { if (this.exited) done(); else { this.child.once("exit", done); setTimeout(done, 3000); } });
    if (this.exited) return;
    if (process.platform === "win32") {
      try { execFileSync("taskkill", ["/pid", String(this.child.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* already gone */ }
    } else this.child.kill();
  }
}

// Content-relative git path -> /Game or /<Plugin> package path.
function packagePath(projectDir, gitPath) {
  const projectRel = resolve(repoRoot, gitPath).slice(projectDir.length + 1).replace(/\\/g, "/");
  const noExt = projectRel.replace(/\.uasset$/i, "");
  if (noExt.startsWith("Content/")) return "/Game/" + noExt.slice("Content/".length);
  const plugin = noExt.match(/^Plugins\/(?:.*\/)?([^/]+)\/Content\/(.+)$/);
  return plugin ? `/${plugin[1]}/${plugin[2]}` : null;
}

// Changed .uasset files between merge-base(<base>, HEAD) and the working tree,
// untracked ones included. Renames keep their old path for the base side.
function changedAssets(projectDir, base) {
  const mergeBase = git("merge-base", base, "HEAD");
  const rows = [];
  const tracked = git("diff", "-M", "--name-status", mergeBase, "--", "*.uasset");
  for (const line of tracked.split("\n").filter(Boolean)) {
    const [status, a, b] = line.split("\t");
    const s = status[0];
    if (s === "R") rows.push({ status: "M", basePath: a, headPath: b });
    else if (s === "A") rows.push({ status: "A", basePath: null, headPath: a });
    else if (s === "D") rows.push({ status: "D", basePath: a, headPath: null });
    else rows.push({ status: "M", basePath: a, headPath: a });
  }
  for (const path of git("ls-files", "--others", "--exclude-standard", "--", "*.uasset").split("\n").filter(Boolean)) {
    rows.push({ status: "A", basePath: null, headPath: path });
  }
  return { mergeBase, rows: rows.map((r) => ({ ...r, asset: packagePath(projectDir, r.headPath ?? r.basePath) })).filter((r) => r.asset) };
}

// The provider (Git LFS 2) names revisions by their 8-character short id and
// only knows commits in HEAD's history of the file.
function baseRevision(mergeBase, path) {
  const sha = git("log", "-1", "--format=%H", mergeBase, "--", path);
  return sha ? sha.slice(0, 8) : null;
}

// A new Blueprint carries editor defaults: disabled "ghost" event nodes in its
// event graph and an entry node (plus a parent call when the parent class has
// one) in its construction script. Such a graph
// shows nothing a reviewer needs, so posts skip it.
function hasAuthoredNodes(t3d) {
  const nodes = t3d.split(/^End Object\s*$/m).filter((block) => /^Begin Object/m.test(block));
  return nodes.some((block) => !/^\s*EnabledState=Disabled\s*$/m.test(block) && !/^Begin Object Class=\/Script\/BlueprintGraph\.K2Node_(FunctionEntry|CallParentFunction)\b/m.test(block));
}

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const safeName = (s) => s.replace(/[^A-Za-z0-9_.-]+/g, "_");

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const uproject = findProject(config);
  const projectDir = dirname(uproject);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = resolve(args.out ?? join(projectDir, "Saved", "BlueprintUE", stamp));
  mkdirSync(outDir, { recursive: true });

  const client = new McpClient(ueMcpLaunch(uproject, config));
  let tools;
  try {
    tools = await client.connect();
  } catch (error) {
    await client.close();
    fail(`could not start UE-MCP: ${error.message}`);
  }
  // The lean and full context strategies advertise the blueprint category as a
  // tool; micro, UE-MCP's default, puts every category behind the tools gateway.
  const toolCall = tools.has("blueprint")
    ? (action, callArgs) => ({ name: "blueprint", arguments: { action, args: callArgs } })
    : tools.has("tools")
      ? (action, callArgs) => ({ name: "tools", arguments: { action: "call", category: "blueprint", method: action, args: callArgs } })
      : null;
  if (!toolCall) {
    await client.close();
    fail("UE-MCP offers neither a blueprint tool nor the tools gateway. Check that ue-mcp.yml does not disable the blueprint category.");
  }

  async function call(action, callArgs) {
    let result;
    try {
      result = await client.request("tools/call", toolCall(action, callArgs));
    } catch (error) {
      fail(`blueprint(${action}) on ${callArgs.assetPath} did not answer (${error.message}). A modal dialog in the editor (often "Git command failed") blocks every call: check the editor window, dismiss it, and rerun.`);
    }
    const text = (result.content ?? []).map((c) => c.text ?? "").join("\n");
    let json;
    try { json = JSON.parse(text); } catch { json = { success: false, error: text.split("\n")[0] }; }
    if (json.dialogBlocking) fail(`a modal editor dialog blocks UE-MCP: "${json.dialogTitle}: ${(json.dialogMessage ?? "").split("\n")[0]}". Dismiss it in the editor and rerun.`);
    return json;
  }

  async function exportGraph(asset, graph, against) {
    const r = await call("export_nodes_t3d", against ? { assetPath: asset, graphName: graph, against: `revision:${against}` } : { assetPath: asset, graphName: graph });
    if (!r.success) return { error: r.error ?? "export failed" };
    const t3d = (r.t3d ?? r.text ?? "").replace(/^﻿/, "").trim();
    if (t3d.includes("/Temp/")) return { error: "T3D still references a /Temp/ package" };
    return { t3d };
  }

  function writeT3d(asset, graph, side, t3d) {
    const file = join(outDir, `${safeName(basename(asset))}.${safeName(graph)}.${side}.t3d`);
    writeFileSync(file, t3d, "utf8");
    return file;
  }

  const entries = [];
  const notes = [];
  const note = (asset, status) => notes.push({ asset, status });

  // Top-level graphs only: their objectPath has no subobject path after the
  // Blueprint's own ':'. Nested graphs (state machines, states, transitions,
  // collapsed graphs) travel inside their parent's T3D, and exporting a state
  // machine on its own renames its transition graphs in the loaded asset, which
  // changes the parent's T3D on the next export.
  const topLevel = (g) => !g.objectPath || !g.objectPath.slice(g.objectPath.lastIndexOf(":") + 1).includes(".");

  async function headGraphs(asset) {
    const r = await call("list_graphs", { assetPath: asset });
    if (!r.success) return null;
    return (r.graphs ?? []).filter((g) => g.nodeCount > 0 && topLevel(g)).map((g) => g.name);
  }

  async function postHeadOnly(asset, graphs, kind) {
    const before = entries.length;
    for (const graph of graphs) {
      const head = await exportGraph(asset, graph);
      if (head.error) { note(asset, `${graph}: ${head.error}`); continue; }
      if (!hasAuthoredNodes(head.t3d)) continue;
      entries.push({ asset, graph, kind, baseRev: null, headFile: writeT3d(asset, graph, "head", head.t3d), headSha256: sha256(head.t3d) });
    }
    return entries.length - before;
  }

  async function diffAsset(asset, rev) {
    const graphs = await headGraphs(asset);
    if (!graphs) { note(asset, "not a Blueprint, skipped"); return; }
    const diff = await call("diff", { assetPath: asset, against: `revision:${rev}` });
    if (!diff.success) { note(asset, `diff against ${rev} failed: ${diff.error}`); return; }
    const added = new Set(diff.graphsAddedRemoved?.added ?? []);
    for (const removed of diff.graphsAddedRemoved?.removed ?? []) note(asset, `graph ${removed} removed`);
    let changed = 0;
    for (const graph of graphs) {
      if (added.has(graph)) { changed += await postHeadOnly(asset, [graph], "graph-added"); continue; }
      const base = await exportGraph(asset, graph, rev);
      if (base.error) {
        if (/did not (exist|have)|No nodes to export/i.test(base.error)) changed += await postHeadOnly(asset, [graph], "graph-added");
        else note(asset, `${graph} at ${rev}: ${base.error}`);
        continue;
      }
      const head = await exportGraph(asset, graph);
      if (head.error) { note(asset, `${graph}: ${head.error}`); continue; }
      if (base.t3d === head.t3d) continue;
      changed++;
      entries.push({
        asset, graph, kind: "diff", baseRev: rev,
        baseFile: writeT3d(asset, graph, "base", base.t3d), baseSha256: sha256(base.t3d),
        headFile: writeT3d(asset, graph, "head", head.t3d), headSha256: sha256(head.t3d),
      });
    }
    if (!changed) note(asset, "no graph change");
  }

  let mode;
  if (args.base) {
    mode = { base: args.base };
    const { mergeBase, rows } = changedAssets(projectDir, args.base);
    mode.mergeBase = mergeBase.slice(0, 8);
    for (const row of rows) {
      if (row.status === "D") { note(row.asset, "deleted"); continue; }
      const rev = row.status === "A" ? null : baseRevision(mergeBase, row.basePath);
      if (!rev) {
        const graphs = await headGraphs(row.asset);
        if (!graphs) note(row.asset, "not a Blueprint, skipped");
        else if (!graphs.length) note(row.asset, "new Blueprint, no graph logic");
        else if (!(await postHeadOnly(row.asset, graphs, "new"))) note(row.asset, "new Blueprint, no graph logic");
        continue;
      }
      await diffAsset(row.asset, rev);
    }
  } else if (args.from) {
    mode = { asset: args.asset, from: args.from };
    const gitPath = git("ls-files", "--full-name", "--", resolve(projectDir, args.asset.replace(/^\/Game\//, "Content/") + ".uasset"));
    const rev = gitPath && git("log", "-1", "--format=%H", args.from, "--", gitPath).slice(0, 8);
    if (!rev) fail(`no commit at or before ${args.from} touches ${args.asset}`);
    await diffAsset(args.asset, rev);
  } else {
    mode = { asset: args.asset };
    const graphs = await headGraphs(args.asset);
    if (!graphs) fail(`${args.asset} is not a Blueprint UE-MCP can read`);
    if (!(await postHeadOnly(args.asset, graphs, "visualize"))) note(args.asset, "no graph logic");
  }

  await client.close();
  const manifest = { createdAt: new Date().toISOString(), mode, entries, notes };
  const manifestPath = join(outDir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  console.log(JSON.stringify({ manifest: manifestPath, entries: entries.length, notes }, null, 2));
}

main().catch((error) => fail(error.stack ?? String(error)));
