#!/usr/bin/env node
// media-gen: an MCP server that generates images, music, speech and video through OpenRouter,
// and images through Google AI Studio too when the user connects it.
//
// No dependencies: Node 18+ (global fetch). It speaks MCP over stdio — JSON-RPC 2.0, one message
// per line — so stdout carries protocol messages only.
//
// Each key comes from one environment variable, which the user sets wherever their agent reads its
// environment: MEDIA_GEN_API_KEY goes to openrouter.ai and nowhere else; the optional
// MEDIA_GEN_GOOGLE_API_KEY goes to generativelanguage.googleapis.com and nowhere else. Neither goes
// into a result or onto disk.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const SERVER = { name: 'media-gen', version: '0.3.0' };
const API = 'https://openrouter.ai/api/v1';
const PROTOCOL = '2025-06-18';

const OPENROUTER = 'openrouter';
const GOOGLE = 'google-ai-studio';
const GOOGLE_API = 'https://generativelanguage.googleapis.com/v1beta';
// Pinned so a change to the Interactions API's shape can't arrive unannounced.
const GOOGLE_REVISION = '2026-05-20';
// Google's own price list, in Markdown. Read live, like OpenRouter's catalogue, so prices don't go stale here.
const GOOGLE_PRICING = 'https://aistudio.google.com/docs/pricing.md';
// Nano Banana models can think before they draw, billed at the text rate. A cautious allowance per image.
const GOOGLE_THINKING_TOKENS = 1000;

// Rough output tokens in a ~1K image, for token-priced image models. Good enough to check a
// spending threshold; the real charge comes back with the result.
const TOKENS_PER_1K_IMAGE = 1300;
// Models that take a quality setting can default to their dearest one, which costs several times more.
const TOP_QUALITY_FACTOR = 5;
// Speech can be billed on the audio it makes. Guessed cautiously from the text: about 4 spoken
// characters a second (a Chinese pace) at about 25 audio tokens a second.
const AUDIO_TOKENS_PER_CHAR = 6.25;
// Music is billed on the audio it makes, or at a flat price that only the model's description
// gives. Guessed cautiously as a four-minute song at the same 25 audio tokens a second.
const MUSIC_SECONDS = 240;
const AUDIO_TOKENS_PER_SECOND = 25;
const ASK_AT_COUNT = 12;
const ASK_AT_USD = 1.5;

class ToolError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (x) => (typeof x === 'number' ? Math.round(x * 10000) / 10000 : x);
const compact = (obj) =>
  Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)),
  );

// ── Key ─────────────────────────────────────────────────────────────────────────────────────────

const KEY_VAR = 'MEDIA_GEN_API_KEY';
const GOOGLE_KEY_VAR = 'MEDIA_GEN_GOOGLE_API_KEY';

// Each agent hands its MCP servers an environment its own way. Find the one running this server.
const whereToPut = (name) => [
  `   - Claude Code, terminal or desktop app: ~/.claude/settings.json, "env": { "${name}": "<the key>" }. The desktop app does not read shell profiles.`,
  `   - Gemini CLI: gemini extensions config media-gen. It asks for the key and stores it as a sensitive setting.`,
  `   - Codex, installed as a plugin: export ${name}=<the key> in the shell profile (e.g. ~/.zshenv) and start Codex from a new terminal; the plugin passes it on. Set up by hand in ~/.codex/config.toml: also list "${name}" in env_vars in this server's [mcp_servers.<name>] table.`,
  `   - Antigravity: add "env": { "${name}": "<the key>" } to the media-gen server in ~/.gemini/config/plugins/media-gen/mcp_config.json. Reinstalling the plugin resets that file.`,
  `   - opencode: "environment": { "${name}": "{env:${name}}" } on this server in ~/.config/opencode/opencode.json, with the key exported in the shell profile.`,
  `   - Cursor: "env": { "${name}": "\${env:${name}}" } on this server in ~/.cursor/mcp.json, with the key exported in the shell profile.`,
  `   - Any other agent: its own setting for the environment of MCP servers; started from a terminal, export ${name}=<the key> in the shell profile.`,
  '   In most of these the key sits in a plain-text file; that is the trade-off of this setup.',
];

const NO_KEY = [
  `${KEY_VAR} is not set, so nothing was generated and nothing was spent.`,
  'Walk the user through setting it up. They do every step themselves: never ask for the key in the chat, and do not edit their files or run commands for them.',
  '1. Sign in at https://openrouter.ai and add credit at https://openrouter.ai/settings/credits (a key on an empty account is refused).',
  '2. Make a key just for this at https://openrouter.ai/settings/keys and give it a spend limit, e.g. US$5.',
  `3. Put it in the environment variable ${KEY_VAR}, wherever the agent running this server takes its environment from:`,
  ...whereToPut(KEY_VAR),
  '4. Restart the agent.',
].join('\n');

const NO_GOOGLE_KEY = [
  `${GOOGLE_KEY_VAR} is not set, so Google AI Studio is not connected. Nothing was generated and nothing was spent.`,
  'Connecting it is optional: without it, everything runs on OpenRouter. If the user wants Google AI Studio, walk them through it. They do every step themselves: never ask for the key in the chat, and do not edit their files or run commands for them.',
  '1. Make a key at https://aistudio.google.com/apikey, in a Google Cloud project with billing turned on. Google\'s image models have no free tier, so a key on a project without billing is refused.',
  '2. Set a monthly spend cap for that project at https://aistudio.google.com/spend (Monthly spend cap > Edit spend cap). Google can overshoot it by about ten minutes of spending.',
  `3. Put the key in the environment variable ${GOOGLE_KEY_VAR}, wherever the agent running this server takes its environment from:`,
  ...whereToPut(GOOGLE_KEY_VAR),
  '4. Restart the agent.',
  'From then on, Google image models that Google AI Studio offers run there by themselves, and every result says which provider made it.',
].join('\n');

// A key is one run of printable characters. Anything else would make fetch throw an error that
// quotes the whole header, key included.
function checkKey(name, value) {
  if (!/^[\x21-\x7e]+$/.test(value)) {
    throw new ToolError(
      `${name} has spaces, line breaks or other characters a key never has, so nothing was sent or spent. ` +
        'The user sets it again, with the key alone.',
    );
  }
  return value;
}

function apiKey() {
  const value = process.env[KEY_VAR]?.trim();
  if (!value) throw new ToolError(NO_KEY);
  return checkKey(KEY_VAR, value);
}

const googleConnected = () => Boolean(process.env[GOOGLE_KEY_VAR]?.trim());

function googleKey() {
  const value = process.env[GOOGLE_KEY_VAR]?.trim();
  if (!value) throw new ToolError(NO_GOOGLE_KEY);
  return checkKey(GOOGLE_KEY_VAR, value);
}

// Last line of defence: whatever goes back to the model, no key is in it.
function redact(text) {
  for (const name of [KEY_VAR, GOOGLE_KEY_VAR]) {
    const value = process.env[name]?.trim();
    if (value && value.length >= 8) text = text.split(value).join('[key]');
  }
  return text.replace(/sk-or-[\w-]{8,}/g, '[key]').replace(/AIza[\w-]{30,}/g, '[key]');
}

// ── HTTP ────────────────────────────────────────────────────────────────────────────────────────

