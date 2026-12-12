# share-blueprint-graphs

An agent skill that posts Unreal Engine Blueprint graph changes to [blueprintUE](https://blueprintue.com), the hosted site or a [self-hosted instance](https://github.com/blueprintue/blueprintue-self-hosted-edition), so reviewers can read them.

Blueprint `.uasset` files are binary, so a pull request shows nothing a reviewer can read. This skill exports each changed graph as T3D through [UE-MCP](https://github.com/db-lyon/ue-mcp). It posts the base state as version 1 and the head as version 2, then prints a Markdown table linking blueprintUE's diff pages.

The skill follows the `SKILL.md` format that Claude Code, Codex and other agent harnesses load. [SKILL.md](SKILL.md) holds the full procedure.

## Requirements

- An Unreal project in a git repository. The editor's source control provider must be Git (the Git LFS 2 plugin), because the base side resolves git revisions.
- [UE-MCP](https://github.com/db-lyon/ue-mcp) 1.4.16 or later, with its bridge plugin in the running editor. The skill starts its own UE-MCP server with `npx -y ue-mcp@^1.4.16`, as `npx ue-mcp init` sets up MCP clients to, or from a local checkout that `ueMcpRoot` names.
- Node.js 20 or later with npx, and Python 3.10 or later (standard library only).
- A blueprintUE account. Only a signed-in owner can add versions, and diffs need two versions.

## Install

Ask your agent to install the skill from `https://github.com/AnimaSA/share-blueprint-graphs`, or clone it into a folder your harness loads skills from, such as `~/.claude/skills/` or a project's `.claude/skills/`. The skill can live anywhere: the scripts work on the git repository that holds the working directory.

Copy `.blueprintue.example.json` to `.blueprintue.json` at the repository root and fill it in. Then add `/.blueprintue.json` to `.gitignore`: the file holds your password.

| Field | Meaning |
|---|---|
| `server` | `https://blueprintue.com` or your instance's URL |
| `username`, `password` | Your blueprintUE account |
| `exposure` | `unlisted` (default), `private` or `public` |
| `expiration` | `never` (default), `1h`, `1d` or `1w` |
| `ueVersion` | UE version label for new pastes (default `5.8`) |
| `project` | Optional path to the `.uproject`, relative to the repository root. By default the scripts use the only `.uproject` at the root or one folder below. |
| `ueMcpRoot` | Optional path to a UE-MCP checkout with `dist/` built, relative to the repository root. Without it, the skill runs the published package through npx. |

## Use

From inside the project's repository, with the editor running and the Blueprints saved, where `<skill>` is the skill's folder:

```sh
python -I <skill>/scripts/post.py check
node <skill>/scripts/collect.mjs --base origin/main
python -I <skill>/scripts/post.py publish <manifest printed by collect>
```

`collect.mjs` takes one of these:

- `--base <ref>`: every Blueprint changed from `git merge-base <ref> HEAD` to the working tree, untracked ones included.
- `--asset /Game/Path/BP_Name --from <rev>`: one Blueprint, diffed from that revision.
- `--asset /Game/Path/BP_Name`: one Blueprint's current graphs.

The head side is the asset as the editor has it loaded, so check out the pull request's head first. T3D files go to `<project>/Saved/BlueprintUE/`. A rerun with unchanged T3D reuses the earlier links instead of posting again.

## Limits

- Only top-level event, function and macro graphs are posted. Collapsed graphs and state machines travel inside their parent graph.
- Level Blueprints (`.umap`) are not covered: UE-MCP cannot load an earlier map revision for them.
- blueprintUE allows 3 sign-ins per IP address per minute.
- Titles are `<AssetName> - <GraphName>`. The T3D carries the asset's package paths, so pick `exposure` with that in mind.

## License

[MIT](LICENSE)
