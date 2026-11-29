const assert = require('node:assert/strict');

async function main() {
  const [
    { webSearchPlugin, normalizeSearchSourceUrl },
    { hasFreshLiveEvidence },
    { ImageGenPlugin, imageGenPlugin, requestGeneratedImage },
    { pluginRegistry },
    { config },
  ] = await Promise.all([
    import('../dist/plugins/web-search/search-plugin.js'),
    import('../dist/agent/query-intent.js'),
    import('../dist/plugins/image-gen/image-plugin.js'),
    import('../dist/plugins/registry.js'),
    import('../dist/config/env.js'),
  ]);

  await pluginRegistry.registerPlugin(webSearchPlugin);
  await pluginRegistry.registerPlugin(imageGenPlugin);
  const toolNamesFor = async (message) => (await pluginRegistry.getRelevantToolDefinitions(message, false, 'test@s.whatsapp.net'))
    .map((tool) => tool.function.name);
  assert((await toolNamesFor('generate an image of a watercolor dragon')).includes('generate_image'));
  assert(!(await toolNamesFor('generate a report about the deployment')).includes('generate_image'),
    'Generic generation requests must not be routed to text-to-image.');
  assert(!(await toolNamesFor('what is in this picture?')).includes('generate_image'),
    'Image analysis questions must not be misrouted to image generation.');

  const now = Date.now();
  assert.equal(
    hasFreshLiveEvidence({ kind: 'live', fetchedAt: now, sources: ['https://publisher.example/article'] }, now),
    true,
    'A fresh public publisher URL is live evidence.'
  );
  for (const source of [
    'https://news.google.com/rss/articles/opaque-token',
    'https://duckduckgo.com/l/?uddg=https%3A%2F%2Fpublisher.example%2Farticle',
    'http://127.0.0.1/private',
    'http://localhost/private',
    'https://user:pass@publisher.example/article',
  ]) {
    assert.equal(
      hasFreshLiveEvidence({ kind: 'live', fetchedAt: now, sources: [source] }, now),
      false,
      `An aggregator, private, or credential-bearing URL is not usable live evidence: ${source}`
    );
  }
  assert.equal(normalizeSearchSourceUrl('https://news.google.com/rss/articles/opaque-token?oc=5'), undefined);
  assert.equal(normalizeSearchSourceUrl('http://127.0.0.1/private'), undefined);
  assert.equal(normalizeSearchSourceUrl('https://localhost/internal'), undefined);

  const rss = `<?xml version="1.0"?>
    <rss><channel>
      <item>
        <title>Publisher article from Google News</title>
        <link>https://news.google.com/rss/articles/opaque-first?oc=5</link>
        <pubDate>Wed, 25 Nov 2026 12:00:00 GMT</pubDate>
        <description><![CDATA[A current article about <b>software releases</b> with enough detail.]]></description>
        <source url="https://publisher.example/news">Example Publisher</source>
      </item>
      <item>
        <title>Item without a usable publisher source</title>
        <link>https://news.google.com/rss/articles/opaque-second?oc=5</link>
        <pubDate>Wed, 25 Nov 2026 11:00:00 GMT</pubDate>
        <source url="javascript:alert(1)">Invalid Publisher</source>
      </item>
      <item>
        <title>Direct article link with escaped query</title>
        <link>https://direct.example/story?a=1&amp;b=2</link>
        <pubDate>Wed, 25 Nov 2026 10:00:00 GMT</pubDate>
        <source url="https://direct.example">Direct Publisher</source>
      </item>
    </channel></rss>`;

  const originalFetch = global.fetch;
  const previousBraveApiKey = config.webSearch.braveApiKey;
  const fetchCalls = [];
  global.fetch = async (input) => {
    const url = String(input);
    fetchCalls.push(url);
    if (url.startsWith('https://html.duckduckgo.com/')) {
      return new Response('<html><body>anti-bot challenge</body></html>', { status: 202 });
    }
    if (url.startsWith('https://news.google.com/rss/search?')) {
      return new Response(rss, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
    }
    throw new Error(`Unexpected search request: ${url}`);
  };

  try {
    const webSearchTool = webSearchPlugin.tools.find((tool) => tool.name === 'web_search');
    const searchResult = await webSearchTool.execute(
      { query: 'software release updates', force_live: true },
      { chatJid: 'test@s.whatsapp.net', senderJid: 'test@s.whatsapp.net' }
    );
    assert.equal(searchResult.success, true, 'Search should continue through the RSS fallback after a DDG challenge.');
    assert.deepEqual(
      searchResult.evidence.sources,
      ['https://publisher.example/news', 'https://direct.example/story?a=1&b=2'],
      'Search evidence should use publisher URLs and preserve direct article URLs.'
    );
    assert.doesNotMatch(searchResult.message, /news\.google\.com\/rss\/articles/i);
    assert.match(searchResult.message, /Publisher: Example Publisher\n   Publisher site \(article link unavailable\): https:\/\/publisher\.example\/news/);
    assert.equal(searchResult.data.length, 2, 'Items without a usable source must be dropped.');
    assert.equal(searchResult.data[0].urlKind, 'publisher', 'Opaque Google News tokens must be identified as publisher-homepage fallbacks.');
    assert.equal(searchResult.data[1].urlKind, 'article', 'A direct publisher article link must remain a direct article link.');
    assert.equal(fetchCalls.length, 2, 'The web search should use the DDG attempt and RSS fallback only.');

    const invalidArgs = await webSearchTool.execute(
      { query: '   ', force_live: true },
      { chatJid: 'test@s.whatsapp.net', senderJid: 'test@s.whatsapp.net' }
    );
    assert.equal(invalidArgs.success, false, 'An empty search query must fail clearly without calling providers.');
    assert.equal(fetchCalls.length, 2);

    config.webSearch.braveApiKey = 'brave_test_token';
    global.fetch = async (input, init) => {
      assert.equal(String(input).startsWith('https://api.search.brave.com/res/v1/web/search?'), true);
      assert.equal(init.headers['X-Subscription-Token'], 'brave_test_token');
      return new Response(JSON.stringify({
        web: {
          results: [
            { title: 'Brave API result', url: 'https://brave-publisher.example/story', description: 'A current result with a usable direct article link.' },
            { title: 'Aggregator result', url: 'https://news.google.com/rss/articles/opaque', description: 'This aggregator URL must not become evidence.' },
            { title: 'Private result', url: 'http://127.0.0.1/private', description: 'This private URL must not become evidence.' },
          ],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const braveResult = await webSearchTool.execute(
      { query: 'official web search query', force_live: true },
      { chatJid: 'test@s.whatsapp.net', senderJid: 'test@s.whatsapp.net' }
    );
    assert.equal(braveResult.success, true);
    assert.deepEqual(braveResult.evidence.sources, ['https://brave-publisher.example/story']);
    assert.equal(braveResult.data.length, 1, 'Aggregator and private search results must be excluded.');
    assert.equal(hasFreshLiveEvidence(braveResult.evidence), true);
  } finally {
    global.fetch = originalFetch;
    config.webSearch.braveApiKey = previousBraveApiKey;
  }

  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  let inferenceArgs;
  let inferenceOptions;
  const imageClient = {
    textToImage: async (args, options) => {
      inferenceArgs = args;
      inferenceOptions = options;
      return new Blob([png], { type: 'image/png' });
    },
  };
  const generated = await requestGeneratedImage(imageClient, 'A watercolor dragon', {
    model: 'black-forest-labs/FLUX.1-schnell',
    provider: 'fal-ai',
  });
  assert.deepEqual(generated, png);
  assert.equal(inferenceArgs.model, 'black-forest-labs/FLUX.1-schnell');
  assert.equal(inferenceArgs.provider, 'fal-ai');
  assert.equal(inferenceArgs.inputs, 'A watercolor dragon', "The user's requested style and prompt must be preserved.");
  assert(inferenceOptions.signal instanceof AbortSignal, 'Inference requests must have a timeout signal.');
  assert.equal(inferenceOptions.retry_on_error, false,
    'Disable the SDK unlimited 503 retry loop so provider fallback and timeout handling can run.');
  await assert.rejects(
    requestGeneratedImage({ textToImage: async () => new Blob(['not an image'], { type: 'text/plain' }) }, 'invalid'),
    /invalid image data/i
  );

  await requestGeneratedImage(imageClient, 'A watercolor dragon', {
    model: 'black-forest-labs/FLUX.1-schnell',
    provider: 'auto',
  });
  assert.equal(inferenceArgs.provider, 'auto', 'Automatic provider routing should be supported.');

  const previousToken = config.huggingface.apiKey;
  const previousModel = config.huggingface.model;
  const previousProvider = config.huggingface.provider;
  config.huggingface.apiKey = 'hf_test_token';
  config.huggingface.model = 'black-forest-labs/FLUX.1-schnell';
  config.huggingface.provider = 'fal-ai';
  let factoryToken;
  let sentImage;
  let sentCaption;
  try {
    const imagePlugin = new ImageGenPlugin((token) => {
      factoryToken = token;
      return imageClient;
    });
    const imageTool = imagePlugin.tools[0];
    const sendResult = await imageTool.execute(
      { prompt: 'Watercolor dragon', caption: 'Generated image' },
      {
        sendImage: async (buffer, caption) => {
          sentImage = buffer;
          sentCaption = caption;
          return { key: { id: 'image-message-id' } };
        },
      }
    );
    assert.equal(sendResult.success, true);
    assert.equal(factoryToken, 'hf_test_token');
    assert.deepEqual(sentImage, png);
    assert.equal(sentCaption, 'Generated image');

    const noAck = await imageTool.execute(
      { prompt: 'Watercolor dragon' },
      { sendImage: async () => undefined }
    );
    assert.equal(noAck.success, false, 'The image tool must not claim delivery without a WhatsApp acknowledgement.');

    const providersTried = [];
    const providerFallbackTool = new ImageGenPlugin(() => ({
      textToImage: async (args) => {
        providersTried.push(args.provider);
        if (args.provider === 'fal-ai') {
          const providerUnavailable = new Error('provider temporarily unavailable');
          providerUnavailable.httpResponse = { status: 503 };
          throw providerUnavailable;
        }
        return new Blob([png], { type: 'image/png' });
      },
    })).tools[0];
    const fallbackResult = await providerFallbackTool.execute(
      { prompt: 'A watercolor dragon' },
      { sendImage: async () => ({ key: { id: 'fallback-image-id' } }) }
    );
    assert.equal(fallbackResult.success, true, 'Provider availability failures should retry with automatic routing.');
    assert.deepEqual(providersTried, ['fal-ai', 'auto']);
  } finally {
    config.huggingface.apiKey = previousToken;
    config.huggingface.model = previousModel;
    config.huggingface.provider = previousProvider;
  }

  console.log('✅ Web search source, live evidence, and Hugging Face image-generation regressions passed.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
