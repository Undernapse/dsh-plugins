# dsh-forgejo-preset

An agent preset that carries the Forgejo MCP server, so only the sessions that
select it pay for its tool definitions.

## Why

`@deepseek-ai/dsh-mcp-client` registers every tool its server lists, and a
Harness-level row is mounted once for the whole Host, so it is shared by every
session of every profile. The [Forgejo MCP
server](https://www.npmjs.com/package/@ric_/forgejo-mcp) exposes 457 tools,
measured at 226 KB of schemas, about 45K tokens when all of them are listed.
Lazy loading (`FORGEJO_LAZY_TOOLS=true`) starts that server with a single tool,
about 0.6K tokens, and a session loads only the areas its task needs.

Lazy loading does not help across sessions, because loaded areas are sticky
**per server process** and one process serves the whole Host:

| state | tools | ≈ tokens |
| --- | --- | --- |
| lazy baseline | 1 | 0.6K |
| `repository` + `issues` + `pull-requests` + `organizations` + `users` + `actions` loaded once, by any session | 341 | 33K |
| all 9 areas | 457 | 45K |

One `load_tool_area` call in one session therefore puts tens of thousands of
tokens into every other session's requests, for the rest of the Host's life, and
each change replaces the tool-definition prefix those requests start with, so a
session that never touched Forgejo loses its cached prefix too. A session
measured with six loaded areas reported 42,407 tokens of tool definitions
against 1,855 tokens of system prompt. Per area: `repository` ≈ 8.0K,
`issues` ≈ 7.5K, `repo-settings` ≈ 6.3K, `admin` ≈ 5.6K, `users` ≈ 5.5K,
`actions` ≈ 5.5K, `organizations` ≈ 4.6K, `pull-requests` ≈ 3.9K, `packages`
≈ 1.1K.

DeepSeek Harness has no per-server tool allow-list — the `dsh-mcp-manager`
maintainer note lists one as future work — so the available lever is **where the
row is mounted**. Registrations are scoped: a tool registered in a child scope is
invisible to its ancestors. Mounting the MCP row inside an agent preset therefore
costs nothing in a session that selected a different preset, and its tool list
can never change another session's prefix.

## What it installs

One row, `preset-forgejo`, declaring the `forgejo` agent preset: the plugin list
of the shipped `standard` preset plus an `mcp-forgejo` row. Nothing else changes,
so `standard` stays the default and the bundle is removable.

The MCP row starts the server lazily and switches areas off so a session cannot
grow a request past its working set:

```yaml
env:
  FORGEJO_LAZY_TOOLS: 'true'
  FORGEJO_DISABLED_AREAS: 'admin,repo-settings,packages'
```

## Install

Point a profile at the package directory:

```sh
dsh plugin --profile <profile> add file:"$PWD/dsh-forgejo-preset"
```

Or install it as a bundle through the plugin manager, with the absolute package
directory. Installation executes plugin code in the Host process, so it needs
full access or approval.

The row starts `forgejo-mcp` through `$FORGEJO_MCP_LAUNCH`, or a
`forgejo-mcp-launch` found on `PATH`. That launcher is yours and must export the
server's own variables; keep the token out of every harness config:

```sh
#!/bin/sh
export FORGEJO_URL=https://forgejo.example.com
export FORGEJO_TOKEN="$(your-password-manager print forgejo-token)"
exec forgejo-mcp "$@"
```

## Use

Pick **Forgejo** in the session's preset picker before work that touches the git
server, and switch back afterwards. In a Forgejo session the server registers one
tool, `load_tool_area`; call it with the areas a task needs, for example
`{"areas": ["issues", "pull-requests"]}`.

The areas a session loads stay loaded for the life of the preset's server process,
which every Forgejo session shares, so load the smallest set that finishes the
job. Sessions on another preset never see any of it.

To let an area through, edit the row's `FORGEJO_DISABLED_AREAS`: an area name
that does not exist stops the server at startup, so a typo cannot silently
re-enable the instance-admin API. To point the preset at another server, change
`serverName`, `command`, or `env` on the same row.

## Limitations

- The plugin list is a copy, not an inheritance. The Loader replaces `config`
  wholesale and cannot insert into a preset's plugin list, so after a Harness
  upgrade that changes the `standard` preset, re-copy
  `presets/standard.patch.yml` of `@deepseek-ai/dsh-web-app` into
  [cordis.patch.yml](cordis.patch.yml). `npm test` compares the two whenever a
  Harness installation is readable through `DSH_INSTALL_DIR` and reports which
  rows drifted.
- The preset declaration is registered at Host startup, but its plugin list is
  mounted into the preset's own scope only when an agent selects it, so the
  server process starts with the first Forgejo session, not with the Host.
  Revising the preset remounts it once for every agent that selected it.
- `disabled` on a row is a Host-level decision, so this package cannot turn the
  server off for the whole Host from inside the preset; remove the bundle
  instead.
- The bundle declares no credentials and no machine-specific paths. It fails its
  own test if one is added.

## Test

```sh
cd dsh-forgejo-preset && node --test test/
```

## License

MIT — see [LICENSE](../LICENSE).
