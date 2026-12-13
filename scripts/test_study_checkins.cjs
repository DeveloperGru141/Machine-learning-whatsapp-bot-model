const assert = require('node:assert/strict');

async function main() {
  const [
    { initDatabase, db },
    { StudyCheckInService, randomizedStudyCheckInDelay, getLagosHour, isWithinStudyCheckInHours, STUDY_CHECKIN_DAILY_LIMIT },
    { antiBanEngine },
    { restrictionGuard },
    { courseMaterialsPlugin },
    { courseMaterialService },
    { engagementPlugin },
    { llmClient },
    { pluginRegistry },
  ] = await Promise.all([
    import('../dist/memory/db.js'),
    import('../dist/plugins/course-materials/study-checkins.js'),
    import('../dist/security/anti-ban.js'),
    import('../dist/security/restriction-guard.js'),
    import('../dist/plugins/course-materials/course-materials-plugin.js'),
    import('../dist/plugins/course-materials/course-material-service.js'),
    import('../dist/plugins/engagement/engagement-plugin.js'),
    import('../dist/agent/llm-client.js'),
    import('../dist/plugins/registry.js'),
  ]);
  await initDatabase();
  await db.prepare("DELETE FROM course_study_engagement WHERE chat_jid LIKE 'study-%'").run();
  await db.prepare("DELETE FROM group_study_checkin_permissions WHERE granted_by IN ('owner@s.whatsapp.net', '08108574293@s.whatsapp.net')").run();
  await db.prepare("DELETE FROM course_study_checkin_history WHERE chat_jid LIKE 'study-%'").run();
  await db.prepare("DELETE FROM course_study_drill_sessions WHERE chat_jid LIKE 'study-%'").run();
  await db.prepare("DELETE FROM course_document_chunks WHERE drive_file_id LIKE 'study-checkin-source-%'").run();
  await db.prepare("DELETE FROM course_documents WHERE drive_file_id LIKE 'study-checkin-source-%'").run();
  restrictionGuard.apply({ isActive: false });

  assert.equal(randomizedStudyCheckInDelay(() => 0), 90 * 60_000);
  assert.equal(randomizedStudyCheckInDelay(() => 0.5), 120 * 60_000);
  assert.equal(randomizedStudyCheckInDelay(() => 1), 150 * 60_000);
  assert.equal(getLagosHour(new Date('2026-12-05T05:00:00Z')), 6);
  assert.equal(isWithinStudyCheckInHours(new Date('2026-12-05T06:00:00Z')), true, '07:00 WAT is an allowed send time.');
  assert.equal(isWithinStudyCheckInHours(new Date('2026-12-05T20:59:00Z')), true, '21:59 WAT is an allowed send time.');
  assert.equal(isWithinStudyCheckInHours(new Date('2026-12-05T21:00:00Z')), false, '22:00 WAT starts quiet hours.');
  assert.equal(isWithinStudyCheckInHours(new Date('2026-12-05T05:59:00Z')), false, '06:59 WAT is still quiet time.');

  const now = Date.now();
  const chatJid = `study-checkin-${now}@s.whatsapp.net`;
  const fakeMaterials = {
    listDocuments: async (scope) => scope.includes('ENT 211')
      ? [{ fileId: 'ent-file', name: 'ENT 211 Entrepreneurship.pdf', coursePath: 'ENT 211' }]
      : scope.includes('CSC 201')
        ? [{ fileId: 'csc-file', name: 'CSC 201 Algorithms.pdf', coursePath: 'CSC 201' }]
        : [],
    search: async (query) => query.includes('ENT 211')
      ? [{ fileId: 'ent-file', score: 0.84, name: 'ENT 211 Entrepreneurship.pdf', coursePath: 'ENT 211' }]
      : [{ fileId: 'csc-file', score: 0.84, name: 'CSC 201 Algorithms.pdf', coursePath: 'CSC 201' }],
  };
  const service = new StudyCheckInService(fakeMaterials, () => 0.5);
  assert.equal(await service.recordCourseInteraction(`${now}@g.us`, 'student@s.whatsapp.net', 'Explain binary search', now), false,
    'A group must not activate a study schedule before owner permission is granted.');
  assert.equal((await antiBanEngine.canSendOutbound({
    chatJid: `${now}@g.us`, isGroup: true, isReplyToInbound: false, isGroupMention: false, isProactiveCheckIn: true,
  }, true)).allowed, false, 'Unapproved groups must remain blocked at the outbound WhatsApp gate.');
  assert.equal(await service.allowGroup(`${now}@g.us`, 'owner@s.whatsapp.net', now), true);
  assert.equal(await antiBanEngine.canSendOutbound({
    chatJid: `${now}@g.us`, isGroup: true, isReplyToInbound: false, isGroupMention: false, isProactiveCheckIn: true,
  }, true).then((result) => result.allowed), true, 'An owner-approved group can pass the proactive-send gate.');
  assert.equal(await service.recordCourseInteraction(`${now}@g.us`, 'student@s.whatsapp.net', 'Explain binary search in CSC 201', now, 'CSC 201'), true,
    'An approved group can schedule only after an explicitly selected course matches indexed material.');
  assert.equal(Number((await db.prepare('SELECT is_group FROM course_study_engagement WHERE chat_jid = ?').get(`${now}@g.us`)).is_group), 1);
  await service.disableGroup(`${now}@g.us`, now);
  assert.equal(await service.isGroupAllowed(`${now}@g.us`), false);
  assert.equal(await service.recordCourseInteraction(chatJid, chatJid, 'Explain binary search in CSC 201', now), true,
    'A direct course discussion that matches an indexed PDF should activate scheduling.');
  let record = await db.prepare('SELECT * FROM course_study_engagement WHERE chat_jid = ?').get(chatJid);
  assert.equal(record.file_name, 'CSC 201 Algorithms.pdf');
  assert.equal(record.course_path, 'CSC 201',
    'Study check-in scheduling should preserve the active course scope for later quiz selection.');
  assert.equal(Number(record.next_check_at) - now, 120 * 60_000);

  assert.equal(await service.pause(chatJid), true);
  assert.equal(await service.reserveDue(now + 10 * 24 * 60 * 60_000), null, 'Paused schedules must not send.');
  assert.equal(await service.resume(chatJid, now), true);
  record = await db.prepare('SELECT * FROM course_study_engagement WHERE chat_jid = ?').get(chatJid);
  assert.equal(Number(record.paused), 0);
  assert.equal(await service.pause(chatJid), true);

  assert.equal(await service.recordCourseInteraction(chatJid, chatJid, 'I want to study ENT 211 now', now + 1_000, 'ENT 211'), true,
    'A newly selected course must replace the prior course reminder scope.');
  record = await db.prepare('SELECT * FROM course_study_engagement WHERE chat_jid = ?').get(chatJid);
  assert.equal(record.course_query, 'ENT 211');
  assert.equal(record.course_path, 'ENT 211');
  assert.equal(record.file_name, 'ENT 211 Entrepreneurship.pdf');
  assert.equal(await service.recordCourseInteraction(chatJid, chatJid, 'I want to study PHY 101', now + 2_000, 'PHY 101'), false,
    'An unindexed selected course must not create reminders from a different indexed document.');
  assert.equal(await db.prepare('SELECT 1 FROM course_study_engagement WHERE chat_jid = ?').get(chatJid), undefined,
    'Switching to an unindexed course must stop reminders for the previous indexed course.');

  const dailyChat = `study-daily-${now}@s.whatsapp.net`;
  await service.recordCourseInteraction(dailyChat, dailyChat, 'Explain binary search in CSC 201', now);
  const first = await db.prepare('SELECT next_check_at FROM course_study_engagement WHERE chat_jid = ?').get(dailyChat);
  const dueAt = Number(first.next_check_at);
  for (let index = 0; index < STUDY_CHECKIN_DAILY_LIMIT; index++) {
    const sentAt = dueAt + index * 60_000;
    const due = await service.reserveDue(sentAt);
    assert(due && due.chatJid === dailyChat, `Expected one due schedule at delivery ${index + 1}.`);
    await service.markDelivered(due, `Unique study reminder ${index + 1}`, sentAt);
    await db.prepare('UPDATE course_study_engagement SET next_check_at = ? WHERE chat_jid = ?')
      .run(dueAt + (index + 1) * 60_000, dailyChat);
  }
  const capped = await service.reserveDue(dueAt + STUDY_CHECKIN_DAILY_LIMIT * 60_000);
  assert.equal(capped, null, 'A chat must not receive more than six automatic check-ins in a rolling day.');

  const staleChat = `study-expired-${now}@s.whatsapp.net`;
  await service.recordCourseInteraction(staleChat, staleChat, 'Explain binary search in CSC 201', now);
  assert.equal(await service.reserveDue(now + 8 * 24 * 60 * 60_000), null,
    'Schedules expire after a week without another course discussion.');

  await pluginRegistry.registerPlugin(courseMaterialsPlugin);
  const toolNamesFor = async (message) => (await pluginRegistry.getRelevantToolDefinitions(message, false, chatJid))
    .map((tool) => tool.function.name);
  assert((await toolNamesFor('pause automatic study check-ins')).includes('pause_study_checkins'));
  assert((await toolNamesFor('resume study reminders')).includes('resume_study_checkins'));
  assert((await pluginRegistry.getRelevantToolDefinitions('allow automatic study reminders in this group', true, `${now}@g.us`))
    .some((tool) => tool.function.name === 'allow_group_study_checkins'));
  assert((await pluginRegistry.getRelevantToolDefinitions('enable study reminders in this group', false, chatJid))
    .every((tool) => tool.function.name !== 'allow_group_study_checkins'), 'Group approval must only be routed from a group chat.');
  assert(!(await toolNamesFor('quiz me on algorithms')).includes('pause_study_checkins'));

  const groupJid = `authorized-study-group-${now}@g.us`;
  const allowTool = courseMaterialsPlugin.tools.find((tool) => tool.name === 'allow_group_study_checkins');
  const disableTool = courseMaterialsPlugin.tools.find((tool) => tool.name === 'disable_group_study_checkins');
  const ownerContext = { chatJid: groupJid, senderJid: '08108574293@s.whatsapp.net', senderName: 'Owner', isGroup: true };
  const nonOwnerContext = { ...ownerContext, senderJid: '2348000000000@s.whatsapp.net', senderName: 'Student' };
  assert.equal((await allowTool.execute({}, ownerContext)).success, true);
  assert.equal(await service.isGroupAllowed(groupJid), true);
  assert.equal((await disableTool.execute({}, nonOwnerContext)).success, false, 'A group member must not be able to revoke owner permission.');
  assert.equal(await service.isGroupAllowed(groupJid), true);
  assert.equal((await disableTool.execute({}, ownerContext)).success, true);
  assert.equal(await service.isGroupAllowed(groupJid), false);

  const sourceId = `study-checkin-source-${now}`;
  const deliveryChat = `study-checkin-delivery-${now}@s.whatsapp.net`;
  await db.prepare(`
    INSERT INTO course_documents (drive_file_id, name, mime_type, chunk_count, indexed_at)
    VALUES (?, ?, 'application/pdf', 1, ?)
  `).run(sourceId, 'CSC 201 Algorithms.pdf', now);
  await db.prepare(`
    INSERT INTO course_document_chunks (drive_file_id, chunk_index, page_start, page_end, text, embedding)
    VALUES (?, 0, 4, 4, ?, '')
  `).run(sourceId, 'Binary search repeatedly halves the remaining sorted interval until it finds the target or no values remain.');
  await db.prepare(`
    INSERT INTO course_study_engagement
      (chat_jid, sender_jid, course_query, file_name, is_group, last_study_at, next_check_at, updated_at)
    VALUES (?, ?, 'CSC 201 binary search', 'CSC 201 Algorithms.pdf', 0, ?, ?, ?)
  `).run(deliveryChat, deliveryChat, now, now - 60_000, now);

  const originalChatCompletion = llmClient.chatCompletion;
  const originalRandom = Math.random;
  const sentMessages = [];
  const mockSocket = {
    sendPresenceUpdate: async () => undefined,
    sendMessage: async (jid, payload) => {
      sentMessages.push({ jid, payload });
      return { key: { id: `study-checkin-${sentMessages.length}` } };
    },
  };
  let generatedQuestionCalls = 0;
  llmClient.chatCompletion = async () => {
    generatedQuestionCalls += 1;
    return { choices: [{ message: { content: 'Why does binary search halve its remaining search interval each step?' } }] };
  };
  Math.random = () => 0;
  engagementPlugin.setSocket(mockSocket);
  try {
    const delivered = await engagementPlugin.runStudyCheckInCycle();
    assert.equal(delivered.executed, true, 'The study scheduler should send one due DM check-in.');
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].jid, deliveryChat);
    assert.match(sentMessages[0].payload.text, /CSC 201/);
    assert.doesNotMatch(sentMessages[0].payload.text, /surprise revision|Source:/i,
      'A scheduled study check-in must not generate or send an unsolicited drill question.');
    assert.equal(generatedQuestionCalls, 0, 'Scheduled check-ins must not call the LLM to generate a drill.');
    const pending = await courseMaterialService.getPendingStudyDrill(deliveryChat);
    assert.equal(pending, null, 'Scheduled check-ins must not create a pending drill.');
    assert.equal(Number((await db.prepare('SELECT COUNT(*) AS count FROM course_study_checkin_history WHERE chat_jid = ?').get(deliveryChat)).count), 1);
    await db.prepare('UPDATE course_study_engagement SET next_check_at = ? WHERE chat_jid = ?').run(Date.now() - 1_000, deliveryChat);
    const nextCheckup = await engagementPlugin.runStudyCheckInCycle();
    assert.equal(nextCheckup.executed, true, 'A later scheduled check-in may send another reminder.');
    assert.equal(sentMessages.length, 2);
    assert.doesNotMatch(sentMessages[1].payload.text, /surprise revision|Source:/i);
    assert.equal(generatedQuestionCalls, 0, 'No scheduled reminder may generate a drill, even across repeated scheduler cycles.');
    assert.equal(await courseMaterialService.getPendingStudyDrill(deliveryChat), null);
  } finally {
    engagementPlugin.setSocket(null);
    llmClient.chatCompletion = originalChatCompletion;
    Math.random = originalRandom;
  }

  console.log('Study check-in scheduling, group-owner permissions, daily cap, expiry, private routing, and source-grounded delivery tests passed.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
