#!/usr/bin/env node
// Talks to the MCP server the way Claude Code does and checks everything that needs no key and
// spends nothing: the handshake, the tool list, live model listings, and the refusals.
//
//   node scripts/smoke.mjs
//
// Runs with MEDIA_GEN_API_KEY and MEDIA_GEN_GOOGLE_API_KEY removed, so it can never spend money.
// The Google checks that need a key run against scripts/fake-google.mjs, never against Google.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(os.tmpdir(), 'media-gen-smoke', 'never.png');

// ── One plugin, one manifest per agent: they must agree ──

const KEYS = ['MEDIA_GEN_API_KEY', 'MEDIA_GEN_GOOGLE_API_KEY'];
const manifest = (file) => JSON.parse(readFileSync(path.join(root, file), 'utf8'));
const claude = manifest('.claude-plugin/plugin.json');
const codex = manifest('.codex-plugin/plugin.json');
const cursor = manifest('.cursor-plugin/plugin.json');
const gemini = manifest('gemini-extension.json');
const mcp = manifest('mcp.json');
const market = manifest('.claude-plugin/marketplace.json');
const versions = [claude, codex, cursor, gemini].map((m) => m.version);
const preflight = [
  ['manifests: one name and one version', [claude, codex, cursor, gemini].every((m) => m.name === 'media-gen') && new Set(versions).size === 1, versions.join(', ')],
  ['marketplace: the repo root is the plugin', market.plugins?.[0]?.source === './'],
  ['claude: server in mcp.json, by path (inline is lost on Antigravity; .mcp.json would also load as project config)', claude.mcpServers === './mcp.json' && /\$\{CLAUDE_PLUGIN_ROOT\}\/server\/index\.mjs/.test(JSON.stringify(mcp))],
  [
    'codex: relative server, both keys passed on, 15-minute timeout',
    (() => {
      const s = codex.mcpServers?.['media-gen'] ?? {};
      return s.cwd === '.' && s.args?.[0] === './server/index.mjs' && KEYS.every((k) => s.env_vars?.includes(k)) && s.tool_timeout_sec >= 900;
    })(),
  ],
  [
    'gemini: both keys as sensitive settings, 15-minute timeout',
    KEYS.every((k) => gemini.settings?.some((s) => s.envVar === k && s.sensitive)) && gemini.mcpServers?.['media-gen']?.timeout >= 900000,
  ],
  ['cursor: reuses mcp.json', cursor.mcpServers === './mcp.json'],
];