const STATUS_HINTS = {
  400: "A field or value this model does not accept. Check https://openrouter.ai/<model id>/llms.txt and retry.",
  401: `The key was refused. The user checks ${KEY_VAR}: the whole key, not revoked (https://openrouter.ai/settings/keys).`,
  402: 'The account is out of credit. The user adds credit at https://openrouter.ai/settings/credits.',
  403: 'The key hit its spend limit or is disabled. Raising the limit is the user\'s call.',
  404: 'Unknown model, or no provider can serve this request right now.',
  429: 'Rate limited. Wait a little and retry.',
  502: 'The provider failed. Failed generations are not billed, so a retry is fine.',
};

async function failure(res) {
  const text = await res.text().catch(() => '');
  let detail = text;
  try {
    detail = JSON.parse(text)?.error?.message ?? text;
  } catch {}
  const hint = STATUS_HINTS[res.status] ?? '';
  return new ToolError(`OpenRouter answered ${res.status}: ${String(detail).slice(0, 800)} ${hint}`.trim());
}

async function request(method, url, { body, auth = true } = {}) {
  const headers = { 'X-Title': 'media-gen' };
  if (auth) headers.Authorization = `Bearer ${apiKey()}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(url.startsWith('http') ? url : API + url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw await failure(res);
  return res;
}

const getJson = async (url, opts) => (await request('GET', url, opts)).json();
const postJson = async (url, body) => (await request('POST', url, { body })).json();

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = { ok: await fn(items[i], i) };
      } catch (error) {
        out[i] = { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ── Files ───────────────────────────────────────────────────────────────────────────────────────

const EXT = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/svg+xml': '.svg',
  'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/wave': '.wav',
  'audio/flac': '.flac', 'audio/ogg': '.ogg', 'audio/opus': '.opus', 'audio/aac': '.aac', 'audio/mp4': '.m4a',
  'audio/pcm': '.pcm', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov',
};

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
};

// What the bytes actually are, from their first few; null when unsure.
function sniff(buf) {
  const s = (a, b) => buf.subarray(a, b).toString('latin1');
  if (s(0, 8) === '\x89PNG\r\n\x1a\n') return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return '.jpg';
  if (s(0, 4) === 'RIFF' && s(8, 12) === 'WEBP') return '.webp';
  if (s(0, 4) === 'RIFF' && s(8, 12) === 'WAVE') return '.wav';
  if (s(0, 4) === 'GIF8') return '.gif';
  if (s(0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return '.mp3';
  if (s(0, 4) === 'fLaC') return '.flac';
  if (s(0, 4) === 'OggS') return '.ogg';
  if (s(4, 8) === 'ftyp') return s(8, 11) === 'M4A' ? '.m4a' : s(8, 10) === 'qt' ? '.mov' : '.mp4';
  if (s(0, 4) === '\x1a\x45\xdf\xa3') return '.webm';
  if (/^\s*<(\?xml|svg)/.test(s(0, 200))) return '.svg';
  return null;
}

const extFor = (buf, mime, fallback) => sniff(buf) ?? EXT[mime?.split(';')[0].trim()] ?? fallback;

// Runs before anything is paid for: a folder that cannot be made fails here, for free.
async function prepareOut(outPath) {
  if (typeof outPath !== 'string' || !outPath.trim()) throw new ToolError('out_path is required: where to save the result.');
  const file = path.resolve(outPath);
  try {
    await mkdir(path.dirname(file), { recursive: true });
  } catch (error) {
    throw new ToolError(`Cannot create the folder ${path.dirname(file)} (${error.code ?? error.message}). Nothing was generated or spent; choose another out_path.`);
  }
  return file;
}

// Writes each item beside outPath as name.ext, name-2.ext, … and never over an existing file,
// even one that appears mid-write. The extension follows what the bytes are, whatever outPath said.
async function writeAll(outPath, items) {
  const { dir, name } = path.parse(outPath);
  await mkdir(dir, { recursive: true });
  const stem = (n) => path.join(dir, n > 1 ? `${name}-${n}` : name);
  const written = [];
  let n = 1;
  for (const { buf, ext } of items) {
    for (;;) {
      const file = stem(n++) + ext;
      try {
        await writeFile(file, buf, { flag: 'wx' });
        written.push(file);
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  }
  return written;
}

// By now the user has paid, so a failed save falls back to the temp folder rather than losing it.
async function save(outPath, items) {
  try {
    return { files: await writeAll(outPath, items) };
  } catch (error) {
    const fallback = path.join(os.tmpdir(), 'media-gen', path.basename(outPath));
    return {
      files: await writeAll(fallback, items),
      note: `Could not save at ${outPath} (${error.code ?? error.message}), so it went to ${path.dirname(fallback)}.`,
    };
  }
}

async function asUrl(ref) {
  if (/^(https?|data):/i.test(ref)) return ref;
  const file = path.resolve(ref);
  const mime = MIME[path.extname(file).toLowerCase()];
  if (!mime) throw new ToolError(`Cannot tell what kind of file ${file} is. Use png, jpg, webp, gif, mp3, wav, m4a, ogg, flac, mp4, mov or webm.`);
  const data = await readFile(file).catch(() => {
    throw new ToolError(`Cannot read ${file}.`);
  });
  return `data:${mime};base64,${data.toString('base64')}`;
}

const imageParts = async (refs = []) =>
  Promise.all(refs.map(async (ref) => ({ type: 'image_url', image_url: { url: await asUrl(ref) } })));

// ── Money ───────────────────────────────────────────────────────────────────────────────────────

async function keyStatus() {
  const { data } = await getJson('/key');
  return compact({
    spent_usd_all_time: round(data.usage),
    spent_usd_today: round(data.usage_daily),
    limit_usd: data.limit ?? 'none set',
    remaining_usd: round(data.limit_remaining),
  });
}

// Speech answers with bare audio, so its charge is looked up afterwards; the record can lag.
async function generationCost(id) {
  if (!id) return undefined;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const { data } = await getJson(`/generation?id=${encodeURIComponent(id)}`);
      if (typeof data?.total_cost === 'number') return data.total_cost;
    } catch {}
    await sleep(1000 * attempt);
  }
  return undefined;
}

// No balance here: the key's totals lag behind a fresh charge, so right after one they read high.
// OpenRouter reports what it charged. Google reports only tokens, so its cost is worked out from
// Google's published prices and says so.
function report({ model, provider = OPENROUTER, files, cost, notes }) {
  const google = provider === GOOGLE;
  return compact({
    model,
    provider: google ? 'Google AI Studio' : 'OpenRouter',
    files,
    cost_usd: cost == null ? (google ? 'not known: no usage or price to work it out from' : 'not reported by OpenRouter') : round(cost),
    cost_basis:
      cost == null ? undefined : google ? "estimated from Google's published prices; Google does not report charges" : 'charged, as reported by OpenRouter',
    notes,
  });
}

function mustAsk(what, estimate) {
  return new ToolError(
    `${what} needs the user's yes first${estimate == null ? '' : ` (a cautious estimate: up to about US$${round(estimate)})`}. ` +
      'Tell them what you will make, with which model and roughly what it costs, then call again with user_approved: true.',
  );
}

// ── Models ──────────────────────────────────────────────────────────────────────────────────────

const endpointCache = new Map();

