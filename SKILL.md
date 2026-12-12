---
name: share-blueprint-graphs
description: Use when opening or updating a pull request that changes Blueprint assets, when a commit or ship summary covers changed Blueprints, or when the user asks to visualize a Blueprint or diff Blueprint versions; posts graph T3D to the user's blueprintUE server and links the diffs.
---

# Share Blueprint Graphs

Blueprint `.uasset` files are binary, so a PR or commit shows nothing a reviewer can read. This skill exports each changed graph as T3D through UE-MCP and posts it to a blueprintUE server (blueprintue.com or a self-hosted instance): the base state as version 1, the head as version 2, so blueprintUE's diff page shows the change.

## When

- A pull request touches `.uasset` Blueprints: put the table in the PR body.
- A commit or ship summary covers Blueprints whose graphs changed: put the table in the summary.
- The user asks to see a Blueprint's graphs, or a diff between two versions of one.

Skip it when no changed asset is a Blueprint. Data-only Blueprints (defaults, components) produce "no graph change" rows and no paste.

## Config

The user provides `.blueprintue.json` at the repository root and keeps it out of git (add `/.blueprintue.json` to `.gitignore`). The skill's `.blueprintue.example.json` shows the fields:

| Field | Meaning |
|---|---|
| `server` | Base URL, e.g. `https://blueprintue.com` or the self-hosted instance |
| `username`, `password` | The blueprintUE account. Version diffs need a signed-in owner. |
| `exposure` | `unlisted` (default; reviewers open links without an account), `private` or `public` |
| `expiration` | `never` (default), `1h`, `1d`, `1w` |
| `ueVersion` | UE version label for new pastes (default `5.8`; the server's default when it lacks it) |
| `project` | Optional, repository-relative path to the `.uproject`; default the only one at the root or one folder below |
| `ueMcpRoot` | Optional, repository-relative path to a UE-MCP checkout with `dist/` built; default `npx -y ue-mcp@^1.4.16` |

If the file is missing or incomplete, `post.py` exits 2. Stop and ask the user to create it. Never write credentials into it yourself, print them, or put them in a delegate task.

## Procedure

Preconditions: the editor is running with the UE-MCP bridge connected (`project(get_status)` reports `editorConnected: true`); every Blueprint being shared is saved, because the head side is the asset as the editor has it loaded; and for a PR, its head is checked out. `collect.mjs` starts its own UE-MCP server, version 1.4.16 or later (`export_nodes_t3d` takes `against`): the published package through npx, or the checkout `ueMcpRoot` names. It works with every UE-MCP context strategy (micro, lean or full). Run every command from inside the Unreal project's git repository. The scripts take the repository from the working directory, not from where the skill is installed. `<skill>` below stands for this skill's folder.

1. `python -I <skill>/scripts/post.py check` signs in and validates the config before any export.
2. Export:
   - PR or summary of uncommitted work: `node <skill>/scripts/collect.mjs --base <ref>`. For a PR, `<ref>` is its target branch; for uncommitted work, `HEAD`. Changes are measured from `git merge-base <ref> HEAD` to the working tree, untracked Blueprints included.
   - One Blueprint diff: `--asset /Game/Path/BP_Name --from <git rev>`.
   - One Blueprint's current graphs: `--asset /Game/Path/BP_Name`.

   It prints the manifest path, the entry count and notes. T3D files and `manifest.json` land in `<project>/Saved/BlueprintUE/<timestamp>/`. Never read the `.t3d` files into context: a large AnimGraph is about 1 MB.
3. `python -I <skill>/scripts/post.py publish <manifest>` posts each entry and prints a Markdown table (Blueprint, graph, change, link). Paste the table as is. A rerun with unchanged T3D reuses the earlier links from `Saved/BlueprintUE/posted.json` instead of posting duplicates.

## What gets compared

- Graphs are a Blueprint's top-level event, function and macro graphs (`blueprint(list_graphs)`); an AnimBlueprint's AnimGraph is a function graph. Collapsed graphs and state machines travel inside their parent graph's T3D.
- A graph counts as changed when its base and head T3D differ. An unchanged graph exports byte-identical on both sides. `blueprint(diff)` only decides which graphs were added or removed, because it ignores pin defaults and node properties.
- The base side is `export_nodes_t3d` with `against: revision:<8-char sha>`, the last commit at or before the merge base that touched the file. The Git LFS provider only resolves short ids, and only for commits in HEAD's history of the file (250 at most).
- New Blueprints and added graphs get a single version (a view link, no diff). Removed graphs, deleted Blueprints, non-Blueprint assets and failures are listed as notes. Renamed Blueprints take their base revision from the old path.
- Level script Blueprints (`.umap`) are not covered: `against` refuses them.

## Privacy

Titles are `<AssetName> - <GraphName>`, and the version reason is fixed text. Never add the project name, commit messages, user names or local paths to anything posted. The T3D itself carries the asset's package paths.

## Pitfalls

- Git Bash on Windows rewrites `/Game/...` arguments into Windows paths, and `collect.mjs` then reports the asset as unreadable. Set `MSYS_NO_PATHCONV=1` for the call, or run it from PowerShell.
- A modal editor dialog blocks every UE-MCP call. `against` runs a source control history update, and a failing git command shows "Git command failed". `collect.mjs` then exits naming the dialog, or after a 240 s call timeout. Dismiss the dialog in the editor and rerun. Never use `source_control(history)` to list revisions; use `git log`.
- blueprintue.com caps anonymous pastes at 250 KB. Signed-in pastes have no app-level cap, but a self-hosted server's PHP `post_max_size` can still refuse a large AnimGraph; `post.py` then reports the server's message.
- blueprintUE allows 3 sign-ins per IP per minute (self-hosted default; blueprintue.com behaves the same). `check` and `publish` each sign in once, and `publish` skips sign-in when every entry is already in the ledger. On "rate limit specific to your IP address", wait a minute.
- blueprintUE checks `ueVersion` against its own list. `post.py` falls back to the server's default and warns.
