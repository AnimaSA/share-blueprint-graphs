# share-blueprint-graphs

An agent skill that posts Unreal Engine Blueprint graph changes to [blueprintUE](https://blueprintue.com), the hosted site or a [self-hosted instance](https://github.com/blueprintue/blueprintue-self-hosted-edition), so reviewers can read them.

Blueprint `.uasset` files are binary, so a pull request shows nothing a reviewer can read. This skill exports each changed graph as T3D through [UE-MCP](https://github.com/db-lyon/ue-mcp). It posts the base state as version 1 and the head as version 2, then prints a Markdown table linking blueprintUE's diff pages.

The skill follows the `SKILL.md` format that Claude Code, Codex and other agent harnesses load. [SKILL.md](SKILL.md) holds the full procedure.

## Requirements

- An Unreal project in a git repository. The editor's source control provider must be Git (the Git LFS 2 plugin), because the base side resolves git revisions.
- [UE-MCP](https://github.com/db-lyon/ue-mcp) 1.4.16 or later, with its bridge in the running editor and its server `dist/` built. The skill finds it at `<project>/ThirdParty/ue-mcp` unless `ueMcpRoot` says otherwise.
- Node.js 20 or later, and Python 3.10 or later (standard library only).
- A blueprintUE account. Only a signed-in owner can add versions, and diffs need two versions.

## Install

Add it as a submodule where your harness loads skills from, for example:

```sh
git submodule add https://github.com/AnimaSA/share-blueprint-graphs.git skills/share-blueprint-graphs
```

`.claude/skills/share-blueprint-graphs` also works. The scripts take the repository root to be three levels above `scripts/`, so keep the skill two folders deep.

Copy `.blueprintue.example.json` to `.blueprintue.json` at the repository root and fill it in. Then add `/.blueprintue.json` to `.gitignore`: the file holds your password.

| Field | Meaning |
|---|---|
| `server` | `https://blueprintue.com` or your instance's URL |
| `username`, `password` | Your blueprintUE account |
| `exposure` | `unlisted` (default), `private` or `public` |
| `expiration` | `never` (default), `1h`, `1d` or `1w` |
| `ueVersion` | UE version label for new pastes (default `5.8`) |
| `ueMcpRoot` | Optional path to UE-MCP, relative to the repository root |

## Use

From the repository root, with the editor running and the Blueprints saved:

```sh
python -I skills/share-blueprint-graphs/scripts/post.py check
node skills/share-blueprint-graphs/scripts/collect.mjs --base origin/main
python -I skills/share-blueprint-graphs/scripts/post.py publish <manifest printed by collect>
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
