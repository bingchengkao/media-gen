# media-gen

One plugin, `media-gen`, for every mainstream agent: the repo root is the plugin, and the repo is its
own marketplace (`.claude-plugin/marketplace.json`, which Codex reads too). It makes images, music, speech and video through OpenRouter,
and images through Google AI Studio when the user connects it.
Why it exists and every decision behind it: the `web-animation-skills` repo, ticket 07 and
`decisions.md` 〈Q5 追問〉 under `.scratch/studio-rethink/`.

- `skills/generate/SKILL.md` — the one skill: when to ask, how to choose, what to report.
- `server/index.mjs` — MCP server, no dependencies. Reads the keys from `MEDIA_GEN_API_KEY`
  and, optionally, `MEDIA_GEN_GOOGLE_API_KEY`.
- `scripts/smoke.mjs` — checks the server without a key; spends nothing. Run it after every server change.
  Its Google checks load `scripts/fake-google.mjs`, a stand-in for Google's API.

## Rules that are the user's, not ours to soften

- The first generation in a conversation waits for the user's yes. After that, ask only at 12+ items
  in one request or an estimated US$1.5+ (raised from 8 and US$1 on 2026-10-05, so a round of
  exploring directions fits under it).
- Video: never offered unless the user brought it up; a yes before every single video.
- After every generation: which model, which provider, what it cost — and for Google, that the cost
  is worked out from its published prices, since Google reports only tokens.
- The key never reaches the model: not in a tool result, not in an error, not on disk.
- The key comes from one environment variable, `MEDIA_GEN_API_KEY`, and nowhere else (2026-10-01).
  Claude Code's plugin settings (`userConfig`, `claude plugin configure`) were tried and dropped:
  too much for the user to follow, and after `claude plugin update` the stored key reached the
  server empty. Don't bring them back, and don't add fallback variable names.
- Google AI Studio is optional and images only (2026-12-17). Its key comes from one more environment
  variable, `MEDIA_GEN_GOOGLE_API_KEY`, and nowhere else: the user chose that over a key file, which
  would have connected without a restart. Never read `GEMINI_API_KEY` or `GOOGLE_API_KEY`: they may
  belong to another project's billing.
- Without the Google key, nothing changes: same tools, same lists, no call to Google.
- With it, a Google model that AI Studio offers to the key runs there. The provider is settled
  before anything is sent; a sent request never moves to the other provider on its own.
- First real run, 2026-12-17: Nano Banana 3 on AI Studio, two 1K images, estimated US$0.04 and
  US$0.037 each. Google answers in jpeg unless asked, so with no `output_format` the out_path's
  extension picks png or jpeg; otherwise `x.png` came back as `x.jpg`.

## Every agent, not only Claude Code (2026-12-17)

The user's rule: the public repo works in the mainstream agents, not just Claude Code. One skill, one
server, and beside them one manifest per agent. On 2026-12-17 each was installed in a clean home
and registered the skill and the server, except Cursor's. Codex's plugin route then ran
list_models end to end with both keys (0.3.0, a clean CODEX_HOME; `codex exec` needs
`--dangerously-bypass-approvals-and-sandbox`, since exec mode cancels MCP calls it cannot ask about):

- `.claude-plugin/plugin.json` + `mcp.json` — Claude Code. The server is in its own file, named by
  path (`"mcpServers": "./mcp.json"`). Not inline: Antigravity's `agy plugin install` converts a
  Claude plugin and skips inline servers (it installed the skill with no tools behind it). Not
  `.mcp.json`: at the repo root, Claude Code also loads that as project config, so anyone who opens
  the repo got a second media-gen with `${CLAUDE_PLUGIN_ROOT}` unexpanded.
- `.codex-plugin/plugin.json` — Codex. It reads our marketplace.json and would take the Claude
  manifest, but leaves `${CLAUDE_PLUGIN_ROOT}` unexpanded, passes no environment to MCP servers
  unless listed in `env_vars`, and stops tools after 60 s. Its own manifest uses a relative arg with
  `cwd: "."`, lists both keys, and sets `tool_timeout_sec`. It replaces the `mcp.json` entry.
- `gemini-extension.json` — Gemini CLI. Must sit at the repo root and only reads skills from
  `<root>/skills/`: that is why the plugin moved to the root. Keys come in through `settings`
  (its servers get no `*KEY*` variables otherwise); `timeout` in ms.
- `.cursor-plugin/` — Cursor (now "Grok Build"). Written from its docs, not yet installed for real.
  It enforces skill name == folder name, so the skill stays `skills/generate`.
- Antigravity has no manifest of its own here: it converts the Claude plugin.
- opencode and anything else: by hand, in the README.

Long calls: a song or a video check can run ten minutes. Every manifest that has a timeout sets 15.

## Conventions

- SKILL.md is English. Whatever the model says to the user is in the user's language.
- Model names go stale monthly. The skill names families and says how to look models up; it never
  lists model ids.
- Installs copy into the plugin cache and `claude plugin update` compares the version string: bump
  `version` in every manifest (smoke checks they agree) after changes are reviewed, then
  `claude plugin marketplace update media-gen` and `claude plugin update media-gen@media-gen`.
  On this machine the marketplace is this folder. Right after the first install the server ran
  straight from the repo; after `claude plugin update` it ran from the cache copy. Which one a
  session uses shows in `claude mcp list`.
- `claude mcp list` also says whether the server starts (`✔ Connected`). Checked 2026-10-01: it
  starts with no key set, so the no-key steps in `NO_KEY` reach the model.
- Where the variable has to live: a Claude Code started from a terminal passes the shell's whole
  environment to the server; the desktop app does not read shell profiles (a key in `~/.zshenv`
  never reached its servers). For Claude Code, the `env` block of `~/.claude/settings.json` should
  cover both; not yet confirmed by a real run.
