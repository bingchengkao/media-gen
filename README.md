# media-gen

A skill plus a small MCP server that make images, music, speech and video through
[OpenRouter](https://openrouter.ai), on your own key — and images through Google AI Studio too, if
you connect it. It installs into Claude Code, Codex, Gemini CLI and Antigravity as a
plugin or extension, and into any other MCP agent by hand.

- **It asks before it starts spending.** The first generation in each conversation waits for your
  yes. After that it only asks when one request makes 12 or more items or looks like US$1.5 or
  more. Video asks every single time, and the agent won't suggest video unless you bring it up.
- **It checks its own work.** The agent looks at every image against what you asked and redoes the
  ones that miss, up to two retries, before showing you anything. Music and speech it can't hear,
  so it checks their length and any lyrics that came back, and says so.
- **It explores with more than one model.** When you want a few directions to choose between,
  the agent tries the same brief on up to three models: each draws in its own way — light, texture,
  finish — which rewording alone moves only a little. Each file is named after its model.
- **It tells you what each generation cost**, which model made it and on which provider, counting
  every retry.
- **It picks the model.** OpenRouter adds new models every month, so the agent checks what is there
  today, prefers the Nano Banana, GPT Image and FLUX families for images, and reads the chosen
  model's guide before prompting it.
- **One place for each key**: the environment variable `MEDIA_GEN_API_KEY` (and, optional,
  `MEDIA_GEN_GOOGLE_API_KEY`). Each only ever goes to its own provider; the tools never show it back.

## Install

Needs Node 18 or newer on your `PATH`. Every route installs the same two parts: the skill
(`skills/generate/SKILL.md`, a standard Agent Skills file) and the MCP server (`server/index.mjs`,
no dependencies). The repo root is the plugin, with one manifest per agent beside each other.

| Agent | Install | Checked |
|---|---|---|
| Claude Code | `claude plugin marketplace add bingchengkao/media-gen`<br>`claude plugin install media-gen@media-gen` | yes |
| Codex | `codex plugin marketplace add bingchengkao/media-gen`<br>`codex plugin add media-gen@media-gen` (or `/plugins` in the CLI) | yes, CLI 0.177 |
| Gemini CLI | `gemini extensions install https://github.com/bingchengkao/media-gen` — it asks for the keys | yes |
| Antigravity | clone the repo, then `agy plugin install /path/to/media-gen` | yes |
| Cursor | by hand: [Any other agent](#any-other-agent). The repo has a Cursor plugin manifest too, but Cursor's docs don't say how a solo user gets a key into a plugin's server | no |
| opencode, others | by hand: [Any other agent](#any-other-agent) | opencode: yes |

"Checked" (2026-12-17) means the install was run in a clean home and the agent registered both the
skill and the server. Codex, installed as a plugin, has also run a tool end to end with both keys
passed on; so have Antigravity and opencode, set up by hand.

The GitHub repo is private: installing from it needs a GitHub account with access to it, signed in
to `git` on that machine. Without access, clone it and give the clone's path in place of
`bingchengkao/media-gen`.

## Add your key

1. Sign in at <https://openrouter.ai> and add credit at <https://openrouter.ai/settings/credits>.
   A key on an empty account is refused.
2. Make a key at <https://openrouter.ai/settings/keys>. Give it a **spend limit** (US$5 is plenty to
   start): if anything goes wrong, it stops there.
3. Put it in the environment variable `MEDIA_GEN_API_KEY`, wherever your agent takes its
   environment from:
   - **Claude Code**, terminal or desktop app: add it to `~/.claude/settings.json`. The desktop app
     does not read shell profiles, so this is the place that covers both:

     ```json
     {
       "env": {
         "MEDIA_GEN_API_KEY": "sk-or-v1-..."
       }
     }
     ```

     If the file already has an `"env"` block, add the line inside it.
   - **Gemini CLI**: it asked at install; change it with `gemini extensions config media-gen`.
   - **Codex**: `export MEDIA_GEN_API_KEY=sk-or-v1-...` in your shell profile (`~/.zshenv` on
     macOS), then start Codex from a new terminal. The plugin passes the key on; Codex passes no
     other environment to MCP servers.
   - **Antigravity**: add `"env": { "MEDIA_GEN_API_KEY": "sk-or-v1-..." }` to the `media-gen`
     server in `~/.gemini/config/plugins/media-gen/mcp_config.json`. Reinstalling the plugin resets
     that file.
   - **Any other agent**: see [Any other agent](#any-other-agent).

   The key then sits in a plain-text file (Gemini CLI aside). That is the trade-off for one simple
   setup; the spend limit from step 2 is what keeps it safe.
4. Restart your agent.

If you skip this, nothing breaks: the first time the agent tries to generate, the tool refuses,
spends nothing, and gives the agent these steps to walk you through.

## Google AI Studio (optional, images)

OpenRouter is all you need. If you also have a Google AI Studio (Gemini API) key, Google's image
models (Nano Banana) can run on it instead: some reach Google before OpenRouter has them. Music,
speech and video stay on OpenRouter.

1. Make a key at <https://aistudio.google.com/apikey>, in a Google Cloud project with billing
   turned on: Google's image models have no free tier.
2. Set a **monthly spend cap** for that project at <https://aistudio.google.com/spend>. Google can
   overshoot it by about ten minutes of spending.
3. Put the key in a second environment variable, `MEDIA_GEN_GOOGLE_API_KEY`, the same way as
   `MEDIA_GEN_API_KEY` above (Gemini CLI asked for it at install). Restart your agent.

From then on:

- A Google model that AI Studio offers to your key runs there by itself; everything else runs on
  OpenRouter. `list_models` shows each model on the provider it will run on.
- Every result names its provider. OpenRouter reports what it charged; Google reports only tokens,
  so the server works the cost out from Google's published prices and labels it an estimate.
- A request sent to one provider never moves to the other on its own: a failed one may still have
  been charged.
- Requests opt out of Google's storage (`store: false`); by default Google keeps them for up to 55 days.
- `check_balance` covers OpenRouter only; Google's spending shows on its Spend page.

Not sure whether it's connected? Ask your agent to list image models on Google AI Studio: without
the key it spends nothing and gives these steps.

## Any other agent

The server is plain MCP over stdio: `node /path/to/media-gen/server/index.mjs`, with the keys in
its environment. The skill is `skills/generate/` — link or copy that folder into your agent's
skills folder under the same name, `generate` (some agents, Cursor among them, require the folder
to match the skill's name). Many agents read `~/.agents/skills/`.

Give tools room to finish. A whole song or a batch of large images can take over a minute, and a
video check can wait up to ten. An agent that gives up sooner reports a failure after the provider
has already charged for the result, and may pay for it twice by retrying. Set its tool timeout to
15 minutes where it has one.

opencode, in `~/.config/opencode/opencode.json`:

```json
{
  "mcp": {
    "timeout": { "execution": 900000 },
    "servers": {
      "media-gen": {
        "type": "local",
        "command": ["node", "/path/to/media-gen/server/index.mjs"],
        "environment": {
          "MEDIA_GEN_API_KEY": "{env:MEDIA_GEN_API_KEY}",
          "MEDIA_GEN_GOOGLE_API_KEY": "{env:MEDIA_GEN_GOOGLE_API_KEY}"
        }
      }
    }
  }
}
```

Codex by hand instead of the plugin, in `~/.codex/config.toml`:

```toml
[mcp_servers.media-gen]
command = "node"
args = ["/path/to/media-gen/server/index.mjs"]
env_vars = ["MEDIA_GEN_API_KEY", "MEDIA_GEN_GOOGLE_API_KEY"]
tool_timeout_sec = 900
```

Cursor by hand, in `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "media-gen": {
      "command": "node",
      "args": ["/path/to/media-gen/server/index.mjs"],
      "env": {
        "MEDIA_GEN_API_KEY": "${env:MEDIA_GEN_API_KEY}",
        "MEDIA_GEN_GOOGLE_API_KEY": "${env:MEDIA_GEN_GOOGLE_API_KEY}"
      }
    }
  }
}
```

## What is inside

| Part | What it does |
|---|---|
| `skills/generate/SKILL.md` | When to generate, when to ask first, how to choose a model, what to report. |
| `.claude-plugin/`, `.codex-plugin/`, `.cursor-plugin/`, `gemini-extension.json`, `mcp.json` | One manifest per agent, all pointing at the same skill and server. |
| `server/index.mjs` | A small MCP server with no dependencies. It reads the keys and talks to OpenRouter, and to Google AI Studio when connected. |

Its tools: `list_models` (free, no key), `generate_image`, `generate_music`, `generate_speech`,
`generate_video` + `video_status`, and `check_balance`. Files are never overwritten: a second
`poster.png` becomes `poster-2.png`.

## Check it without spending

```bash
node scripts/smoke.mjs
```

It starts the server with no key, lists live models, and checks every refusal. The Google AI Studio
checks run against a stand-in for Google's API (`scripts/fake-google.mjs`), never against Google.