function start(extraEnv = {}, nodeArgs = []) {
  const env = { ...process.env, ...extraEnv };
  if (!('MEDIA_GEN_API_KEY' in extraEnv)) delete env.MEDIA_GEN_API_KEY;
  if (!('MEDIA_GEN_GOOGLE_API_KEY' in extraEnv)) delete env.MEDIA_GEN_GOOGLE_API_KEY;
  const child = spawn('node', [...nodeArgs, path.join(root, 'server/index.mjs')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  let buffered = '';
  child.stdout.on('data', (bytes) => {
    buffered += bytes;
    let nl;
    while ((nl = buffered.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffered.slice(0, nl));
      buffered = buffered.slice(nl + 1);
      waiting.get(message.id)?.(message);
    }
  });
  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
  return { child, rpc, call };
}

const { child: server, rpc, call } = start();

let failed = 0;
const check = (label, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
};

for (const [label, ok, detail] of preflight) check(label, ok, detail);

const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
check('initialize', init.result?.serverInfo?.name === 'media-gen');
server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

const { tools } = (await rpc('tools/list')).result;
check('tools/list', tools.length === 7, tools.map((t) => t.name).join(', '));

for (const [kind, match] of [['image', 'gemini'], ['image', 'flux'], ['music', ''], ['speech', ''], ['video', '']]) {
  const result = await call('list_models', { kind, match: match || undefined });
  const rows = result.isError ? [] : JSON.parse(result.content[0].text);
  check(`list_models ${kind}${match ? ` ${match}` : ''}`, rows.length > 0 && rows.every((r) => r.id && r.price), `${rows.length} models, newest ${rows[0]?.id}: ${rows[0]?.price}`);
}

const text = (result) => result.content[0].text;
const asks = (result) => result.isError && /needs the user's yes/.test(text(result));

const noKey = await call('generate_image', { model: 'google/gemini-3.1-flash-image', prompt: 'x', out_path: out });
check('no key: refuses before spending', noKey.isError && /MEDIA_GEN_API_KEY is not set/.test(text(noKey)));

const badFolder = await call('generate_image', { model: 'google/gemini-3.1-flash-image', prompt: 'x', out_path: '/no-such-root/x.png' });
check('unwritable out_path: refuses before spending', badFolder.isError && /Nothing was generated or spent/.test(text(badFolder)));

const underCount = await call('generate_image', { model: 'google/gemini-3.1-flash-image', prompt: 'x', out_path: out, count: 11 });
check('11 cheap images: no ask, straight to the key', underCount.isError && /MEDIA_GEN_API_KEY is not set/.test(text(underCount)));

const tooMany = await call('generate_image', { model: 'google/gemini-3.1-flash-image', prompt: 'x', out_path: out, count: 12 });
check('12 images: asks first', asks(tooMany), text(tooMany).slice(0, 100));

const approvedAsString = await call('generate_image', { model: 'google/gemini-3.1-flash-image', prompt: 'x', out_path: out, count: 12, user_approved: 'true' });
check("'true' as a string is not a yes", asks(approvedAsString));

const topQuality = await call('generate_image', { model: 'openai/gpt-image-1', prompt: 'x', out_path: out, count: 7 });
check('quality left unset on a model that has one: counted as its dearest', asks(topQuality), text(topQuality).slice(0, 100));

const references = await call('generate_image', {
  model: 'sourceful/riverflow-v2-pro', prompt: 'x', out_path: out, resolution: '4K', references: ['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png', 'g.png'],
});
check('reference images: counted in the estimate', asks(references), text(references).slice(0, 100));

const narration = await call('generate_speech', { model: 'bytedance-seed/seed-audio-1-0', text: 'x'.repeat(400), out_path: out });
check('speech billed on output: counted in the estimate', asks(narration), text(narration).slice(0, 100));

const lyria = JSON.parse(text(await call('list_models', { kind: 'music', match: 'lyria' })));
check('music priced only in words: read from the description', lyria.length > 0 && lyria.every((r) => / per (song|clip)/.test(r.price)), lyria.map((r) => r.price).join(', '));

const song = await call('generate_music', { model: 'google/lyria-3-pro-preview', prompt: 'x', out_path: out });
check('music under US$1.5: no ask, straight to the key', song.isError && /MEDIA_GEN_API_KEY is not set/.test(text(song)));

const longSong = await call('generate_music', { model: 'openai/gpt-audio', prompt: 'x'.repeat(500_000), out_path: out });
check('music billed on tokens: counted in the estimate', asks(longSong), text(longSong).slice(0, 100));

const video = await call('generate_video', { model: 'google/veo-3.1-lite', prompt: 'x', user_approved: false });
check('video: asks every time', video.isError && /Every video needs/.test(text(video)));

const fake = 'sk-or-v1-fake0000' + '\n' + 'secondline';
const broken = start({ MEDIA_GEN_API_KEY: fake });
await broken.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
const garbled = await broken.call('generate_image', { model: 'google/gemini-3.1-flash-image', prompt: 'x', out_path: out });
check('garbled key: refused without quoting it', garbled.isError && /never has/.test(text(garbled)) && !text(garbled).includes('fake0000'));
broken.child.kill();

const balance = await call('check_balance', {});
check('balance without key: says so', balance.isError && /MEDIA_GEN_API_KEY is not set/.test(balance.content[0].text));

const unknown = await rpc('no/such/method');
check('unknown method: JSON-RPC error', unknown.error?.code === -32601);

// ── Google AI Studio ──

const noGoogle = await call('list_models', { kind: 'image', provider: 'google-ai-studio' });
check('google, not connected: list_models gives the steps', noGoogle.isError && /MEDIA_GEN_GOOGLE_API_KEY is not set/.test(text(noGoogle)) && /aistudio\.google\.com\/spend/.test(text(noGoogle)));

const noGoogleImage = await call('generate_image', { model: 'google/gemini-nano-banana-3', provider: 'google-ai-studio', prompt: 'x', out_path: out });
check('google, not connected: generate_image refuses before spending', noGoogleImage.isError && /MEDIA_GEN_GOOGLE_API_KEY is not set/.test(text(noGoogleImage)));

const plainRows = JSON.parse(text(await call('list_models', { kind: 'image', match: 'gemini' })));
check('google, not connected: image list as before, no provider column', plainRows.length > 0 && plainRows.every((r) => r.provider === undefined));

const fakeKey = 'AIzaFAKE' + 'x'.repeat(31);
const garbledGoogle = start({ MEDIA_GEN_GOOGLE_API_KEY: `${fakeKey}\nsecondline` });
await garbledGoogle.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
const garbledG = await garbledGoogle.call('generate_image', { model: 'google/gemini-nano-banana-3', prompt: 'x', out_path: out });
check('google, garbled key: refused without quoting it', garbledG.isError && /MEDIA_GEN_GOOGLE_API_KEY has spaces/.test(text(garbledG)) && !text(garbledG).includes('FAKE'));
garbledGoogle.child.kill();

const outDir = path.join(os.tmpdir(), `media-gen-smoke-${process.pid}`);
const google = start({ MEDIA_GEN_GOOGLE_API_KEY: fakeKey }, ['--import', path.join(root, 'scripts/fake-google.mjs')]);
await google.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
const g = (args) => google.call('generate_image', { model: 'google/gemini-nano-banana-3', prompt: 'x', out_path: path.join(outDir, 'g.png'), ...args });

const merged = JSON.parse(text(await google.call('list_models', { kind: 'image', match: 'gemini' })));
const nb3 = merged.find((r) => r.id === 'google/gemini-nano-banana-3');
check(
  'google: one row per model, on the provider it runs on, priced from Google\'s page',
  nb3?.provider === 'google-ai-studio' && /also_on|openrouter/.test(JSON.stringify(nb3)) && /per 1K image/.test(nb3.price) &&
    merged.filter((r) => r.id === nb3.id).length === 1 && merged.some((r) => r.provider === 'openrouter') && !merged.some((r) => /hydrogen/.test(r.id)),
  nb3?.price,
);

const unpricedRow = merged.some((r) => /unpriced/.test(r.id ?? ''));
const unpricedRoute = await g({ model: 'google/gemini-unpriced-image-preview' });
check(
  'google: a model not on the price page is neither listed nor routed to Google',
  !unpricedRow && unpricedRoute.isError && /MEDIA_GEN_API_KEY is not set/.test(text(unpricedRoute)),
);

const unpricedForced = await g({ model: 'google/gemini-unpriced-image-preview', provider: 'google-ai-studio' });
check('google: forced onto Google unpriced, even one image asks first', asks(unpricedForced), text(unpricedForced).slice(0, 120));

const noTokens = JSON.parse(text(await g({ prompt: 'notokens' })));
check('google: no image-token breakdown still prices the image as an image', noTokens.cost_usd >= 0.03, String(noTokens.cost_usd));

const made = await g({});
const madeReport = made.isError ? {} : JSON.parse(text(made));
check(
  'google: makes the image, skips thought images, names the provider, estimates the cost',
  madeReport.provider === 'Google AI Studio' && madeReport.files?.length === 1 && typeof madeReport.cost_usd === 'number' && /estimated/.test(madeReport.cost_basis),
  text(made).replace(/\s+/g, ' ').slice(0, 220),
);

const asJpeg = await g({ out_path: path.join(outDir, 'j.jpg') });
const asJpegFile = asJpeg.isError ? '' : JSON.parse(text(asJpeg)).files?.[0] ?? '';
check(
  "google: out_path's extension picks the format (Google defaults to jpeg)",
  /\.png$/.test(madeReport.files?.[0] ?? '') && /\.jpg$/.test(asJpegFile),
  `${madeReport.files?.[0]} ${asJpegFile}`,
);

const viaOpenRouter = await g({ provider: 'openrouter' });
check("google: provider 'openrouter' is honoured", viaOpenRouter.isError && /MEDIA_GEN_API_KEY is not set/.test(text(viaOpenRouter)));

const notOnGoogle = await google.call('generate_image', { model: 'black-forest-labs/flux-3-1-image', prompt: 'x', out_path: out });
check('google: other makers stay on OpenRouter', notOnGoogle.isError && /MEDIA_GEN_API_KEY is not set/.test(text(notOnGoogle)));

const quality = await g({ quality: 'high' });
check('google: an option it lacks is refused, not dropped', quality.isError && /quality is not an option/.test(text(quality)));

const many = await g({ count: 12 });
check('google: 12 images asks first, naming the provider', asks(many) && /Google AI Studio/.test(text(many)) && /US\$0\.\d/.test(text(many)), text(many).slice(0, 120));

const eightK = await g({ count: 5, resolution: '8K' });
check('google: priced by size, so five 8K images ask first', asks(eightK), text(eightK).slice(0, 120));

const quota = await g({ prompt: 'quota' });
check('google: a refusal stays on Google and hides the key', quota.isError && /429/.test(text(quota)) && /Nothing was moved to OpenRouter/.test(text(quota)) && !text(quota).includes('FAKE'));

const refused = await g({ prompt: 'refuse' });
check('google: a prompt it refuses says so', !refused.isError && /No image came back/.test(text(refused)) && /cannot make that/.test(text(refused)));

const withRef = await g({ references: [madeReport.files?.[0] ?? 'missing.png'] });
check('google: a reference image goes as raw base64', !withRef.isError && JSON.parse(text(withRef)).files?.length === 1, text(withRef).slice(0, 120));
google.child.kill();

const refusedKey = start({ MEDIA_GEN_GOOGLE_API_KEY: 'refused' + 'y'.repeat(30) }, ['--import', path.join(root, 'scripts/fake-google.mjs')]);
await refusedKey.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
const badKey = await refusedKey.call('generate_image', { model: 'google/gemini-nano-banana-3', prompt: 'x', out_path: out });
check(
  'google: a refused key is an error that says nothing was spent and points at the key',
  badKey.isError && /nothing was sent or spent/.test(text(badKey)) && /MEDIA_GEN_GOOGLE_API_KEY: the whole key/.test(text(badKey)),
  text(badKey).slice(0, 160),
);
refusedKey.child.kill();

server.kill();
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