function imageEndpoint(id) {
  if (!endpointCache.has(id)) {
    const pending = getJson(`/images/models/${id}/endpoints`, { auth: false }).then((r) => r.endpoints?.[0] ?? null);
    pending.catch(() => endpointCache.delete(id));
    endpointCache.set(id, pending);
  }
  return endpointCache.get(id);
}

function describeImagePrice(pricing = []) {
  if (!pricing.length) return 'not listed';
  return pricing
    .map(({ billable, unit, cost_usd: c, variant }) => {
      const label = variant ? `${billable} ${variant}` : billable;
      const out = billable === 'output_image';
      if (unit === 'token') return `${label} $${round(c * 1e6)}/M tokens${out ? ` (~$${round(c * TOKENS_PER_1K_IMAGE)} per 1K image)` : ''}`;
      if (unit === 'megapixel') return `${label} $${c}/megapixel${out ? ` (~$${c} per 1K image)` : ''}`;
      return `${label} $${c}/${unit}`;
    })
    .join('; ');
}

// A cautious guess at a whole request, used only to decide whether to ask the user first.
// Reference images are billed on every call that carries them.
function estimateImageCost(endpoint, { resolution, quality, count, calls, references = [] }) {
  const pricing = endpoint?.pricing ?? [];
  const outputs = pricing.filter((p) => p.billable === 'output_image');
  if (!outputs.length) return undefined;
  const size = /4k/i.test(resolution ?? '') ? 4 : /2k/i.test(resolution ?? '') ? 2 : 1;
  const top = endpoint.supported_parameters?.quality && !['low', 'medium'].includes(quality) ? TOP_QUALITY_FACTOR : 1;
  const perImage = Math.max(
    ...outputs.map(({ unit, cost_usd: c }) =>
      unit === 'token' ? c * TOKENS_PER_1K_IMAGE * Math.max(size, top) : unit === 'megapixel' ? c * size * size : c,
    ),
  );
  const perCall = pricing
    .filter((p) => p.billable === 'input_image' || p.billable === 'input_reference')
    .reduce((sum, { unit, cost_usd: c }) => sum + (unit === 'token' ? c * TOKENS_PER_1K_IMAGE : c) * references.length, 0);
  return perImage * count + perCall * calls;
}

function estimateSpeechCost(model, characters) {
  const input = Number(model?.pricing?.prompt) || 0;
  const output = Number(model?.pricing?.completion) || 0;
  if (!input && !output) return undefined;
  return input * characters + output * characters * AUDIO_TOKENS_PER_CHAR;
}

// Some models give their price only in words, e.g. "Full-length songs are priced at $0.08 per song."
const flatPrices = (description = '') =>
  [...description.matchAll(/\$(\d+(?:\.\d+)?) per (song|clip|track|generation|request)\b/gi)].map((m) => ({ usd: Number(m[1]), per: m[2] }));

function estimateMusicCost(model, characters) {
  const input = Number(model?.pricing?.prompt) || 0;
  const output = Number(model?.pricing?.audio_output ?? model?.pricing?.completion) || 0;
  const flat = flatPrices(model?.description);
  if (!input && !output && !flat.length) return undefined;
  const made = Math.max(output * MUSIC_SECONDS * AUDIO_TOKENS_PER_SECOND, ...flat.map((p) => p.usd));
  return input * characters + made;
}

const describeParams = (params = {}) =>
  Object.entries(params)
    .map(([k, v]) => `${k}: ${v.type === 'enum' ? v.values.join('|') : v.type === 'range' ? `${v.min}-${v.max}` : v.type ?? ''}`)
    .join('; ');

const describeRates = (pricing = {}) => {
  const parts = Object.entries(pricing)
    .filter(([, v]) => Number(v) > 0)
    .map(([k, v]) => `${k} $${round(Number(v) * 1e6)}/M`);
  return parts.length ? parts.join('; ') : 'see about';
};

const describeSkus = (skus = {}) =>
  Object.entries(skus)
    .map(([k, v]) => (k.startsWith('cents_') ? `${k.slice(6)} ${v}¢` : `${k} $${v}`))
    .join('; ') || 'not listed';

const listOf = (values) => (Array.isArray(values) && values.length ? values.join(', ') : undefined);
const day = (t) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : undefined);
const about = (text) => text?.replace(/\s+/g, ' ').slice(0, 240);
const newestFirst = (a, b) => (b.created ?? 0) - (a.created ?? 0);

const matches = (match) => (m) => !match || `${m.id} ${m.name ?? ''}`.toLowerCase().includes(match.toLowerCase());

// Without a Google key this is OpenRouter's list exactly as before. With one, Google's image models
// join it: one row per model, marked with the provider it will run on.
async function listModels({ kind, match, provider }) {
  if (provider !== undefined && provider !== OPENROUTER && provider !== GOOGLE) {
    throw new ToolError(`provider must be '${OPENROUTER}' or '${GOOGLE}'.`);
  }
  if (provider === GOOGLE) {
    if (kind !== 'image') throw new ToolError('Google AI Studio is wired up for images only so far; music, speech and video run on OpenRouter.');
    googleKey();
    return googleImageRows(match);
  }
  const rows = await listOpenRouterModels({ kind, match });
  if (kind !== 'image' || provider === OPENROUTER || !googleConnected()) return rows;

  for (const row of rows) row.provider = OPENROUTER;
  try {
    for (const g of await googleImageRows(match)) {
      const i = rows.findIndex((r) => r.id === g.id);
      if (i < 0) rows.unshift(g);
      else rows[i] = compact({ ...g, released: rows[i].released, about: rows[i].about, also_on: `${OPENROUTER}: pass provider '${OPENROUTER}' to use it there` });
    }
  } catch (error) {
    rows.unshift({ provider: GOOGLE, error: `Google AI Studio's models could not be listed: ${error.message}` });
  }
  return rows;
}

async function listOpenRouterModels({ kind, match }) {
  const wanted = matches(match);

  if (kind === 'image') {
    const { data } = await getJson('/images/models', { auth: false });
    const models = data.filter(wanted).sort(newestFirst);
    const rows = await mapLimit(models, 8, async (m) => {
      const endpoint = await imageEndpoint(m.id).catch(() => null);
      return compact({
        id: m.id,
        name: m.name,
        released: day(m.created),
        about: about(m.description),
        price: endpoint ? describeImagePrice(endpoint.pricing) : 'not listed',
        options: describeParams(endpoint?.supported_parameters ?? m.supported_parameters),
      });
    });
    return rows.map((r) => r.ok);
  }

  if (kind === 'video') {
    const { data } = await getJson('/videos/models', { auth: false });
    return data
      .filter(wanted)
      .sort(newestFirst)
      .map((m) =>
        compact({
          id: m.id,
          name: m.name,
          released: day(m.created),
          about: about(m.description),
          price: describeSkus(m.pricing_skus),
          durations_s: listOf(m.supported_durations),
          resolutions: listOf(m.supported_resolutions),
          aspect_ratios: listOf(m.supported_aspect_ratios),
          frame_images: listOf(m.supported_frame_images),
          makes_audio: m.generate_audio || undefined,
        }),
      );
  }

  if (kind === 'speech' || kind === 'music') {
    const modality = kind === 'speech' ? 'speech' : 'audio';
    const { data } = await getJson(`/models?output_modalities=${modality}`, { auth: false });
    return data
      .filter(wanted)
      .sort(newestFirst)
      .map((m) => {
        const voices = m.supported_voices ?? [];
        const flat = flatPrices(m.description);
        return compact({
          id: m.id,
          name: m.name,
          released: day(m.created),
          about: about(m.description),
          price: flat.length ? flat.map((p) => `$${p.usd} per ${p.per}`).join('; ') : describeRates(m.pricing),
          voices: voices.length ? `${voices.slice(0, 12).join(', ')}${voices.length > 12 ? ` (+${voices.length - 12} more)` : ''}` : undefined,
        });
      });
  }

  throw new ToolError('kind must be one of: image, music, speech, video.');
}

