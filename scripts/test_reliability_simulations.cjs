const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

function response(content, finishReason = 'stop', toolCalls) {
  return {
    choices: [{
      message: { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
      finish_reason: finishReason,
    }],
  };
}

async function testHarnessContinuations() {
  const [{ AgentHarness, boundToolOutput, extractInlineToolCalls }, { llmClient, groqClients }, { contextManager, truncatePreservingEnds }, { pluginRegistry }, { analyticsEngine }, { db, initDatabase }] = await Promise.all([
    import('../dist/agent/harness.js'),
    import('../dist/agent/llm-client.js'),
    import('../dist/core/context-manager.js'),
    import('../dist/plugins/registry.js'),
    import('../dist/core/analytics.js'),
    import('../dist/memory/db.js'),
  ]);

  const harness = new AgentHarness();
  await initDatabase();
  const wrappedListCall = extractInlineToolCalls(JSON.stringify({
    name: 'tool.exec',
    arguments: {
      tool: 'list_course_pdfs',
      parameters: { course_name: 'UIL IFT 201' },
    },
  }));
  assert.equal(wrappedListCall.toolCalls.length, 1, 'The harness must unwrap nested tool.exec calls emitted by fallback models.');
  assert.equal(wrappedListCall.toolCalls[0].function.name, 'list_course_pdfs');
  assert.deepEqual(JSON.parse(wrappedListCall.toolCalls[0].function.arguments), { course_name: 'UIL IFT 201' });
  const originalChatCompletion = llmClient.chatCompletion;
  const originalBuildContext = contextManager.buildManagedContext;
  const originalRelevantTools = pluginRegistry.getRelevantToolDefinitions;
  const originalResolveAlias = pluginRegistry.resolveAlias;
  const originalExecuteTool = pluginRegistry.executeTool;
  const originalTrackEvent = analyticsEngine.trackEvent;
  const calls = [];
  const replies = [];
  const ownerJid = '2348108574293@s.whatsapp.net';
  await db.prepare('DELETE FROM study_reminder_history WHERE chat_jid = ?').run(ownerJid);
  const context = {
    sock: { user: { id: ownerJid }, sendPresenceUpdate: async () => {} },
    chatJid: ownerJid,
    senderJid: ownerJid,
    senderName: 'Ademola',
    isGroup: false,
    rawMessage: { key: { remoteJid: ownerJid }, message: { conversation: 'Tell me the complete result' } },
    replyText: async (text) => { replies.push(text); return { key: { id: `reply-${replies.length}` } }; },
    sendImage: async () => {},
    sendAudio: async () => {},
    sendVideo: async () => {},
    sendContact: async () => {},
  };

  try {
    contextManager.buildManagedContext = async () => ({
      messages: [
        { role: 'system', content: 'Be accurate and complete.' },
        { role: 'user', content: 'Ademola: Tell me the complete result' },
      ],
      tokenBudgetUsed: 100,
    });
    analyticsEngine.trackEvent = async () => {};
    pluginRegistry.getRelevantToolDefinitions = async () => [];
    pluginRegistry.resolveAlias = (name) => name;
    pluginRegistry.executeTool = async () => ({ success: true, message: 'Simulated tool result' });

    const directResponses = [
      response('The first part of the answer', 'length'),
      response(' and the final detail.', 'stop'),
    ];
    llmClient.chatCompletion = async (params) => {
      calls.push(params);
      const next = directResponses.shift();
      assert(next, 'Direct completion made an unexpected extra model call');
      return next;
    };
    await harness.handleMessage('Tell me the complete result', context);
    assert.strictEqual(replies.pop(), 'The first part of the answer and the final detail.');
    assert(calls.every((call) => call.max_tokens >= 2048), 'Harness must request a useful response budget');
    assert(calls[1].messages.some((message) => message.role === 'assistant' && message.content === 'The first part of the answer'), 'Continuation must include the partial answer');

    calls.length = 0;
    llmClient.chatCompletion = async () => response('Binary search repeatedly halves a sorted search interval.');
    await harness.handleMessage('Explain binary search', context);
    const studyReply = replies.pop();
    assert.match(studyReply, /📚 Study nudge:/, 'A qualifying study answer can receive an occasional reminder.');
    assert.strictEqual((studyReply.match(/Study nudge:/g) || []).length, 1, 'Study answers must not receive duplicate reminders.');

    calls.length = 0;
    llmClient.chatCompletion = async () => response('Sorting is an operation that arranges values according to an order.');
    await harness.handleMessage('Explain sorting algorithms', context);
    const nextStudyReply = replies.pop();
    assert.doesNotMatch(nextStudyReply, /Study nudge:/, 'The harness must not append a nudge to every academic reply.');

    calls.length = 0;
    const courseTopicQuestion = 'We want to study UIL IFT 201 today. What topics are under the course?';
    contextManager.buildManagedContext = async () => ({
      messages: [
        { role: 'system', content: 'Use indexed course sources for course questions.' },
        { role: 'user', content: `Ademola: ${courseTopicQuestion}` },
      ],
      tokenBudgetUsed: 100,
    });
    const availableCourseTools = ['search_course_materials', 'list_course_pdfs']
      .map((name) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }));
    const webSearchTool = { type: 'function', function: { name: 'web_search', parameters: { type: 'object', properties: {} } } };
    pluginRegistry.getRelevantToolDefinitions = async (routingMessage) =>
      String(routingMessage).includes('current latest') ? [webSearchTool] : availableCourseTools;
    llmClient.chatCompletion = async (params) => {
      calls.push(params);
      return response('I will check the indexed IFT 201 course material.');
    };
    await harness.handleMessage(courseTopicQuestion, context);
    const exposedCourseToolNames = (calls[0]?.tools || []).map((tool) => tool.function.name);
    assert(exposedCourseToolNames.includes('search_course_materials'), 'A course-topic question mentioning “today” must keep indexed search exposed.');
    assert(exposedCourseToolNames.includes('list_course_pdfs'), 'A course-topic question must keep the scoped PDF inventory available.');
    assert(!exposedCourseToolNames.includes('web_search'), 'A generic temporal word must not force web-only routing for course questions.');

    calls.length = 0;
    const dispatchedCourseListArgs = [];
    const wrappedListResponses = [
      response(JSON.stringify({
        name: 'tool.exec',
        arguments: { tool: 'list_course_pdfs', parameters: { course_name: 'UIL IFT 201' } },
      })),
      response('The indexed course PDFs are listed here.'),
    ];
    pluginRegistry.executeTool = async (name, args) => {
      assert.equal(name, 'list_course_pdfs');
      dispatchedCourseListArgs.push(args);
      return { success: true, message: 'Indexed PDFs matching "UIL IFT 201" (1): Lecture 01.pdf' };
    };
    llmClient.chatCompletion = async (params) => {
      calls.push(params);
      const next = wrappedListResponses.shift();
      assert(next, 'Wrapped course listing should synthesize exactly one final answer.');
      return next;
    };
    await harness.handleMessage(courseTopicQuestion, context);
    assert.equal(dispatchedCourseListArgs.length, 1, 'An exposed wrapped list request must execute.');
    assert.deepEqual(dispatchedCourseListArgs[0], { course_name: 'UIL IFT 201' });
    assert.match(replies.pop(), /indexed course PDFs/i);

    calls.length = 0;
    const currentNewsQuestion = 'Compare the latest AI model benchmark results.';
    contextManager.buildManagedContext = async () => ({
      messages: [
        { role: 'system', content: 'Use live search for current AI benchmark results.' },
        { role: 'user', content: `Ademola: ${currentNewsQuestion}` },
      ],
      tokenBudgetUsed: 100,
    });
    pluginRegistry.getRelevantToolDefinitions = async (routingMessage) =>
      String(routingMessage).includes('current latest') ? [webSearchTool] : [];
    const liveSearchResponses = [
      response(null, 'tool_calls', [{ id: 'call-web-search', type: 'function', function: { name: 'web_search', arguments: '{"query":"latest AI model benchmark results"}' } }]),
      response('Here are the verified current AI model benchmark results.'),
    ];
    pluginRegistry.executeTool = async (name) => {
      assert.equal(name, 'web_search', 'The current-information request should execute the live search tool.');
      return { success: true, message: 'Fresh result summary', evidence: { kind: 'live', fetchedAt: Date.now(), sources: ['https://news.example.com/latest'] } };
    };
    llmClient.chatCompletion = async (params) => {
      calls.push(params);
      const next = liveSearchResponses.shift();
      assert(next, 'Live web search should call the model for the search and synthesis only.');
      return next;
    };
    await harness.handleMessage(currentNewsQuestion, context);
    assert.deepEqual((calls[0]?.tools || []).map((tool) => tool.function.name), ['web_search'],
      'The harness must expose web_search to the model for an explicit current-news question.');
    assert.equal(calls[0]?.tool_choice, 'required', 'The harness should require the current lookup for live facts.');
    assert.match(replies.pop(), /verified current AI model benchmark results/i);

    calls.length = 0;
    const explicitDrillRequest = 'Drill me on UIL IFT 201';
    contextManager.buildManagedContext = async () => ({
      messages: [
        { role: 'system', content: 'One drill question only.' },
        { role: 'user', content: `Ademola: ${explicitDrillRequest}` },
      ],
      tokenBudgetUsed: 100,
    });
    const courseDrillTool = { type: 'function', function: { name: 'start_course_drill', parameters: { type: 'object', properties: {} } } };
    pluginRegistry.getRelevantToolDefinitions = async () => [courseDrillTool];
    let drillCalls = 0;
    pluginRegistry.executeTool = async (name) => {
      assert.equal(name, 'start_course_drill');
      drillCalls += 1;
      return { success: true, message: 'Ask one course question.', data: 'Excerpt supporting one question.' };
    };
    const drillResponses = [
      response(null, 'tool_calls', [
        { id: 'call-drill-one', type: 'function', function: { name: 'start_course_drill', arguments: '{"course_or_pdf":"IFT 201"}' } },
        { id: 'call-drill-two', type: 'function', function: { name: 'start_course_drill', arguments: '{"course_or_pdf":"IFT 201 startups"}' } },
      ]),
      response('One question from the course material?'),
    ];
    llmClient.chatCompletion = async (params) => {
      calls.push(params);
      const next = drillResponses.shift();
      assert(next, 'Explicit drill should use one tool call batch and one final answer.');
      return next;
    };
    await harness.handleMessage(explicitDrillRequest, context);
    assert.equal(drillCalls, 1, 'Even if the model requests multiple drill calls, only one question may start per user message.');
    assert.match(replies.pop(), /one question/i);

    calls.length = 0;
    pluginRegistry.getRelevantToolDefinitions = async () => [{ function: { name: 'simulated_tool', parameters: { type: 'object', properties: {} } } }];
    const toolResponses = [
      response(null, 'tool_calls', [{ id: 'call-1', type: 'function', function: { name: 'simulated_tool', arguments: '{}' } }]),
      response('The summary starts here', 'length'),
      response('The summary starts here and preserves the final requested detail.', 'stop'),
    ];
    let executions = 0;
    pluginRegistry.executeTool = async () => { executions++; return { success: true, message: 'Full simulated result with all fields.' }; };
    llmClient.chatCompletion = async (params) => {
      calls.push(params);
      const next = toolResponses.shift();
      assert(next, 'Tool synthesis made an unexpected extra model call');
      return next;
    };
    await harness.handleMessage('Summarize the tool result completely', context);
    assert.strictEqual(executions, 1, 'Continuation must not rerun the side-effecting tool');
    assert.strictEqual(replies.pop(), 'The summary starts here and preserves the final requested detail.');
    assert(calls[1].messages[0].content.includes('Preserve all material facts'), 'Synthesis must prioritize completeness');

    calls.length = 0;
    replies.length = 0;
    llmClient.chatCompletion = async (params) => {
      calls.push(params);
      return response(null, 'tool_calls', [{
        id: 'call-failed-tool',
        type: 'function',
        function: { name: 'simulated_tool', arguments: '{}' },
      }]);
    };
    pluginRegistry.executeTool = async () => ({
      success: false,
      message: 'SQLITE_ERROR: API_KEY=private-value; internal failure details',
      data: { stack: 'must not be surfaced' },
    });
    await harness.handleMessage('Run the simulated action', context);
    assert.strictEqual(calls.length, 1, 'A failed tool must not be sent to an LLM for error interpretation.');
    assert.strictEqual(replies.pop(), "Sorry, I couldn't complete that just now. Please try again shortly.");

    calls.length = 0;
    replies.length = 0;
    pluginRegistry.getRelevantToolDefinitions = async () => [];
    llmClient.chatCompletion = async () => {
      calls.push('initial');
      return response(null, 'tool_calls', [{
        id: 'call-blocked-course-tool',
        type: 'function',
        function: { name: 'list_course_pdfs', arguments: '{"course_or_folder":"IFT 201"}' },
      }]);
    };
    await harness.handleMessage('Check the IFT 201 folder for PDFs', context);
    assert.equal(calls.length, 1, 'A blocked course lookup must not go back to the model to invent a result.');
    assert.match(replies.pop(), /haven’t checked its contents/i,
      'The bot must say a blocked folder lookup did not run instead of claiming it inspected the folder.');

    const bounded = boundToolOutput(`HEAD${'x'.repeat(100)}TAIL`, 80);
    assert(bounded.includes('HEAD') && bounded.includes('TAIL'), 'Long tool results should retain both beginning and ending');
    assert(bounded.includes('middle of tool result omitted'), 'Clipped tool results must disclose omitted content');

    const oldContext = truncatePreservingEnds(`HEAD${'x'.repeat(100)}TAIL`, 100);
    assert(oldContext.includes('HEAD') && oldContext.includes('TAIL'), 'Long history entries should retain both beginning and ending');
    assert(oldContext.includes('…'), 'Truncated history must disclose omitted content');

    const originalGroqCreate = groqClients[0].chat.completions.create;
    let capturedPayload;
    groqClients[0].chat.completions.create = async (payload) => {
      capturedPayload = payload;
      return { choices: [{ message: { role: 'assistant', content: 'OSS fallback response.' }, finish_reason: 'stop' }] };
    };
    try {
      await llmClient.callGroqInternal({
        messages: [{ role: 'user', content: 'Simulate a long answer.' }],
        model: 'openai/gpt-oss-120b',
        max_tokens: 2048,
      });
      assert.strictEqual(capturedPayload.max_completion_tokens, 2048, 'OSS fallback must not reintroduce the old 600-token cap');
    } finally {
      groqClients[0].chat.completions.create = originalGroqCreate;
    }
  } finally {
    llmClient.chatCompletion = originalChatCompletion;
    contextManager.buildManagedContext = originalBuildContext;
    pluginRegistry.getRelevantToolDefinitions = originalRelevantTools;
    pluginRegistry.resolveAlias = originalResolveAlias;
    pluginRegistry.executeTool = originalExecuteTool;
    analyticsEngine.trackEvent = originalTrackEvent;
  }
  console.log('✅ Harness: complete continuations, one-shot tool execution, safe failures, explicit result clipping');
}

