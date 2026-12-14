const assert = require('node:assert/strict');

async function main() {
  const [
    { initDatabase, db, upsertKnownGroup, findKnownGroup, reserveOutboundContent, markOutboundContentSent },
    { normalizeSearchSourceUrl, parseFirecrawlSearchResults, webSearchPlugin },
    { stickerEngine },
    { stickerPlugin },
    { pluginRegistry },
    { contactPlugin },
    { groupAdminPlugin },
    { chatLogger },
    { config },
    { formatToolResultForSynthesis },
    { AntiSpamFilter },
  ] = await Promise.all([
    import('../dist/memory/db.js'),
    import('../dist/plugins/web-search/search-plugin.js'),
    import('../dist/plugins/stickers/sticker-engine.js'),
    import('../dist/plugins/stickers/sticker-plugin.js'),
    import('../dist/plugins/registry.js'),
    import('../dist/plugins/contact/contact-plugin.js'),
    import('../dist/plugins/group-admin/admin-plugin.js'),
    import('../dist/memory/chat-logger.js'),
    import('../dist/config/env.js'),
    import('../dist/agent/harness.js'),
    import('../dist/core/anti-spam.js'),
  ]);
  const { getCurrentEvidenceContext, isDirectContactSendRequest, isExplicitWebLookupRequest, requiresCurrentWebEvidence } = await import('../dist/agent/query-intent.js');
  const { isReminderOptOutRequest, isStudyReminderContent } = await import('../dist/agent/reminder-intent.js');
  const { disableChatReminders, enableChatReminders, areChatRemindersDisabled, insertScheduledTask } = await import('../dist/plugins/scheduler/scheduler-db.js');
  const { contactService } = await import('../dist/memory/contact-service.js');

  await initDatabase();
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const safeSuffix = Math.random().toString(36).slice(2, 11);

  // Passive group spam warnings belong only in groups where the bot is an admin.
  const antiSpam = new AntiSpamFilter();
  const spamChat = `spam-test-${suffix}@g.us`;
  const spamSender = `234900${Date.now()}@s.whatsapp.net`;
  let spamWarnings = 0;
  const nonAdminSock = {
    user: { id: '2347000000000@s.whatsapp.net' },
    groupMetadata: async () => ({ participants: [{ id: '2347000000000@s.whatsapp.net', admin: null }] }),
    sendMessage: async () => { spamWarnings++; },
  };
  let spamResult;
  for (let i = 0; i < 6; i++) {
    spamResult = await antiSpam.checkMessage(spamSender, spamChat, 'repeated spam message', nonAdminSock, {});
  }
  assert.deepEqual(spamResult, { isSpam: false, action: 'none' });
  assert.equal(spamWarnings, 0, 'The bot must not post spam warnings or moderate groups where it is not an admin.');

  const adminSpamSender = `234901${Date.now()}@s.whatsapp.net`;
  const adminSock = {
    ...nonAdminSock,
    groupMetadata: async () => ({ participants: [
      { id: '2347000000000@s.whatsapp.net', admin: 'admin' },
      { id: adminSpamSender, admin: null },
    ] }),
  };
  for (let i = 0; i < 5; i++) {
    spamResult = await antiSpam.checkMessage(adminSpamSender, spamChat, 'repeated spam message', adminSock, {});
  }
  assert.equal(spamResult.isSpam, true);
  assert.equal(spamWarnings, 1, 'Configured spam moderation should continue in groups where the bot is an admin.');
  antiSpam.stop();

  // Search results must contain direct publisher URLs; search-engine redirects
  // and non-HTTP links are not accepted as evidence.
  const redirect = normalizeSearchSourceUrl('https://duckduckgo.com/l/?uddg=https%3A%2F%2Fpublisher.example%2Fstory%3Fa%3D1%26b%3D2');
  assert.equal(redirect, undefined);
  assert.equal(normalizeSearchSourceUrl('javascript:alert(1)'), undefined);
  assert.equal(normalizeSearchSourceUrl('https://duckduckgo.com/l/?uddg='), undefined);
  assert.equal(normalizeSearchSourceUrl('https://user:pass@publisher.example/story'), undefined);

  const results = parseFirecrawlSearchResults({ data: { web: [
    { title: 'Alpha publisher story', url: 'https://alpha.example/one', description: 'Alpha snippet belongs only to the first publisher result.' },
    { title: 'Beta publisher story', url: 'https://beta.example/two', description: 'Beta snippet belongs only to the second publisher result.' },
    { title: 'Relative link must be excluded', url: '/relative/path', description: 'This has no direct absolute URL and should be dropped.' },
  ] } });
  assert.deepEqual(results.map((row) => row.url), ['https://alpha.example/one', 'https://beta.example/two']);
  assert.match(results[0].snippet, /^Alpha snippet/);
  assert.match(results[1].snippet, /^Beta snippet/);

  // Sticker emoji cues and deployment-relative asset lookup must both work.
  assert.equal(stickerEngine.detectVibeFromText('😂').vibe, 'humor');
  const stickerMatch = stickerEngine.getMatchingSticker('😂');
  assert.ok(stickerMatch, 'Sticker engine should return an indexed sticker.');
  assert.ok(require('node:fs').existsSync(stickerMatch.absolutePath), 'Sticker path should resolve from the compiled module location.');
  let stickerDispatches = 0;
  const stickerTool = stickerPlugin.tools.find((tool) => tool.name === 'send_contextual_sticker');
  const stickerResult = await stickerTool.execute({}, {
    chatJid: `sticker-test-${suffix}@s.whatsapp.net`,
    senderJid: '2347058967815@s.whatsapp.net',
    senderName: 'Owner',
    isGroup: false,
    rawMessage: { message: { conversation: '😂' } },
    sock: {},
    sendSticker: async () => { stickerDispatches++; return { key: { id: `sticker-${suffix}` } }; },
  });
  assert.equal(stickerResult.success, true);
  assert.equal(stickerDispatches, 1);
  const noAckStickerResult = await stickerTool.execute({}, {
    chatJid: `sticker-no-ack-${suffix}@s.whatsapp.net`,
    senderJid: '2347058967815@s.whatsapp.net',
    senderName: 'Owner',
    isGroup: false,
    rawMessage: { message: { conversation: '😂' } },
    sock: {},
    sendSticker: async () => undefined,
  });
  assert.equal(noAckStickerResult.success, false, 'Sticker call must not report success without a WhatsApp message ID.');

  // Group names must resolve exactly or uniquely; stale admin state must be refreshable.
  const groupA = `120363${Date.now()}01@g.us`;
  const groupB = `120363${Date.now()}02@g.us`;
  const subjectA = `Integrity Widget Alpha ${suffix}`;
  const subjectB = `Integrity Widget Beta ${suffix}`;
  await upsertKnownGroup(groupA, subjectA, 12, true);
  await upsertKnownGroup(groupB, subjectB, 18, false);
  assert.equal(await findKnownGroup('Integrity Widget'), null, 'Ambiguous group fragment must not select one group arbitrarily.');
  assert.equal((await findKnownGroup(subjectA)).group_jid, groupA);
  await upsertKnownGroup(groupA, subjectA, 12);
  assert.equal(Number((await findKnownGroup(groupA)).is_admin), 1, 'Metadata refresh without admin state must preserve known admin state.');
  await upsertKnownGroup(groupA, subjectA, 12, false);
  assert.equal(Number((await findKnownGroup(groupA)).is_admin), 0, 'A current non-admin status must clear stale admin state.');
  const groupResolver = await groupAdminPlugin.resolveTargetGroup({
    groupFetchAllParticipating: async () => ({
      [groupA]: { subject: subjectA },
      [groupB]: { subject: subjectB },
    }),
  }, 'Integrity Widget');
  assert.equal(groupResolver, null, 'Live ambiguous group names must not resolve to the first matching group.');

  // Upgrade-time history backfill must preserve the prior no-repeat boundary.
  const legacyStatusQuote = `Historic status quote ${safeSuffix}`;
  const legacyGroupQuote = `Historic group quote ${safeSuffix}`;
  await chatLogger.logOutboundMessage('status@broadcast', `[Status: Motivation] 🌅 *MORNING MOTIVATION*\n\n> "${legacyStatusQuote}"\n— *Quotes📖*`);
  await chatLogger.logOutboundMessage(groupA, `🌅 *GOOD MORNING*\n📜 *Words of the Day:*\n> "${legacyGroupQuote}"\n— Forgelabs Assistant`);
  await db.prepare("DELETE FROM bot_settings WHERE key = 'outbound_content_history_backfill_v1'").run();
  await initDatabase();
  assert.equal(await reserveOutboundContent('status@broadcast', legacyStatusQuote, 'whatsapp_status'), false, 'A prior logged status quote must not be posted again after the upgrade.');
  assert.equal(await reserveOutboundContent(groupA, legacyGroupQuote, 'group_motivation'), false, 'A prior group motivation quote must not be repeated after the upgrade.');

  // Outbound reservations are atomic and apply to every path using the same target/content.
  const groupQuote = `Unique motivation quote ${suffix}`;
  const reservations = await Promise.all([
    reserveOutboundContent(groupA, groupQuote, 'group_motivation'),
    reserveOutboundContent(groupA, groupQuote, 'group_motivation'),
  ]);
  assert.equal(reservations.filter(Boolean).length, 1, 'Overlapping quote sends must reserve content only once.');
  await markOutboundContentSent(groupA, groupQuote);
  const quoteRow = await db.prepare('SELECT status FROM outbound_content_history WHERE target_chat = ?').get(groupA);
  assert.equal(quoteRow.status, 'sent');

  // Status posts share one durable at-most-once gate, including direct scheduler callers.
  const { sendStatusOnce } = await import('../dist/plugins/scheduler/scheduler-plugin.js');
  let statusDispatches = 0;
  const statusText = `Status dedupe regression ${suffix}`;
  const mockSocket = {
    sendMessage: async () => ({ key: { id: `status-${++statusDispatches}` } }),
  };
  const firstStatus = await sendStatusOnce(mockSocket, { text: statusText }, {}, [], statusText, statusText);
  const duplicateStatus = await sendStatusOnce(mockSocket, { text: statusText }, {}, [], statusText, statusText);
  assert.equal(firstStatus, true);
  assert.equal(duplicateStatus, false);
  assert.equal(statusDispatches, 1, 'Repeated status payload must be sent once.');

  // Tool routing must distinguish direct sends, group sends, lookups, and bare confirmations.
  await pluginRegistry.registerPlugin(webSearchPlugin);
  await pluginRegistry.registerPlugin(contactPlugin);
  await pluginRegistry.registerPlugin(groupAdminPlugin);
  await pluginRegistry.registerPlugin({
    name: 'IntegrityBroadcastStub',
    version: '1.0.0',
    description: 'Routing fixture',
    tools: [{
      name: 'broadcast_group_motivation',
      description: 'Routing fixture',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ success: true }),
    }],
  });
  const chatJid = `routing-test-${suffix}@s.whatsapp.net`;
  assert.equal(requiresCurrentWebEvidence('Who is William Shakespeare?'), false, 'Stable biographical knowledge should stay with the model.');
  assert.equal(requiresCurrentWebEvidence('Explain price elasticity.'), false, 'A stable explanation containing “price” should not trigger live search.');
  assert.equal(requiresCurrentWebEvidence('What is the latest price of Bitcoin?'), true, 'A volatile current price requires live evidence.');
  assert.equal(requiresCurrentWebEvidence('Me wey never chop today.'), false, 'A casual statement with a time word must not trigger web search.');
  assert.equal(requiresCurrentWebEvidence('That match today was a good one.'), false, 'A conversational comment about a live topic must not trigger web search.');
  assert.equal(requiresCurrentWebEvidence('Who won the match today?'), true, 'A current sports result question needs live evidence.');
  assert.equal(requiresCurrentWebEvidence('What is the weather in Lagos right now?'), true, 'A current weather question needs live evidence.');
  assert.equal(requiresCurrentWebEvidence('Can you tell me the latest news in technology?'), true, 'A polite current-news request needs live evidence.');
  assert.equal(requiresCurrentWebEvidence('Compare the latest AI model benchmark results.'), true,
    'Current AI benchmark comparisons must route to live evidence.');
  assert.equal(requiresCurrentWebEvidence('Search for the latest AI model benchmarks from Anthropic and Google.'), true,
    'Search wording with current model evidence must expose live lookup.');
  assert.equal(requiresCurrentWebEvidence("What's new with Anthropic model releases?"), true,
    'New release questions should route to current web evidence.');
  assert.equal(requiresCurrentWebEvidence('What are the latest WhatsApp Web releases and connection changes?'), true,
    'Current release questions must route to live evidence across subjects.');
  assert.equal(requiresCurrentWebEvidence('Find current product availability in Lagos.'), true,
    'Current availability questions must route to live evidence.');
  assert.equal(requiresCurrentWebEvidence('Tell me about AI model benchmarks.'), false,
    'Stable background questions must not trigger Firecrawl just because they mention benchmarks.');
  assert.equal(requiresCurrentWebEvidence('Which AI model currently leads the benchmark leaderboard?'), true,
    'Current model leaderboard questions must route to live evidence.');
  assert.equal(requiresCurrentWebEvidence('Search the web for the official documentation.'), true, 'An explicit online lookup should use web search.');
  assert.equal(requiresCurrentWebEvidence('Do not perform a live web search for everything.'), false, 'A correction against broad searching must not trigger a web lookup.');
  assert.equal(isExplicitWebLookupRequest('Stop performing a live web search for everything.'), false, 'A request to stop web searches must not count as an explicit search request.');
  assert.equal(requiresCurrentWebEvidence('Search for everything.'), false, 'The generic word “search” without an external-web target must not force web search.');
  assert.equal(requiresCurrentWebEvidence('Ode.'), false, 'Casual chat must not trigger web search.');
  assert.equal(getCurrentEvidenceContext('Me wey never chop today.', ['What is the latest price of Bitcoin?']).required, false,
    'A casual message containing “today” must not inherit a previous live lookup.');
  assert.equal(getCurrentEvidenceContext('Ode.', ['The indexed course bundle', 'Stop performing a live web search for everything.']).required, false,
    'Casual chat after a search correction must not inherit live lookup intent.');
  assert.equal(getCurrentEvidenceContext('Fuck off.', ['What is the latest price of Bitcoin?']).required, false,
    'An unrelated casual message must not inherit an earlier volatile-question search.');
  assert.equal(getCurrentEvidenceContext('and Ronaldo?', ['How many goals did Messi score this season?']).required, true,
    'An explicit short entity follow-up must retain the live lookup context.');
  assert.equal(requiresCurrentWebEvidence('Search my contacts for Alex.'), false, 'An internal contact search must not route to the web.');
  assert.equal(isDirectContactSendRequest('IFT 211 pdf send it to me'), false,
    'A course PDF request ending in “send it to me” is not a contact dispatch.');
  assert.equal(isDirectContactSendRequest('Send me IFT 211 PDF'), false,
    'A PDF request addressed to the bot owner is not a contact dispatch.');
  assert.equal(isDirectContactSendRequest('Send Alex a message saying I am running late'), true,
    'A named-recipient message remains a contact dispatch.');
  const namesFor = async (message) => (await pluginRegistry.getRelevantToolDefinitions(message, false, chatJid))
    .map((tool) => tool.function.name);
  assert.equal(isReminderOptOutRequest("Don't remind me about it again"), true,
    'A direct request to stop reminders must be recognized before the LLM runs.');
  assert.equal(isReminderOptOutRequest('No, remind me tomorrow'), false,
    'A negative word elsewhere must not swallow a new reminder request.');
  assert.equal(isReminderOptOutRequest('No dey remind me again'), true,
    'Common Pidgin opt-out wording must also stop reminders.');
  assert.equal(isStudyReminderContent('Give 15 minutes to IFT 211 notes'), true,
    'Course note reminders must be blocked.');
  assert.equal(isStudyReminderContent('Pick up the groceries'), false,
    'Ordinary user-requested reminders remain available.');
  await pluginRegistry.registerPlugin({
    name: `ReminderOptOutFixture-${suffix}`,
    version: '1.0.0',
    description: 'Reminder routing fixture',
    tools: [{
      name: 'stop_chat_reminders',
      description: 'Stops reminders for the current chat.',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ success: true }),
    }],
  });
  const optOutTools = await namesFor("Don't remind me about it again");
  assert(optOutTools.includes('stop_chat_reminders'));
  assert(!optOutTools.includes('set_reminder'), 'An opt-out request must not be routed as a new reminder.');

  const optOutChat = `reminder-optout-${suffix}@s.whatsapp.net`;
  const optOutSender = `234700${Date.now()}@s.whatsapp.net`;
  const taskId = await insertScheduledTask(optOutChat, optOutSender, 'Old personal reminder', Date.now() + 60_000);
  await disableChatReminders(optOutChat);
  assert.equal(await areChatRemindersDisabled(optOutChat), true, 'Reminder opt-out must persist by chat.');
  assert.equal((await db.prepare('SELECT status FROM scheduled_tasks WHERE id = ?').get(taskId)).status, 'cancelled',
    'Opt-out must cancel reminders already waiting in the scheduler.');
  await enableChatReminders(optOutChat);
  assert.equal(await areChatRemindersDisabled(optOutChat), false, 'A later explicit reminder request can opt back in.');
  assert(!(await namesFor('Don’t be stupid, stop performing a live web search for everything.')).includes('web_search'),
    'A correction against over-searching must leave the web tool unavailable.');
  assert(!(await namesFor('Ode.')).includes('web_search'), 'Casual chat must not expose live web search.');
  assert(!(await namesFor('Me wey never chop today.')).includes('web_search'), 'A time reference in casual chat must not expose live web search.');
  assert(!(await namesFor('That match today was a good one.')).includes('web_search'), 'A casual comment about a match must not expose live web search.');
  assert((await namesFor('Who won the match today?')).includes('web_search'), 'A live result question must expose live web search.');
  assert((await namesFor('Can you tell me the latest news in technology?')).includes('web_search'), 'A current-news question must expose live web search to the model.');
  assert((await namesFor('Compare the latest AI model benchmark results.')).includes('web_search'),
    'Current AI benchmark comparisons must expose live web search to the model.');
  assert(!(await namesFor('IFT 211 pdf send it to me')).includes('send_message_to_contact'),
    'A PDF request must not be routed as contact dispatch.');
  assert((await namesFor('yes')).includes('send_message_to_contact') === false, 'Bare yes must not expose direct message dispatch without a pending send confirmation.');
  await chatLogger.logOutboundMessage(chatJid, 'Would you like me to send the message to Alex now?');
  assert(!(await namesFor('yes')).includes('send_message_to_contact'), 'A generic yes must never infer contact dispatch from earlier chat history.');
  assert(!(await namesFor('send it')).includes('send_message_to_contact'), 'A vague continuation must not infer recipient or message text from earlier history.');
  assert((await namesFor('send a message to alex saying I am running late')).includes('send_message_to_contact'));
  assert((await namesFor('send Alex a message saying I am running late')).includes('send_message_to_contact'));
  assert((await namesFor('send Alex this: I am running late')).includes('send_message_to_contact'));
  assert((await namesFor('contact_send to Alex: I am running late')).includes('send_message_to_contact'));
  const groupTools = await namesFor('send this update to the Dev Hub group');
  assert(groupTools.includes('send_message_to_group'));
  assert(!groupTools.includes('send_message_to_contact'), 'Group messages must not route through the contact sender.');
  const lookupTools = await namesFor('find the contact Alex');
  assert(lookupTools.includes('get_contact'));
  assert(!lookupTools.includes('send_message_to_contact'), 'Contact lookup must not expose outbound contact messaging.');
  const broadcastTools = await namesFor('send motivational quotes to all groups');
  assert(broadcastTools.includes('broadcast_group_motivation'));
  assert(!broadcastTools.includes('send_message_to_group'));
  assert(!broadcastTools.includes('send_message_to_contact'));

  const failedToolOutput = formatToolResultForSynthesis('broken_tool', {
    success: false,
    message: 'SQLITE_ERROR: API_KEY=private-value and internal stack details',
    data: { error: 'database failure' },
  });
  assert.match(failedToolOutput, /unavailable right now/i);
  assert.doesNotMatch(failedToolOutput, /SQLITE_ERROR|API_KEY|private-value|database failure/i,
    'Failed tool details and data must not enter response synthesis.');
  const successfulToolOutput = formatToolResultForSynthesis('healthy_tool', {
    success: true,
    message: 'Completed with verified result.',
  });
  assert.match(successfulToolOutput, /Completed with verified result/);

  await pluginRegistry.registerPlugin({
    name: `ThrowingToolFixture-${suffix}`,
    version: '1.0.0',
    description: 'Registry exception handling fixture',
    tools: [{
      name: `throwing_tool_${safeSuffix}`,
      description: 'Throws a deliberately sensitive error in a test.',
      parameters: { type: 'object', properties: {} },
      execute: async () => { throw new Error('SQLITE_ERROR: API_KEY=private-value'); },
    }],
  });
  const caughtFailure = await pluginRegistry.executeTool(`throwing_tool_${safeSuffix}`, {}, {});
  assert.equal(caughtFailure.success, false);
  assert.doesNotMatch(caughtFailure.message, /SQLITE_ERROR|API_KEY|private-value/,
    'The registry must not expose thrown exception details.');

  // A single partial-name contact match is still only a suggestion, never a send target.
  const ownerJid = config.bot.owners.find((jid) => jid && !jid.endsWith('@lid'));
  assert(ownerJid, 'Test environment must configure a phone-based owner identity.');
  const nearbyPhone = `2349${String(Date.now()).slice(-9)}`;
  const nearbyJid = `${nearbyPhone}@s.whatsapp.net`;
  await db.prepare(`
    INSERT INTO contacts (phone_number, jid, display_name, custom_name, notes, tags, is_auto_saved, is_introduced, created_at, updated_at)
    VALUES (?, ?, ?, NULL, NULL, '[]', 0, 1, ?, ?)
    ON CONFLICT(jid) DO UPDATE SET display_name = excluded.display_name, updated_at = excluded.updated_at
  `).run(nearbyPhone, nearbyJid, `Zeta Nearby ${suffix}`, Date.now(), Date.now());
  assert.equal((await contactService.findExactContactsByName(`Zeta Nearby ${suffix}`)).length, 1,
    'An exact saved contact name should resolve inside the direct-send path.');
  assert.equal((await contactService.findExactContactsByName('Zeta Nearby')).length, 0,
    'A partial saved contact name must not resolve to an outbound recipient.');
  let contactDispatches = 0;
  const sendContactTool = contactPlugin.tools.find((tool) => tool.name === 'send_message_to_contact');
  const partialContactResult = await sendContactTool.execute({ recipient: 'Zeta Nearby', message: 'Do not send to a fuzzy match.' }, {
    chatJid: ownerJid,
    senderJid: ownerJid,
    senderName: 'Owner',
    isGroup: false,
    sock: { sendMessage: async () => { contactDispatches++; return { key: { id: 'unexpected' } }; } },
  });
  assert.equal(partialContactResult.success, false);
  assert.equal(contactDispatches, 0, 'Fuzzy contact matches must not receive a message.');

  console.log('✅ Tool integrity regressions passed (sticker, group identity, routing, contact sends, status dedupe, web sources).');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