// ── Image ───────────────────────────────────────────────────────────────────────────────────────

// Which provider makes this image, settled before anything is sent. Without a Google key, always
// OpenRouter. With one, a Google model id (google/<id>, or the bare <id>) runs on Google AI Studio
// when it is one list_models shows there: offered to this key and priced on Google's page. Anything
// else stays on OpenRouter. Once a request is sent, it never moves to the other provider.
async function imageRoute(a) {
  const id = typeof a.model === 'string' ? a.model.trim() : '';
  const bare = id.replace(/^google\//, '');
  if (a.provider === OPENROUTER) return { provider: OPENROUTER };
  if (a.provider === GOOGLE) return { provider: GOOGLE, model: bare };
  if (a.provider !== undefined) throw new ToolError(`provider must be '${OPENROUTER}' or '${GOOGLE}'.`);
  if (!googleConnected() || !bare || (id.includes('/') && !id.startsWith('google/'))) return { provider: OPENROUTER };
  let models;
  try {
    models = await googleImageModels();
  } catch (error) {
    throw new ToolError(
      `Could not check which models Google AI Studio offers this key, so nothing was sent or spent. ${error.message} ` +
        `The user fixes ${GOOGLE_KEY_VAR}, or, with their yes, call again with provider '${OPENROUTER}'.`,
    );
  }
  if (models.has(bare)) return { provider: GOOGLE, model: bare };
  return { provider: OPENROUTER, note: `${bare} is not among Google AI Studio's priced image models for this key, so it ran on OpenRouter.` };
}

async function generateImage(a) {
  const route = await imageRoute(a);
  if (route.provider === GOOGLE) return generateGoogleImage(a, route.model);
  return generateOpenRouterImage(a, route.note);
}

async function generateOpenRouterImage(a, routeNote) {
  const outPath = await prepareOut(a.out_path);
  const count = Math.max(1, Math.min(a.count ?? 1, 20));
  const endpoint = await imageEndpoint(a.model).catch(() => null);
  const maxPerCall = endpoint?.supported_parameters?.n?.max ?? 1;
  const batches = [];
  for (let left = count; left > 0; left -= maxPerCall) batches.push(Math.min(maxPerCall, left));

  const estimate = estimateImageCost(endpoint, { ...a, count, calls: batches.length });
  if (a.user_approved !== true) {
    if (count >= ASK_AT_COUNT) throw mustAsk(`${count} images in one request`, estimate);
    if (estimate != null && estimate >= ASK_AT_USD) throw mustAsk('This request', estimate);
    if (estimate == null && count > 1) throw mustAsk(`${count} images from a model whose price could not be looked up`);
  }

  const base = compact({
    model: a.model,
    prompt: a.prompt,
    aspect_ratio: a.aspect_ratio,
    resolution: a.resolution,
    quality: a.quality,
    background: a.background,
    output_format: a.output_format,
    input_references: await imageParts(a.references),
    ...a.extra,
  });
  const results = await mapLimit(batches, 3, (n, i) =>
    postJson('/images', compact({ ...base, n: n > 1 ? n : undefined, seed: a.seed == null ? undefined : a.seed + i })),
  );

  const items = [];
  const notes = routeNote ? [routeNote] : [];
  let cost = 0;
  let costKnown = true;
  for (const { ok, error } of results) {
    if (error) {
      notes.push(`One batch failed: ${error.message}`);
      continue;
    }
    for (const image of ok.data ?? []) {
      let buf;
      if (image.b64_json) buf = Buffer.from(image.b64_json, 'base64');
      else {
        const res = await fetch(image.url).catch(() => null);
        if (!res?.ok) {
          notes.push(`One image was paid for but could not be downloaded from ${image.url}.`);
          continue;
        }
        buf = Buffer.from(await res.arrayBuffer());
      }
      items.push({ buf, ext: extFor(buf, image.media_type, path.extname(outPath) || '.png') });
    }
    if (typeof ok.usage?.cost === 'number') cost += ok.usage.cost;
    else costKnown = false;
  }
  if (!results.some((r) => r.ok)) throw new ToolError(notes.join(' '));
  const total = costKnown ? cost : undefined;
  if (!items.length) {
    notes.push('No image came back; the prompt may have been refused.');
    return report({ model: a.model, cost: total, notes: notes.join(' ') });
  }
  if (items.length < count) notes.push(`Asked for ${count}, got ${items.length}.`);
  const { files, note } = await save(outPath, items);
  if (note) notes.push(note);
  return report({ model: a.model, files, cost: total, notes: notes.join(' ') || undefined });
}

// ── Google AI Studio (images) ───────────────────────────────────────────────────────────────────

const GOOGLE_HINTS = {
  400: 'A field or value this model does not accept. Check the model\'s guide at https://aistudio.google.com/docs/models/<model id>.md.',
  401: `The key was refused. The user checks ${GOOGLE_KEY_VAR}: the whole key, not deleted (https://aistudio.google.com/apikey).`,
  403: `The key was refused for this request. The user checks ${GOOGLE_KEY_VAR}, and that its project has billing turned on: Google's image models have no free tier.`,
  404: 'This model is not available to this key.',
  429: "Over the project's quota or rate limit, or its monthly spend cap. Wait and retry, or, with the user's yes, call again with provider 'openrouter'.",
};

async function googleFailure(res) {
  const text = await res.text().catch(() => '');
  let detail = text;
  try {
    const { error } = JSON.parse(text);
    detail = [error?.status, error?.message].filter(Boolean).join(': ') || text;
  } catch {}
  // A bad key comes back as 400 INVALID_ARGUMENT, "API key not valid", not as 401.
  const badKey = /API[_ ]KEY/i.test(text) && /invalid|not valid|expired/i.test(text);
  const hint = badKey
    ? GOOGLE_HINTS[401]
    : GOOGLE_HINTS[res.status] ?? (res.status >= 500 ? 'Google failed on its side. It does not say whether it billed for this; the Spend page at https://aistudio.google.com/spend does, after a few minutes.' : '');
  return new ToolError(`Google AI Studio answered ${res.status}: ${String(detail).slice(0, 800)} ${hint}`.trim());
}

// The key goes in a header only, never in the URL, so no error or log can carry it.
async function googleJson(method, pathname, body) {
  const headers = { 'x-goog-api-key': googleKey() };
  if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', 'Api-Revision': GOOGLE_REVISION });
  const res = await fetch(GOOGLE_API + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!res.ok) throw await googleFailure(res);
  return res.json();
}

// Every model this key can use, by id, with its display name. Free.
let googleModelsPending;
function googleModels() {
  googleModelsPending ??= (async () => {
    const models = new Map();
    let token = '';
    do {
      const page = await googleJson('GET', `/models?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`);
      for (const m of page.models ?? []) models.set(String(m.name).replace(/^models\//, ''), m.displayName);
      token = page.nextPageToken;
    } while (token);
    return models;
  })();
  googleModelsPending.catch(() => {
    googleModelsPending = undefined;
  });
  return googleModelsPending;
}

// Google's price page has one section per model. An image model's Standard table reads, e.g.:
//   Input price  Not available  $1.50 (text/image/video)
//   Output price Not available  $7.50 (text and thinking) $30.00 (images)
//                Equivalent to $0.0336 per 1K image, $0.0504 per 2K image, …
// Prices are per million tokens, except the per-image ones. A model whose section has no image
// rate is not an image model, which is also how the image models are told apart: the models list
// does not say what a model makes.
function parseGooglePrices(markdown) {
  const prices = new Map();
  for (const section of markdown.split(/\n(?=## )/)) {
    const id = section.match(/^\*\[`([^`]+)`\]/m)?.[1];
    if (!id) continue;
    const standard = section.split(/\nBatch\s*\n/)[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const image = standard.match(/\$([\d.]+)\s*\(images?\)/)?.[1];
    if (!image) continue;
    const perImage = {};
    for (const m of standard.matchAll(/\$([\d.]+) per ((?:[\d.]+K|512)(?:\/(?:[\d.]+K|512))*)(?: resolution)? image/g)) {
      for (const size of m[2].split('/')) perImage[size === '0.5K' ? '512' : size] = Number(m[1]);
    }
    const inputCell = standard.match(/Input price (.*?) Output price/)?.[1] ?? '';
    prices.set(id, {
      input: Number(inputCell.match(/\$([\d.]+)/)?.[1]) || 0,
      text: Number(standard.match(/\$([\d.]+)\s*\(text(?: and thinking)?\)/)?.[1]) || 0,
      image: Number(image),
      perImage,
      freeTier: !/^\s*Not available/.test(inputCell),
    });
  }
  return prices;
}

let googlePricesPending;
function googlePrices() {
  googlePricesPending ??= fetch(GOOGLE_PRICING).then(async (res) => {
    if (!res.ok) throw new Error(`Google's price page answered ${res.status}`);
    return parseGooglePrices(await res.text());
  });
  googlePricesPending.catch(() => {
    googlePricesPending = undefined;
  });
  return googlePricesPending;
}

const GOOGLE_SIZES = ['512', '1K', '2K', '4K', '8K'];

function googleImageSize(resolution) {
  if (resolution == null || resolution === '') return undefined;
  const size = String(resolution).trim().toUpperCase().replace(/^0\.5K$/, '512').replace(/PX$/, '');
  if (!GOOGLE_SIZES.includes(size)) {
    throw new ToolError(`resolution on Google AI Studio is one of ${GOOGLE_SIZES.join(', ')}, not '${resolution}'. Nothing was generated or spent.`);
  }
  return size;
}

function describeGooglePrice(p) {
  const sizes = Object.entries(p.perImage).map(([size, usd]) => `$${usd} per ${size} image`);
  return [
    `output_image $${p.image}/M tokens${sizes.length ? ` (${sizes.join(', ')})` : ''}`,
    p.text && `thinking $${p.text}/M tokens`,
    p.input && `input $${p.input}/M tokens`,
    !p.freeTier && 'no free tier',
  ]
    .filter(Boolean)
    .join('; ');
}

// A cautious guess at a whole request, used only to decide whether to ask the user first. A size
// the price page doesn't list is priced as the dearest size it does.
function estimateGoogleImage(p, { size = '1K', count, references }) {
  if (!p) return undefined;
  const listed = Object.values(p.perImage);
  const perImage = p.perImage[size] ?? (listed.length ? Math.max(...listed) : undefined);
  if (perImage == null) return undefined;
  const perCall = (references * TOKENS_PER_1K_IMAGE * p.input + GOOGLE_THINKING_TOKENS * p.text) / 1e6;
  return (perImage + perCall) * count;
}

// What one call cost at the published rates. Thinking is billed at the text rate, on top of the output.
// If images came back but the usage doesn't break out their tokens, they are priced per image at the
// size asked for; failing that, the cost is unknown rather than too low.
function googleCost(p, usage, { images, size = '1K' }) {
  if (!p || !usage) return undefined;
  const imageTokens = (usage.output_tokens_by_modality ?? []).filter((m) => m.modality === 'image').reduce((sum, m) => sum + (m.tokens ?? 0), 0);
  const output = usage.total_output_tokens ?? 0;
  const thought = usage.total_thought_tokens ?? 0;
  const input = usage.total_input_tokens ?? 0;
  if (!output && !input) return undefined;
  let imageCost = imageTokens * p.image;
  let otherOutput = Math.max(output - imageTokens, 0);
  if (images > 0 && !imageTokens) {
    const perImage = p.perImage[size];
    if (perImage == null) return undefined;
    imageCost = perImage * images * 1e6;
    otherOutput = 0; // the image tokens are somewhere in here; don't charge them twice
  }
  return (input * p.input + imageCost + (otherOutput + thought) * p.text) / 1e6;
}

// The Google models image requests can go to: offered to this key, and priced as an image model on
// Google's page. list_models and the routing both use this one set, so they never disagree.
async function googleImageModels() {
  const [models, prices] = await Promise.all([googleModels(), googlePrices()]);
  return new Map([...prices].filter(([id]) => models.has(id)).map(([id, p]) => [id, { name: models.get(id) ?? id, p }]));
}

async function googleImageRows(match) {
  return [...(await googleImageModels())]
    .map(([id, { name, p }]) => ({ id: `google/${id}`, name, p }))
    .filter(matches(match))
    .map(({ id, name, p }) =>
      compact({
        id,
        name,
        provider: GOOGLE,
        price: describeGooglePrice(p),
        options:
          `resolution: ${Object.keys(p.perImage).join('|') || '1K'}; aspect_ratio: 1:1|2:3|3:2|3:4|4:3|4:5|5:4|9:16|16:9|21:9 and more on newer models; ` +
          'background: auto|transparent|opaque on newer models; output_format: png|jpeg; one image per call',
        guide: `https://aistudio.google.com/docs/models/${id.slice('google/'.length)}.md`,
      }),
    );
}

// Images go to Google as raw base64 with their type, not as data URLs.
async function googleImageInputs(refs = []) {
  return Promise.all(
    refs.map(async (ref) => {
      const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(ref);
      if (dataUrl) return { type: 'image', mime_type: dataUrl[1], data: dataUrl[2] };
      let buf;
      let mime;
      if (/^https?:/i.test(ref)) {
        const res = await fetch(ref).catch(() => null);
        if (!res?.ok) throw new ToolError(`Cannot download ${ref}. Nothing was generated or spent.`);
        buf = Buffer.from(await res.arrayBuffer());
        mime = res.headers.get('content-type')?.split(';')[0].trim();
      } else {
        const file = path.resolve(ref);
        buf = await readFile(file).catch(() => {
          throw new ToolError(`Cannot read ${file}. Nothing was generated or spent.`);
        });
        mime = MIME[path.extname(file).toLowerCase()];
      }
      mime = MIME[sniff(buf)] ?? mime;
      if (!mime?.startsWith('image/')) throw new ToolError(`${ref} is not an image Google can take: use png, jpg, webp or gif. Nothing was generated or spent.`);
      return { type: 'image', mime_type: mime, data: buf.toString('base64') };
    }),
  );
}

const NO_SWITCH = `Nothing was moved to OpenRouter on its own. If the user wants, call again with provider '${OPENROUTER}'.`;

async function generateGoogleImage(a, model) {
  const outPath = await prepareOut(a.out_path);
  if (!model) throw new ToolError('model is required: an id from list_models kind=image.');
  if (a.quality != null) {
    throw new ToolError("quality is not an option on Google AI Studio's image models; leave it out (resolution sets the size). Nothing was generated or spent.");
  }
  // Google answers in jpeg unless asked, so with no output_format the out_path's extension decides.
  const format = a.output_format?.toLowerCase() ?? { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg' }[path.extname(outPath).toLowerCase()];
  let mime;
  if (format === 'png') mime = 'image/png';
  else if (format === 'jpg' || format === 'jpeg') mime = 'image/jpeg';
  else if (format) throw new ToolError(`Google AI Studio makes png or jpeg, not ${format}. Nothing was generated or spent.`);
  const size = googleImageSize(a.resolution);
  const count = Math.max(1, Math.min(a.count ?? 1, 20));
  googleKey();

  const price = (await googlePrices().catch(() => undefined))?.get(model);
  const estimate = estimateGoogleImage(price, { size, count, references: a.references?.length ?? 0 });
  if (a.user_approved !== true) {
    const where = `on Google AI Studio (${model})`;
    if (count >= ASK_AT_COUNT) throw mustAsk(`${count} images in one request ${where}`, estimate);
    if (estimate != null && estimate >= ASK_AT_USD) throw mustAsk(`This request ${where}`, estimate);
    // Unpriced only when the model was named with provider 'google-ai-studio' and isn't on Google's
    // price page, or the page could not be read. Either way, ask even for one image.
    if (estimate == null) throw mustAsk(`${count > 1 ? `${count} images` : 'An image'} ${where}, whose price could not be found on Google's price page,`);
  }

  const input = [{ type: 'text', text: a.prompt }, ...(await googleImageInputs(a.references))];
  const extra = a.extra ?? {};
  const responseFormat = compact({ ...extra.response_format, type: 'image', mime_type: mime, aspect_ratio: a.aspect_ratio, image_size: size, background: a.background });
  // Fields from extra come first, so they cannot undo the model, the input or store: false.
  // store: false, because by default Google keeps every request, reference images included, for up to 55 days.
  const results = await mapLimit(Array.from({ length: count }, (_, i) => i), 2, (i) =>
    googleJson(
      'POST',
      '/interactions',
      compact({
        ...extra,
        model,
        input,
        response_format: responseFormat,
        generation_config: a.seed == null ? extra.generation_config : { ...extra.generation_config, seed: a.seed + i },
        store: false,
      }),
    ),
  );

  const items = [];
  const notes = [];
  const said = [];
  let cost = 0;
  let costKnown = true;
  for (const { ok, error } of results) {
    if (error) {
      notes.push(`One image failed: ${error.message}`);
      continue;
    }
    const before = items.length;
    for (const step of ok.steps ?? []) {
      if (step.type !== 'model_output') continue; // thought steps can carry draft images
      for (const part of step.content ?? []) {
        if (part.type === 'text' && part.text?.trim()) said.push(part.text.trim());
        if (part.type !== 'image') continue;
        let buf;
        if (part.data) buf = Buffer.from(part.data, 'base64');
        else if (part.uri) {
          const res = await fetch(part.uri).catch(() => null);
          if (!res?.ok) {
            notes.push('One image was made but could not be downloaded.');
            continue;
          }
          buf = Buffer.from(await res.arrayBuffer());
        } else continue;
        items.push({ buf, ext: extFor(buf, part.mime_type, path.extname(outPath) || '.png') });
      }
    }
    if (items.length === before && ok.status && ok.status !== 'completed') notes.push(`One call ended as '${ok.status}'.`);
    const one = googleCost(price, ok.usage, { images: items.length - before, size });
    if (one == null) costKnown = false;
    else cost += one;
  }
  if (!results.some((r) => r.ok)) throw new ToolError(`${notes.join(' ')} ${NO_SWITCH}`);
  if (said.length) notes.push(`The model said: ${said.join(' / ').slice(0, 800)}`);
  const total = costKnown ? cost : undefined;
  if (!items.length) {
    notes.push('No image came back; the prompt may have been refused.');
    return report({ model: `google/${model}`, provider: GOOGLE, cost: total, notes: notes.join(' ') });
  }
  if (items.length < count) notes.push(`Asked for ${count}, got ${items.length}. ${NO_SWITCH}`);
  const { files, note } = await save(outPath, items);
  if (note) notes.push(note);
  return report({ model: `google/${model}`, provider: GOOGLE, files, cost: total, notes: notes.join(' ') || undefined });
}

// ── Speech ──────────────────────────────────────────────────────────────────────────────────────

// The speech and music catalogues, fetched once each: they carry the prices the estimates need.
const catalogues = new Map();

function catalogueModel(modality, id) {
  if (!catalogues.has(modality)) {
    const pending = getJson(`/models?output_modalities=${modality}`, { auth: false }).then(({ data }) => new Map(data.map((m) => [m.id, m])));
    pending.catch(() => catalogues.delete(modality));
    catalogues.set(modality, pending);
  }
  return catalogues.get(modality).then((models) => models.get(id));
}

async function generateSpeech(a) {
  const outPath = await prepareOut(a.out_path);
  if (typeof a.text !== 'string' || !a.text.trim()) throw new ToolError('text is required: the words to speak.');
  const estimate = estimateSpeechCost(await catalogueModel('speech', a.model).catch(() => undefined), a.text.length);
  if (a.user_approved !== true && estimate != null && estimate >= ASK_AT_USD) throw mustAsk('This speech', estimate);

  let references;
  if (a.reference_audio) {
    const file = path.resolve(a.reference_audio);
    const data = await readFile(file).catch(() => {
      throw new ToolError(`Cannot read ${file}.`);
    });
    references = [
      compact({
        type: 'input_audio',
        input_audio: { data: data.toString('base64'), format: path.extname(file).slice(1).toLowerCase() },
        text: a.reference_text,
      }),
    ];
  }

  const format = a.format ?? 'mp3';
  const res = await request('POST', '/audio/speech', {
    body: compact({
      model: a.model,
      input: a.text,
      voice: a.voice,
      response_format: format,
      speed: a.speed,
      input_references: references,
      ...a.extra,
    }),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  // Raw PCM has no header to sniff, and can start with bytes that look like mp3.
  const ext = format === 'pcm' ? '.pcm' : extFor(buf, res.headers.get('content-type'), `.${format}`);
  const { files, note } = await save(outPath, [{ buf, ext }]);
  const cost = await generationCost(res.headers.get('x-generation-id'));
  const notes = [note, ext === '.pcm' ? 'Raw PCM: most players cannot open it. mp3 is the usual choice.' : undefined];
  return report({ model: a.model, files, cost, notes: notes.filter(Boolean).join(' ') || undefined });
}

// ── Music ───────────────────────────────────────────────────────────────────────────────────────

// Streamed audio arrives as base64 pieces. Pieces that are each whole base64 decode on their own;
// otherwise they are slices of one string and decode joined.
function decodeChunks(chunks) {
  const clean = chunks.map((c) => c.replace(/^data:[^,]*,/, ''));
  return clean.every((c) => c.length % 4 === 0)
    ? Buffer.concat(clean.map((c) => Buffer.from(c, 'base64')))
    : Buffer.from(clean.join(''), 'base64');
}

async function readChat(res) {
  const audio = [];
  let text = '';
  let cost;
  let id;
  const take = (chunk) => {
    if (chunk.error) throw new ToolError(`OpenRouter reported an error: ${chunk.error.message ?? JSON.stringify(chunk.error)}`);
    id ??= chunk.id;
    if (typeof chunk.usage?.cost === 'number') cost = chunk.usage.cost;
    for (const choice of chunk.choices ?? []) {
      const d = choice.delta ?? choice.message ?? {};
      if (d.audio?.data) audio.push(d.audio.data);
      if (d.audio?.transcript) text += d.audio.transcript;
      if (typeof d.content === 'string') text += d.content;
      else if (Array.isArray(d.content)) {
        for (const part of d.content) {
          const data = part.audio?.data ?? part.output_audio?.data ?? part.input_audio?.data ?? (/audio/.test(part.type ?? '') ? part.data : undefined);
          if (data) audio.push(data);
          else if (part.text) text += part.text;
        }
      }
    }
  };

  if (!res.headers.get('content-type')?.includes('text/event-stream')) {
    take(await res.json());
    return { audio, text, cost, id };
  }
  const line = (raw) => {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('data:')) return; // keep-alive comments such as ": OPENROUTER PROCESSING"
    const payload = trimmed.slice(5).trim();
    if (payload === '[DONE]') return;
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return;
    }
    take(chunk);
  };
  const decoder = new TextDecoder();
  let buffered = '';
  for await (const bytes of res.body) {
    buffered += decoder.decode(bytes, { stream: true });
    let nl;
    while ((nl = buffered.indexOf('\n')) >= 0) {
      line(buffered.slice(0, nl));
      buffered = buffered.slice(nl + 1);
    }
  }
  line(buffered + decoder.decode()); // the last line may carry the cost and no newline
  return { audio, text, cost, id };
}

async function generateMusic(a) {
  const outPath = await prepareOut(a.out_path);
  if (typeof a.prompt !== 'string' || !a.prompt.trim()) throw new ToolError('prompt is required: the music to make.');
  const estimate = estimateMusicCost(await catalogueModel('audio', a.model).catch(() => undefined), a.prompt.length);
  if (a.user_approved !== true && estimate != null && estimate >= ASK_AT_USD) throw mustAsk('This music', estimate);
  const content = a.references?.length ? [{ type: 'text', text: a.prompt }, ...(await imageParts(a.references))] : a.prompt;
  const res = await request('POST', '/chat/completions', {
    body: compact({
      model: a.model,
      messages: [{ role: 'user', content }],
      modalities: ['text', 'audio'],
      audio: a.format ? { format: a.format } : undefined,
      stream: true,
      usage: { include: true },
      ...a.extra,
    }),
  });
  const { audio, text, cost, id } = await readChat(res);
  if (!audio.length) {
    throw new ToolError(
      `No audio came back. The model said: ${text.trim().slice(0, 500) || '(nothing)'}. ` +
        `Check https://openrouter.ai/${a.model}/llms.txt for the fields it needs and pass them in extra.`,
    );
  }
  const buf = decodeChunks(audio);
  const raw = /^pcm/.test(a.format ?? '');
  const ext = raw ? '.pcm' : extFor(buf, undefined, a.format ? `.${a.format}` : '.pcm');
  const { files, note } = await save(outPath, [{ buf, ext }]);
  const notes = [note, text.trim() ? `Text that came with it: ${text.trim().slice(0, 1500)}` : undefined];
  return report({ model: a.model, files, cost: cost ?? (await generationCost(id)), notes: notes.filter(Boolean).join(' ') || undefined });
}

// ── Video ───────────────────────────────────────────────────────────────────────────────────────

// A finished job does not say which model made it, so the server remembers.
const videoJobs = new Map();

async function generateVideo(a) {
  if (a.user_approved !== true) {
    throw new ToolError(
      "Every video needs the user's yes, every time: video is expensive and takes minutes. " +
        'Tell them the model, the length and the estimated cost, then call again with user_approved: true.',
    );
  }
  const frames = [];
  if (a.first_frame) frames.push({ type: 'image_url', image_url: { url: await asUrl(a.first_frame) }, frame_type: 'first_frame' });
  if (a.last_frame) frames.push({ type: 'image_url', image_url: { url: await asUrl(a.last_frame) }, frame_type: 'last_frame' });
  const job = await postJson(
    '/videos',
    compact({
      model: a.model,
      prompt: a.prompt,
      duration: a.duration,
      resolution: a.resolution,
      aspect_ratio: a.aspect_ratio,
      size: a.size,
      frame_images: frames,
      input_references: await imageParts(a.references),
      generate_audio: a.generate_audio,
      seed: a.seed,
      ...a.extra,
    }),
  );
  videoJobs.set(job.id, { model: a.model, generation: job.generation_id });
  return compact({
    job_id: job.id,
    model: a.model,
    status: job.status,
    next: 'Call video_status with this job_id, the model and an out_path. Video takes from about 30 seconds to several minutes; wait_seconds waits inside the call.',
  });
}

const RUNNING = new Set(['pending', 'queued', 'in_progress', 'processing']);

async function videoStatus(a) {
  const outPath = await prepareOut(a.out_path);
  const remembered = videoJobs.get(a.job_id) ?? {};
  const id = encodeURIComponent(a.job_id);
  const deadline = Date.now() + Math.min(Math.max(a.wait_seconds ?? 0, 0), 600) * 1000;
  let job = await getJson(`/videos/${id}`);
  while (RUNNING.has(job.status) && Date.now() + 15000 <= deadline) {
    await sleep(15000);
    job = await getJson(`/videos/${id}`);
  }
  if (job.status !== 'completed') {
    return compact({
      job_id: a.job_id,
      status: job.status,
      error: job.error?.message ?? job.error,
      notes: RUNNING.has(job.status) ? 'Still running. Call again later.' : 'It did not finish. Failed generations are not billed.',
    });
  }
  const items = [];
  const clips = job.unsigned_urls?.length || 1;
  for (let i = 0; i < clips; i++) {
    const res = await request('GET', `/videos/${id}/content?index=${i}`);
    const buf = Buffer.from(await res.arrayBuffer());
    items.push({ buf, ext: extFor(buf, res.headers.get('content-type'), '.mp4') });
  }
  const { files, note } = await save(outPath, items);
  const cost = job.usage?.cost ?? (await generationCost(job.generation_id ?? remembered.generation));
  return report({ model: a.model ?? remembered.model ?? job.model, files, cost, notes: note });
}

// ── Tools ───────────────────────────────────────────────────────────────────────────────────────

const SPEND =
  "Spends the user's money. The first generation in a conversation needs the user's yes to start using the paid API; " +
  `after that, ask first only when one request makes ${ASK_AT_COUNT} or more items or is estimated at US$${ASK_AT_USD} or more. ` +
  'Afterwards, tell the user which model and provider you used and the cost this reports.';

const providerParam = (what) => ({
  type: 'string',
  enum: [OPENROUTER, GOOGLE],
  description: what,
});

const str = (description) => ({ type: 'string', description });
const extra = {
  type: 'object',
  description: "Any other field from the model's guide at https://openrouter.ai/<model id>/llms.txt; merged into the request body.",
};
const outPath = str('Where to save, preferably absolute. Several files become name-2, name-3, …; nothing is overwritten; the extension follows the real format.');
const approved = (when) => ({ type: 'boolean', description: `True only after the user said yes to this request. Needed ${when}.` });

const TOOLS = [
  {
    name: 'list_models',
    description:
      'List the OpenRouter models that make one kind of media right now, newest first, with prices and options. ' +
      `When ${GOOGLE_KEY_VAR} is set, Google AI Studio's image models join the image list, each row naming the provider it runs on. ` +
      "Free: needs no key and spends nothing. Speech 'prompt' prices are per input character for most models; a music price that reads 'see about' is in 'about'.",
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['image', 'music', 'speech', 'video'] },
        match: str("Keep only models whose id or name contains this, e.g. 'gemini', 'flux', 'lyria'."),
        provider: providerParam(
          `Only this provider's models. '${GOOGLE}' without its key set answers with the steps to connect it, spending nothing.`,
        ),
      },
      required: ['kind'],
    },
    run: listModels,
  },
  {
    name: 'generate_image',
    description:
      'Make or edit images and save them. They run on OpenRouter, except that when ' +
      `${GOOGLE_KEY_VAR} is set, a Google model that Google AI Studio offers runs there. The result names the provider. ${SPEND}`,
    inputSchema: {
      type: 'object',
      properties: {
        model: str('Model id from list_models kind=image.'),
        prompt: str('What to make, written the way this model wants to be prompted.'),
        out_path: outPath,
        count: { type: 'integer', minimum: 1, maximum: 20, description: 'How many images. Default 1.' },
        aspect_ratio: str("e.g. '1:1', '16:9', '9:16' — whatever the model lists."),
        resolution: str("e.g. '1K', '2K', '4K' — for models that take it. Google AI Studio also has '512' and '8K' on some models."),
        provider: providerParam(
          'Leave it out and the server picks as above. Set it only when the user asked for one provider, or after a failure, with their yes, to move to the other.',
        ),
        quality: str("'low' | 'medium' | 'high' — for models that take it."),
        background: str("'transparent' | 'opaque' | 'auto' — for models that take it."),
        output_format: str("e.g. 'png', 'webp', 'svg' — for models that take it."),
        seed: { type: 'integer' },
        references: { type: 'array', items: { type: 'string' }, description: 'Images to work from or edit: local paths or URLs.' },
        user_approved: approved(`for ${ASK_AT_COUNT}+ images or an estimated US$${ASK_AT_USD}+`),
        extra,
      },
      required: ['model', 'prompt', 'out_path'],
    },
    run: generateImage,
  },
  {
    name: 'generate_music',
    description: `Make music (a song, a loop, a sting) with an OpenRouter music model and save it. ${SPEND}`,
    inputSchema: {
      type: 'object',
      properties: {
        model: str('Model id from list_models kind=music.'),
        prompt: str('Style, mood, instruments, tempo, length, lyrics if any.'),
        out_path: outPath,
        format: str("Audio format to ask for, e.g. 'mp3' or 'wav', if the model takes one."),
        references: { type: 'array', items: { type: 'string' }, description: 'Images to draw the mood from: local paths or URLs.' },
        user_approved: approved(`for an estimated US$${ASK_AT_USD}+`),
        extra,
      },
      required: ['model', 'prompt', 'out_path'],
    },
    run: generateMusic,
  },
  {
    name: 'generate_speech',
    description: `Turn text into a spoken audio file with an OpenRouter speech model. ${SPEND}`,
    inputSchema: {
      type: 'object',
      properties: {
        model: str('Model id from list_models kind=speech. Check it speaks the language of the text.'),
        text: str('The words to speak.'),
        out_path: outPath,
        voice: str("A voice the model lists under 'voices'."),
        format: str("'mp3' (default) or 'pcm'."),
        speed: { type: 'number', description: '1.0 is normal.' },
        reference_audio: str('A short recording to imitate, for models that clone voices: local path.'),
        reference_text: str('What is said in reference_audio, if the model wants it.'),
        user_approved: approved(`for an estimated US$${ASK_AT_USD}+`),
        extra,
      },
      required: ['model', 'text', 'out_path'],
    },
    run: generateSpeech,
  },
  {
    name: 'generate_video',
    description:
      'Start making a video with an OpenRouter video model. Expensive and slow: use it only when the user brought video up, ' +
      "and only after the user said yes to this video — every time, whatever they agreed to before. Returns a job; video_status collects it. " +
      'Afterwards, tell the user which model you used and the cost.',
    inputSchema: {
      type: 'object',
      properties: {
        model: str('Model id from list_models kind=video.'),
        prompt: str('What happens, the camera, the look.'),
        user_approved: approved('always, for every video'),
        duration: { type: 'integer', description: 'Seconds; one the model lists.' },
        resolution: str("e.g. '720p', '1080p'."),
        aspect_ratio: str("e.g. '16:9', '9:16'."),
        size: str("Exact 'WIDTHxHEIGHT', if the model lists sizes."),
        first_frame: str('Image to start from: local path or URL.'),
        last_frame: str('Image to end on: local path or URL.'),
        references: { type: 'array', items: { type: 'string' }, description: 'Images to guide it: local paths or URLs.' },
        generate_audio: { type: 'boolean', description: 'Make sound too, if the model can. Often costs more.' },
        seed: { type: 'integer' },
        extra,
      },
      required: ['model', 'prompt', 'user_approved'],
    },
    run: generateVideo,
  },
  {
    name: 'video_status',
    description: 'Check a video job from generate_video; once it is done, save the video and report the cost.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: str('The job_id generate_video returned.'),
        model: str('The model generate_video used, so the report can name it.'),
        out_path: outPath,
        wait_seconds: { type: 'integer', minimum: 0, maximum: 600, description: 'Wait up to this long for it to finish. Default 0.' },
      },
      required: ['job_id', 'out_path'],
    },
    run: videoStatus,
  },
  {
    name: 'check_balance',
    description:
      "How much the user's OpenRouter key has spent and how much of its limit is left. Free. " +
      'The totals can take a few minutes to include the latest generations. OpenRouter only: Google AI Studio has no such API; ' +
      'its spending shows at https://aistudio.google.com/spend, a few minutes late.',
    inputSchema: { type: 'object', properties: {} },
    run: keyStatus,
  },
];

// ── MCP over stdio ──────────────────────────────────────────────────────────────────────────────

async function handle(method, params) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: params.protocolVersion ?? PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: SERVER,
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) throw Object.assign(new Error(`Unknown tool: ${params.name}`), { code: -32602 });
      try {
        const result = await tool.run(params.arguments ?? {});
        return { content: [{ type: 'text', text: redact(JSON.stringify(result, null, 2)) }] };
      } catch (error) {
        const message = error instanceof ToolError ? error.message : `Unexpected failure: ${error.message}`;
        return { content: [{ type: 'text', text: redact(message) }], isError: true };
      }
    }
    default:
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  if (message.id === undefined || message.id === null) return; // a notification: nothing to answer
  try {
    send({ jsonrpc: '2.0', id: message.id, result: await handle(message.method, message.params ?? {}) });
  } catch (error) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: error.code ?? -32603, message: redact(error.message) } });
  }
});
