// Loaded into the server by scripts/smoke.mjs (node --import) to stand in for Google AI Studio's
// API, so the Google path can be checked without a real key and without spending anything.
// Everything else, Google's price page included, still goes to the real network.
//
// It answers like the Interactions API documented at
// https://aistudio.google.com/api-reference/interactions-api/create-interaction.md
// and refuses, with a 400, any request the server should never send.

const realFetch = globalThis.fetch;
const HOST = 'https://generativelanguage.googleapis.com/';
// A 1×1 transparent PNG.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
// Enough of a JPEG header for the server to tell it from a PNG.
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]).toString('base64');

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refuse = (message) => json(400, { error: { code: 400, status: 'FAKE_REFUSED', message: `fake-google: ${message}` } });

globalThis.fetch = async (input, init = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith(HOST)) return realFetch(input, init);
  const headers = new Headers(init.headers);
  const key = headers.get('x-goog-api-key');
  if (/[?&]key=/.test(url)) return refuse('the key must not be in the URL');
  if (!key) return refuse('no x-goog-api-key header');
  if (key.startsWith('refused')) return json(400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.' } });

  const { pathname } = new URL(url);
  if (pathname === '/v1beta/models' && (init.method ?? 'GET') === 'GET') {
    return json(200, {
      models: [
        { name: 'models/gemini-nano-banana-3', displayName: 'Nano Banana 3' },
        { name: 'models/gemini-3-pro-image', displayName: 'Nano Banana Pro' },
        // Offered to the key but not on the price page: must stay off the list and off Google.
        { name: 'models/gemini-unpriced-image-preview', displayName: 'Unpriced preview' },
        { name: 'models/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen' },
      ],
    });
  }
  if (pathname === '/v1beta/interactions' && init.method === 'POST') {
    if (!headers.get('api-revision')) return refuse('no Api-Revision header');
    const body = JSON.parse(init.body);
    if (body.store !== false) return refuse('store must be false');
    if (body.response_format?.type !== 'image') return refuse('response_format.type must be image');
    if (!Array.isArray(body.input) || body.input[0]?.type !== 'text') return refuse('input must start with the prompt');
    for (const part of body.input.slice(1)) {
      if (part.type !== 'image' || !part.mime_type || !part.data || part.data.startsWith('data:')) return refuse('reference images go as raw base64 with a mime_type');
    }
    const prompt = body.input[0].text;
    if (prompt === 'quota') return json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: `Quota exceeded for key ${key}` } });
    if (prompt === 'refuse') {
      return json(200, { id: 'fake', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'I cannot make that.' }] }], usage: { total_input_tokens: 10, total_output_tokens: 8 } });
    }
    if (prompt === 'notokens') {
      // Usage without the per-modality breakdown: the cost must not fall back to the text rate.
      return json(200, { id: 'fake', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'image', mime_type: 'image/png', data: PNG }] }], usage: { total_input_tokens: 10, total_output_tokens: 1120 } });
    }
    // Like the real API: jpeg unless the request asks for png.
    const png = body.response_format.mime_type === 'image/png';
    const made = png ? { mime_type: 'image/png', data: PNG } : { mime_type: 'image/jpeg', data: JPEG };
    return json(200, {
      id: 'fake',
      status: 'completed',
      steps: [
        { type: 'thought', content: [{ type: 'image', ...made }] },
        { type: 'model_output', content: [{ type: 'image', ...made }] },
      ],
      usage: {
        total_input_tokens: 100,
        total_output_tokens: 1120,
        total_thought_tokens: 200,
        output_tokens_by_modality: [{ modality: 'image', tokens: 1120 }],
      },
    });
  }
  return json(404, { error: { code: 404, status: 'NOT_FOUND', message: `fake-google: nothing at ${init.method ?? 'GET'} ${pathname}` } });
};