async function testSessionPersistence() {
  const [{ whatsAppClient, attachSessionKeyBackupHook }, { config }, { saveSessionBundleToDb, getSessionBundleFromDb, db }] = await Promise.all([
    import('../dist/core/client.js'),
    import('../dist/config/env.js'),
    import('../dist/memory/db.js'),
  ]);
  const tempSessions = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-session-sim-'));
  const originalSessionsPath = config.paths.sessions;
  const originalTursoUrl = config.turso.databaseUrl;
  const originalTursoToken = config.turso.authToken;
  const originalPrepare = db.prepare;
  const originalSetTimeout = global.setTimeout;
  const originalFetch = global.fetch;
  const originalRenderApiKey = process.env.RENDER_API_KEY;
  const originalRenderServiceId = process.env.RENDER_SERVICE_ID;
  const previousBundle = await getSessionBundleFromDb();
  const makeBundle = (marker) => zlib.gzipSync(Buffer.from(JSON.stringify({
    'creds.json': JSON.stringify({ registered: true, me: { id: `2347058967815:${marker}@s.whatsapp.net` } }),
    'session-1.json': JSON.stringify({ marker }),
    [`test-${marker}.json`]: JSON.stringify({ marker }),
  }))).toString('base64');

  try {
    let registeredForKeyWrites = true;
    let keyBackupRequests = 0;
    const pendingKeyWrites = new Set();
    const keyStore = { set: async () => {} };
    attachSessionKeyBackupHook(
      keyStore,
      () => registeredForKeyWrites,
      () => { keyBackupRequests++; },
      (write) => pendingKeyWrites.add(write),
      (write) => pendingKeyWrites.delete(write)
    );
    await keyStore.set({ session: { peer: { key: 'latest-ratchet' } } });
    assert.equal(keyBackupRequests, 1, 'Every persisted auth key category, including session ratchets, must queue a backup.');
    assert.equal(pendingKeyWrites.size, 0, 'Completed key writes must be removed from the shutdown wait set.');
    await keyStore.set({});
    assert.equal(keyBackupRequests, 1, 'Empty key updates must not queue a backup.');
    registeredForKeyWrites = false;
    await keyStore.set({ 'pre-key': { peer: { key: 'unlinked' } } });
    assert.equal(keyBackupRequests, 1, 'Unlinked pairing state must not replace a registered-session backup.');

    assert.strictEqual(await saveSessionBundleToDb(''), false, 'Empty session bundles must not be reported as saved');
    db.prepare = () => { throw new Error('simulated database write failure'); };
    assert.strictEqual(await saveSessionBundleToDb(makeBundle('failure')), false, 'Database write errors must be observable');
    db.prepare = originalPrepare;

    config.turso.databaseUrl = 'libsql://simulation.invalid';
    config.turso.authToken = 'simulation-token';
    config.paths.sessions = tempSessions;
    fs.writeFileSync(path.join(tempSessions, 'creds.json'), JSON.stringify({
      registered: true,
      me: { id: '2347058967815:simulated@s.whatsapp.net' },
    }));
    fs.writeFileSync(path.join(tempSessions, 'session-1.json'), JSON.stringify({ key: 'ratchet-state' }));
    fs.writeFileSync(
      path.join(tempSessions, 'session-large.json'),
      JSON.stringify({ ratchetPayload: crypto.randomBytes(1_400_000).toString('base64') })
    );

    whatsAppClient.sessionBundleInvalidated = false;
    whatsAppClient.authenticatedSocketOpen = true;
    whatsAppClient.pendingSessionRepairFinalization = false;
    whatsAppClient.lastBackupHash = '';
    whatsAppClient.lastBackupAt = 0;
    await whatsAppClient.autoBackupSessionToRender();

    const savedBundle = await getSessionBundleFromDb();
    assert(savedBundle, 'Authenticated credentials should be saved to the database');
    assert(savedBundle.length > 1_500_000, 'Bundles larger than the old Render-sized cap must still persist to Turso');
    const files = JSON.parse(zlib.gunzipSync(Buffer.from(savedBundle, 'base64')).toString('utf8'));
    assert.strictEqual(JSON.parse(files['creds.json']).registered, true);
    assert(files['session-1.json'], 'Signal session ratchet files must remain in the bundle');
    assert(files['session-large.json'], 'Large Signal ratchet data must remain in the durable bundle');
    assert(whatsAppClient.lastBackupHash, 'Successful durable backup should advance its checkpoint');

    // The DB must win over a valid but stale deploy-time environment bundle.
    process.env.SESSION_BUNDLE_BASE64 = makeBundle('stale');
    const restored = await whatsAppClient.fetchLatestSessionBundle();
    assert.strictEqual(restored, savedBundle, 'Configured Turso session must take precedence over environment snapshots');
    delete process.env.SESSION_BUNDLE_BASE64;

    // A failed Turso write must keep the checkpoint unchanged, retry later,
    // and avoid a Render env-var write that could trigger a deployment.
    let retryDelay = 0;
    const renderRequests = [];
    process.env.RENDER_API_KEY = 'simulation-render-key';
    process.env.RENDER_SERVICE_ID = 'srv-simulation';
    global.fetch = async (url) => { renderRequests.push(String(url)); throw new Error('Render API should not be called in Turso mode'); };
    global.setTimeout = (_callback, delay) => { retryDelay = delay; return { unref() {} }; };
    db.prepare = () => { throw new Error('simulated transient Turso write failure'); };
    whatsAppClient.lastBackupHash = '';
    whatsAppClient.lastBackupAt = 0;
    await whatsAppClient.autoBackupSessionToRender();
    assert.strictEqual(whatsAppClient.lastBackupHash, '', 'Failed Turso writes must not advance the durable backup checkpoint');
    assert(retryDelay >= 30_000, 'Failed backup should schedule a delayed retry');
    assert.strictEqual(renderRequests.length, 0, 'Turso failures must not mutate Render env vars');
    global.setTimeout = originalSetTimeout;
    global.fetch = originalFetch;
    db.prepare = originalPrepare;

    // Shutdown must bypass the normal backup cooldown and persist the latest files.
    whatsAppClient.lastBackupHash = '';
    whatsAppClient.lastBackupAt = Date.now();
    await whatsAppClient.flushSessionBeforeShutdown();
    const shutdownBundle = await getSessionBundleFromDb();
    assert(shutdownBundle, 'Graceful shutdown must flush the authenticated session to durable storage.');
    assert(whatsAppClient.lastBackupHash, 'A successful shutdown flush must update the durable checkpoint.');
    console.log('✅ Session persistence: all key writes queue backups, shutdown flushes latest state, and Turso outranks stale deploy snapshots');
  } finally {
    global.setTimeout = originalSetTimeout;
    global.fetch = originalFetch;
    db.prepare = originalPrepare;
    config.paths.sessions = originalSessionsPath;
    config.turso.databaseUrl = originalTursoUrl;
    config.turso.authToken = originalTursoToken;
    if (originalRenderApiKey === undefined) delete process.env.RENDER_API_KEY;
    else process.env.RENDER_API_KEY = originalRenderApiKey;
    if (originalRenderServiceId === undefined) delete process.env.RENDER_SERVICE_ID;
    else process.env.RENDER_SERVICE_ID = originalRenderServiceId;
    if (previousBundle) await saveSessionBundleToDb(previousBundle);
    else await db.prepare("DELETE FROM whatsapp_session_store WHERE id = 'session_bundle'").run();
    fs.rmSync(tempSessions, { recursive: true, force: true });
  }
}

async function main() {
  await testHarnessContinuations();
  await testSessionPersistence();
  console.log('🎉 Reliability simulations passed.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
