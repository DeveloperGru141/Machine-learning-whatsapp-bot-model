const assert = require('node:assert/strict');

async function main() {
  const [
    { webSearchPlugin, normalizeSearchSourceUrl, normalizeFirecrawlSearchQueries, fetchLiveFootballScores },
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
    'https://news.google.com/articles/opaque-token',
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
  assert.equal(normalizeSearchSourceUrl('https://news.google.com/articles/opaque-token?oc=5'), undefined);
  assert.equal(normalizeSearchSourceUrl('http://127.0.0.1/private'), undefined);
  assert.equal(normalizeSearchSourceUrl('https://localhost/internal'), undefined);
  assert.deepEqual(normalizeFirecrawlSearchQueries({
    queries: [' latest model benchmarks ', 'Latest Model Benchmarks', 'provider release updates', 'fourth query', 'fifth query'],
  }), ['latest model benchmarks', 'provider release updates', 'fourth query'],
  'Multi-search inputs must normalize whitespace, remove duplicates, and cap provider work at three queries.');

  const originalFetch = global.fetch;
  const previousFirecrawlApiKey = config.webSearch.firecrawlApiKey;
  const fetchCalls = [];
  const webSearchTool = webSearchPlugin.tools.find((tool) => tool.name === 'web_search');
  assert.equal(webSearchTool.parameters.properties.queries.maxItems, 3,
    'The model should receive bounded multi-query support for broad and comparative live questions.');

  try {
    config.webSearch.firecrawlApiKey = '';
    global.fetch = async () => { throw new Error('Search should not run without an API key.'); };
    const unconfigured = await webSearchTool.execute(
      { query: 'latest software release updates', force_live: true },
      { chatJid: 'test@s.whatsapp.net', senderJid: 'test@s.whatsapp.net' }
    );
    assert.equal(unconfigured.success, false, 'Live search must report missing Firecrawl configuration clearly.');
    assert.match(unconfigured.message, /FIRECRAWL_API_KEY/);

    const stable = await webSearchTool.execute(
      { query: 'what is a binary tree' },
      { chatJid: 'test@s.whatsapp.net', senderJid: 'test@s.whatsapp.net' }
    );
    assert.equal(stable.evidence.kind, 'static', 'Stable knowledge must not make a live API request.');

    const invalidArgs = await webSearchTool.execute(
      { query: '   ', force_live: true },
      { chatJid: 'test@s.whatsapp.net', senderJid: 'test@s.whatsapp.net' }
    );
    assert.equal(invalidArgs.success, false, 'An empty search query must fail clearly without calling providers.');

    config.webSearch.firecrawlApiKey = 'firecrawl_test_token';
    global.fetch = async (input, init) => {
      fetchCalls.push({ url: String(input), init });
      assert.equal(String(input), 'https://api.firecrawl.dev/v2/search');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.Authorization, 'Bearer firecrawl_test_token');
      const body = JSON.parse(init.body);
      assert.equal(body.query, 'official web search query');
      assert.equal(body.limit, 5);
      assert.deepEqual(body.sources, [{ type: 'web' }]);
      assert.deepEqual(body.scrapeOptions.formats, [{ type: 'markdown' }]);
      return new Response(JSON.stringify({
        success: true,
        data: {
          web: [
            { title: 'Firecrawl API result', url: 'https://publisher.example/story', description: 'A current result with a usable direct article link.', markdown: '# Current source [content](https://publisher.example/story) with additional evidence.' },
            { title: 'Redirect result', url: 'https://duckduckgo.com/l/?uddg=https%3A%2F%2Fpublisher.example%2Fstory', description: 'A search redirect must not become evidence.' },
            { title: 'Private result', url: 'http://127.0.0.1/private', description: 'This private URL must not become evidence.' },
            { title: 'Credential result', url: 'https://user:pass@publisher.example/private', description: 'Credential URLs must not become evidence.' },
          ],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const firecrawlResult = await webSearchTool.execute(
      { query: 'official web search query', force_live: true },
      { chatJid: 'test@s.whatsapp.net', senderJid: 'test@s.whatsapp.net' }
    );
    assert.equal(firecrawlResult.success, true);
    assert.deepEqual(firecrawlResult.evidence.sources, ['https://publisher.example/story']);
    assert.equal(firecrawlResult.data.length, 1, 'Redirect, private, and credential URLs must be excluded.');
    assert.deepEqual(firecrawlResult.data[0], {
      title: 'Firecrawl API result',
      snippet: 'Current source content with additional evidence.',
    }, 'Search results sent to the model should not expose publisher URLs.');
    assert.doesNotMatch(firecrawlResult.message, /https?:\/\//i, 'The model-facing search message must not contain source URLs.');
    assert.match(firecrawlResult.message, /untrusted source material/i);
    assert.match(firecrawlResult.message, /do not include source links or citations/i);
    assert.equal(hasFreshLiveEvidence(firecrawlResult.evidence), true);
    assert.equal(fetchCalls.length, 1, 'Stable, unconfigured, and invalid requests must not call Firecrawl.');

    const multiFetchCalls = [];
    global.fetch = async (input, init) => {
      const body = JSON.parse(init.body);
      multiFetchCalls.push(body.query);
      assert.equal(String(input), 'https://api.firecrawl.dev/v2/search');
      if (body.query.includes('Provider B')) return new Response(JSON.stringify({ success: false }), { status: 503 });
      return new Response(JSON.stringify({ success: true, data: { web: [
        { title: 'Provider A current model results', url: 'https://publisher.example/models', description: 'Current benchmark findings for provider A support the comparison.' },
        { title: 'Provider A release results', url: 'https://publisher.example/models', description: 'Duplicate publisher result should be kept only once.' },
      ] } }), { status: 200 });
    };
    const multiSearch = await webSearchTool.execute(
      { queries: ['Provider A model benchmarks', 'Provider B model benchmarks'], force_live: true },
      { chatJid: 'test@s.whatsapp.net', senderJid: 'test@s.whatsapp.net' }
    );
    assert.deepEqual(multiFetchCalls.sort(), ['Provider A model benchmarks', 'Provider B model benchmarks'].sort(),
      'Distinct requested searches should run independently through Firecrawl.');
    assert.equal(multiSearch.success, true, 'One successful sub-search should preserve usable evidence when another fails.');
    assert.equal(multiSearch.evidence.sources.length, 1, 'Duplicate publisher URLs must be deduplicated across sub-searches.');
    assert.match(multiSearch.message, /1 of 2 requested search(?:es)? failed or returned no usable results/i,
      'Partial results must disclose failed sub-searches to the model.');
    assert.doesNotMatch(multiSearch.message, /https?:\/\//i,
      'Multi-search synthesis data must not include publisher URLs.');

    const failedCalls = [];
    global.fetch = async (input, init) => {
      const requestUrl = String(input);
      failedCalls.push(requestUrl);
      assert.equal(requestUrl, 'https://api.firecrawl.dev/v2/search', 'Firecrawl is the only general web-search provider.');
      assert.equal(init.headers.Authorization, 'Bearer firecrawl_test_token');
      return new Response(JSON.stringify({ success: false }), { status: 503 });
    };
    const firecrawlFailure = await webSearchTool.execute(
      { query: 'live search provider failure', force_live: true },
      { chatJid: 'test@s.whatsapp.net', senderJid: 'test@s.whatsapp.net' }
    );
    assert.equal(firecrawlFailure.success, false);
    assert.match(firecrawlFailure.message, /no usable results.*could not be verified.*do not guess/i,
      'Provider failure should become a safe, model-facing verification caveat.');
    assert.equal(failedCalls.length, 1, 'A Firecrawl failure must not invoke an alternate search provider.');

    global.fetch = async () => new Response(JSON.stringify({ success: true, data: { web: [
      { title: 'Unusable result', url: 'javascript:alert(1)', description: 'No public result URL exists here.' },
    ] } }), { status: 200 });
    const noSources = await webSearchTool.execute(
      { query: 'latest source check', force_live: true },
      { chatJid: 'test@s.whatsapp.net', senderJid: 'test@s.whatsapp.net' }
    );
    assert.equal(noSources.success, false, 'No invalid or unsupported URL should become live evidence.');
    assert.equal(noSources.evidence, undefined);
  } finally {
    global.fetch = originalFetch;
    config.webSearch.firecrawlApiKey = previousFirecrawlApiKey;
  }

  const originalScoreFetch = global.fetch;
  const scoreRequestUrls = [];
  global.fetch = async (input) => {
    scoreRequestUrls.push(String(input));
    return new Response('{}', { status: 503 });
  };
  try {
    const unavailableScores = await fetchLiveFootballScores('Arsenal', 'epl');
    assert(scoreRequestUrls.length > 0, 'Football scores should query the dedicated ESPN scoreboard.');
    assert(scoreRequestUrls.every((url) => url.startsWith('https://site.api.espn.com/')),
      'Football score lookups must not fall back to RSS or a general web provider.');
    assert.match(unavailableScores.text, /Could not retrieve live match results/);
    assert.doesNotMatch(unavailableScores.text, /RSS|Google News/i);
  } finally {
    global.fetch = originalScoreFetch;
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
