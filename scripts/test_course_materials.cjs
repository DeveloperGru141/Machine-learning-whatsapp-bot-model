const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');

function pdfBytes(label) {
  return Buffer.from(`%PDF-1.4\n${label}\n%%EOF`, 'ascii');
}

async function testGoogleDriveAdapter() {
  const { GoogleDriveAdapter, GOOGLE_PDF_MIME, GOOGLE_DOC_MIME } = await import('../dist/plugins/course-materials/google-drive-adapter.js');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const requests = [];
  const pdf = pdfBytes('adapter pdf bytes');
  const adapter = new GoogleDriveAdapter({
    folderId: 'department-folder-123',
    credentialsFile: '/unused/injected-credential-loader.json',
    credentialLoader: async () => ({ client_email: 'course-reader@example.test', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }),
    fetchImpl: async (input, init = {}) => {
      const url = new URL(String(input));
      requests.push({ url, init });
      if (url.href === 'https://oauth2.googleapis.com/token') {
        const form = new URLSearchParams(String(init.body));
        const assertion = String(form.get('assertion'));
        assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
        assert.match(Buffer.from(assertion.split('.')[1], 'base64url').toString('utf8'), /drive\.readonly/);
        return Response.json({ access_token: 'test-access-token', expires_in: 3600 });
      }
      assert.equal(init.headers.Authorization, 'Bearer test-access-token');
      if (url.pathname.endsWith('/files')) {
        const query = url.searchParams.get('q');
        assert.match(query, /(?:department-folder-123|course_folder_123)/);
        if (query.includes('course_folder_123')) {
          return Response.json({ files: [
            { id: 'nested_course_pdf', name: 'CSC 303 Networks.pdf', mimeType: GOOGLE_PDF_MIME, size: String(pdf.length), md5Checksum: 'nested' },
          ] });
        }
        return Response.json({ files: [
          { id: 'course_pdf_123', name: 'CSC 301 Algorithms.pdf', mimeType: GOOGLE_PDF_MIME, size: String(pdf.length), md5Checksum: 'a1' },
          { id: 'course_doc_123', name: 'CSC 302 Lab Notes', mimeType: GOOGLE_DOC_MIME, modifiedTime: '2026-12-01T10:00:00Z' },
          { id: 'course_folder_123', name: 'Networking Course', mimeType: 'application/vnd.google-apps.folder' },
          { id: 'ignored_sheet', name: 'Not a PDF', mimeType: 'application/vnd.google-apps.spreadsheet' },
        ] });
      }
      if (url.pathname.endsWith('/course_pdf_123')) return new Response(pdf, { headers: { 'content-length': String(pdf.length) } });
      if (url.pathname.endsWith('/course_doc_123/export')) {
        assert.equal(url.searchParams.get('mimeType'), GOOGLE_PDF_MIME);
        return new Response(pdf);
      }
      return new Response('not found', { status: 404 });
    },
  });

  const files = await adapter.listCoursePdfs();
  assert.deepEqual(files.map((file) => file.id), ['course_pdf_123', 'course_doc_123', 'nested_course_pdf']);
  assert.equal((await adapter.downloadPdf(files[0])).toString(), pdf.toString());
  assert.equal((await adapter.downloadPdf(files[1])).toString(), pdf.toString());
  assert.equal(requests.filter(({ url }) => url.href === 'https://oauth2.googleapis.com/token').length, 1,
    'Service-account token should be cached between Drive API calls.');
  await assert.rejects(adapter.downloadPdf({ id: '../secret', mimeType: GOOGLE_PDF_MIME }), /invalid file identifier/i);

  const limitedAdapter = new GoogleDriveAdapter({
    folderId: 'department-folder-123',
    credentialsFile: 'injected',
    maxFiles: 1,
    credentialLoader: async () => ({ client_email: 'course-reader@example.test', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }),
    fetchImpl: async (input) => String(input).includes('oauth2.googleapis.com')
      ? Response.json({ access_token: 'limited-token', expires_in: 3600 })
      : Response.json({ files: [
        { id: 'course_pdf_123', name: 'First.pdf', mimeType: GOOGLE_PDF_MIME },
        { id: 'course_pdf_456', name: 'Second.pdf', mimeType: GOOGLE_PDF_MIME },
      ] }),
  });
  assert.equal((await limitedAdapter.listCoursePdfs()).length, 1);
  assert.equal(limitedAdapter.isLastListingComplete(), false,
    'A capped Drive listing must not be treated as a complete inventory for stale-file deletion.');

  const oversized = new GoogleDriveAdapter({
    folderId: 'department-folder-123',
    credentialsFile: 'injected',
    credentialLoader: async () => ({ client_email: 'course-reader@example.test', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }),
    fetchImpl: async (input) => String(input).includes('oauth2.googleapis.com')
      ? Response.json({ access_token: 'size-token', expires_in: 3600 })
      : new Response(Buffer.from('%PDF-'), { headers: { 'content-length': String(26 * 1024 * 1024) } }),
  });
  await assert.rejects(oversized.downloadPdf({ id: 'course_pdf_123', mimeType: GOOGLE_PDF_MIME }), /size limit/i);
}

async function testAppsScriptDriveAdapter() {
  const { AppsScriptDriveAdapter } = await import('../dist/plugins/course-materials/apps-script-drive-adapter.js');
  const { GOOGLE_PDF_MIME, GOOGLE_DOC_MIME } = await import('../dist/plugins/course-materials/google-drive-adapter.js');
  const pdf = pdfBytes('apps script bridge pdf');
  const requests = [];
  const adapter = new AppsScriptDriveAdapter({
    endpoint: 'https://script.google.com/macros/s/deployment_123/exec',
    token: 'bridge-test-secret',
    folderId: 'department-folder-123',
    fetchImpl: async (input, init = {}) => {
      assert.equal(String(input), 'https://script.google.com/macros/s/deployment_123/exec');
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'follow');
      const body = JSON.parse(String(init.body));
      assert.equal(body.token, 'bridge-test-secret');
      assert.equal(body.folderId, 'department-folder-123');
      requests.push(body);
      if (body.action === 'list') return Response.json({ ok: true, complete: true, files: [
        { id: 'apps_script_pdf_123', name: 'CSC 401 Networks.pdf', mimeType: GOOGLE_PDF_MIME, size: pdf.length, modifiedTime: '2026-12-04T12:00:00.000Z' },
        { id: 'apps_script_doc_123', name: 'CSC 402 Lab Notes', mimeType: GOOGLE_DOC_MIME, size: 0, modifiedTime: '2026-12-04T12:00:00.000Z' },
      ] });
      assert.equal(body.action, 'download');
      assert.equal(body.fileId, 'apps_script_pdf_123');
      return Response.json({ ok: true, mimeType: GOOGLE_PDF_MIME, dataBase64: pdf.toString('base64') });
    },
  });
  assert.equal(adapter.isConfigured(), true);
  const files = await adapter.listCoursePdfs();
  assert.deepEqual(files.map((file) => file.id), ['apps_script_pdf_123', 'apps_script_doc_123']);
  assert.equal(adapter.isLastListingComplete(), true);
  assert.equal((await adapter.downloadPdf(files[0])).toString(), pdf.toString());
  assert.deepEqual(requests.map((request) => request.action), ['list', 'download']);

  const invalidEndpoint = new AppsScriptDriveAdapter({
    endpoint: 'http://script.google.com/macros/s/deployment_123/exec',
    token: 'bridge-test-secret',
    folderId: 'department-folder-123',
    fetchImpl: async () => Response.json({ ok: true }),
  });
  assert.equal(invalidEndpoint.isConfigured(), false);
  await assert.rejects(invalidEndpoint.listCoursePdfs(), /HTTPS deployed web-app/i);
}

async function main() {
  const [{ initDatabase, db }, { CourseMaterialService, isLikelyCourseDrillAnswer }, { createCourseMaterialsPlugin }, { GoogleDriveAdapter, GOOGLE_PDF_MIME }, { pluginRegistry }, { isStudyBuddyRequest, shouldSearchCourseMaterials }, { appendStudyReminder }, { planVoiceNoteReply, prepareVoiceNoteReply }, { styleAdapter }] = await Promise.all([
    import('../dist/memory/db.js'),
    import('../dist/plugins/course-materials/course-material-service.js'),
    import('../dist/plugins/course-materials/course-materials-plugin.js'),
    import('../dist/plugins/course-materials/google-drive-adapter.js'),
    import('../dist/plugins/registry.js'),
    import('../dist/agent/study-intent.js'),
    import('../dist/agent/study-reminder.js'),
    import('../dist/core/voice-note-policy.js'),
    import('../dist/learning/style-adapter.js'),
  ]);
  await initDatabase();
  await testGoogleDriveAdapter();
  await testAppsScriptDriveAdapter();
  const { documentReaderPlugin } = await import('../dist/plugins/document-reader/document-plugin.js');
  await pluginRegistry.registerPlugin(documentReaderPlugin);

  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const fileA = { id: `course_a_${suffix}`, name: `CSC 301 Algorithms ${suffix}.pdf`, mimeType: GOOGLE_PDF_MIME, modifiedTime: '2026-12-01T10:00:00Z', md5Checksum: 'a1' };
  const fileB = { id: `course_b_${suffix}`, name: `CSC 302 Databases ${suffix}.pdf`, mimeType: GOOGLE_PDF_MIME, modifiedTime: '2026-12-01T10:00:00Z', md5Checksum: 'b1' };
  let driveFiles = [fileA, fileB];
  let downloadCalls = 0;
  let extractionMode = 'normal';
  let failDownloadId = null;
  const fakeDrive = {
    isConfigured: () => true,
    listCoursePdfs: async () => driveFiles,
    downloadPdf: async (file) => {
      downloadCalls++;
      if (file.id === failDownloadId) throw new Error('simulated Drive download failure');
      return Buffer.from(file.id === fileA.id ? 'algorithms-v1' : file.id === fileB.id ? 'databases-v1' : 'unexpected');
    },
  };
  const extract = async (buffer) => {
    if (extractionMode === 'throw') throw new Error('simulated PDF extraction failure');
    if (buffer.toString() === 'algorithms-v1') return '[Page 1]\nBinary search repeatedly halves a sorted search interval. Its time complexity is O(log n).\n\n[Page 2]\nEach comparison discards half of the remaining search space.';
    if (buffer.toString() === 'algorithms-v2') return '[Page 1]\nThe revised lecture defines binary search as a divide and conquer algorithm for sorted arrays.';
    return '[Page 5]\nDatabase normalization organizes relational data to reduce duplication and update anomalies. First normal form requires atomic values.';
  };
  const service = new CourseMaterialService(fakeDrive, extract, () => 0);
  const initial = await service.syncFromDrive();
  assert.equal(initial.listed, 2);
  assert.equal(initial.downloaded, 2);
  assert.equal(initial.indexed, 2);
  assert.equal(initial.downloadFailures, 0);
  const initialStatuses = await service.getSyncFileStatuses();
  assert.equal(initialStatuses.length, 2);
  assert(initialStatuses.every((status) => status.downloadStatus === 'downloaded' && status.indexStatus === 'indexed'),
    'Successfully downloaded and indexed PDFs should be visible in persistent sync status.');
  const binaryResults = await service.search('Explain binary search and why the search interval halves', 4);
  assert(binaryResults.length > 0);
  assert.equal(binaryResults[0].fileId, fileA.id);
  assert.equal(binaryResults[0].pageStart, 1);
  assert.match(binaryResults[0].text, /halves a sorted search interval/);
  assert((await service.getRelevantContext('What is binary search?')).includes(`${fileA.name} (p. 1)`));
  assert.equal((await service.search('how to bake a chocolate cake', 4)).length, 0,
    'Unrelated queries must not return a weak semantic/hash collision as evidence.');
  assert.equal((await service.resolveDocument(fileA.name)).kind, 'found');
  assert.equal((await service.resolveDocument('CSC')).kind, 'ambiguous');
  const summarySource = await service.getSummarySource(fileA.name);
  assert.equal(summarySource.kind, 'found');
  assert.equal(summarySource.source.complete, true);
  assert.match(summarySource.source.text, /binary search repeatedly halves/i);
  assert.match(summarySource.source.text, /Page 2/);
  const randomStudySource = await service.getRandomStudySource();
  assert.equal(randomStudySource.name, fileA.name, 'The injected random source should make drill selection testable and repeatable.');
  await service.setPendingStudyDrill(`drill-test-${suffix}`, randomStudySource);
  assert.equal((await service.getPendingStudyDrill(`drill-test-${suffix}`)).fileName, fileA.name);
  assert.equal(await service.getPendingStudyDrill(`drill-test-${suffix}`, Date.now() + 25 * 60 * 60 * 1000), null,
    'A pending drill must expire instead of being applied to unrelated future messages.');
  await service.clearPendingStudyDrill(`drill-test-${suffix}`);

  const unchanged = await service.syncFromDrive();
  assert.equal(unchanged.skipped, 2);
  assert.equal(downloadCalls, 2, 'Unchanged Drive PDFs should not be downloaded again.');

  const previousFile = fileA;
  fileA.md5Checksum = 'a2';
  fileA.modifiedTime = '2026-12-02T10:00:00Z';
  fakeDrive.downloadPdf = async (file) => {
    if (file.id === failDownloadId) throw new Error('simulated Drive download failure');
    return Buffer.from(file.id === fileA.id ? 'algorithms-v2' : 'databases-v1');
  };
  extractionMode = 'throw';
  const failedUpdate = await service.syncFromDrive();
  assert.equal(failedUpdate.failures, 1);
  assert.equal(failedUpdate.downloaded, 1, 'Only the changed PDF should be downloaded during a partial re-index.');
  assert.equal(failedUpdate.indexFailures, 1);
  assert.equal((await service.getSyncFileStatuses()).find((status) => status.fileId === fileA.id).indexStatus, 'stale',
    'An indexing failure should preserve and label the last known good indexed version as stale.');
  assert((await service.search('binary search repeatedly halves a sorted interval')).length > 0,
    'A failed re-index must retain the last known good content.');
  extractionMode = 'normal';
  const successfulUpdate = await service.syncFromDrive();
  assert.equal(successfulUpdate.indexed, 1);
  assert.ok((await service.search('revised lecture divide and conquer sorted arrays')).length > 0);

  const docsBeforeRemoval = await service.listDocuments();
  assert.equal(docsBeforeRemoval.length, 2);
  driveFiles = [fileB];
  const removal = await service.syncFromDrive();
  assert.equal(removal.removed, 1);
  assert.equal((await service.listDocuments()).length, 1);
  driveFiles = [previousFile, fileB];
  await service.syncFromDrive();

  fileB.md5Checksum = 'b2';
  failDownloadId = fileB.id;
  const failedDownload = await service.syncFromDrive();
  assert.equal(failedDownload.downloadFailures, 1);
  assert.equal((await service.getSyncFileStatuses()).find((status) => status.fileId === fileB.id).downloadStatus, 'failed');
  failDownloadId = null;
  await service.syncFromDrive();

  // Tool wiring, routing, ambiguity handling, WhatsApp delivery acknowledgment, and owner sync.
  const pluginDrive = { ...fakeDrive, isConfigured: () => false };
  const plugin = createCourseMaterialsPlugin(service, pluginDrive, 360);
  await pluginRegistry.registerPlugin(plugin);
  const namesFor = async (text) => (await pluginRegistry.getRelevantToolDefinitions(text, false)).map((tool) => tool.function.name);
  assert((await namesFor('Explain binary search in my CSC course notes')).includes('search_course_materials'));
  assert((await namesFor('Send me the CSC 301 Algorithms PDF')).includes('send_course_pdf'));
  assert((await namesFor('Which course PDFs are available?')).includes('list_course_pdfs'));
  assert((await namesFor('Sync the course materials from Drive')).includes('sync_course_materials'));
  assert((await namesFor('Summarize the CSC 301 Algorithms PDF in simple terms')).includes('summarize_course_pdf'));
  const attachedPdfTools = await namesFor('Summarize this PDF in simple terms');
  assert(attachedPdfTools.includes('read_document'));
  assert(!attachedPdfTools.includes('summarize_course_pdf'), 'An attached generic PDF should use the document reader, not look up a Drive course file.');
  assert((await namesFor('Quiz me with a random CSC 301 exam question')).includes('start_course_drill'));
  assert((await namesFor('Show the Drive course PDF sync status and downloaded files')).includes('course_pdf_sync_status'));
  const ownerContext = { senderJid: '2348108574293@s.whatsapp.net', senderName: 'Ademola', chatJid: `course-test-${suffix}@s.whatsapp.net`, isGroup: false, sock: { sendMessage: async () => ({ key: { id: 'ack-pdf' } }) } };
  const searchTool = plugin.tools.find((tool) => tool.name === 'search_course_materials');
  const searchResult = await searchTool.execute({ query: 'what does binary search do' }, ownerContext);
  assert.equal(searchResult.success, true);
  assert.match(searchResult.message, /page 1/i);
  const summaryTool = plugin.tools.find((tool) => tool.name === 'summarize_course_pdf');
  const summaryResult = await summaryTool.execute({ file_name: fileA.name }, ownerContext);
  assert.equal(summaryResult.success, true);
  assert.match(summaryResult.message, /plain language/i);
  assert.match(summaryResult.data, /Page 1/);
  const drillTool = plugin.tools.find((tool) => tool.name === 'start_course_drill');
  const drillResult = await drillTool.execute({ course_or_pdf: fileA.name }, ownerContext);
  assert.equal(drillResult.success, true);
  assert.match(drillResult.message, /exactly one likely exam-style practice question/i);
  assert.match(drillResult.data, /binary search/i);
  assert.equal((await service.getPendingStudyDrill(ownerContext.chatJid)).fileName, fileA.name);
  assert.equal(isLikelyCourseDrillAnswer('It divides the sorted search interval in half.'), true);
  assert.equal(isLikelyCourseDrillAnswer('What is the next topic?'), false);
  const statusTool = plugin.tools.find((tool) => tool.name === 'course_pdf_sync_status');
  const statusResult = await statusTool.execute({}, ownerContext);
  assert.equal(statusResult.success, true);
  assert.match(statusResult.message, /Searchable PDFs/);
  await service.clearPendingStudyDrill(ownerContext.chatJid);
  const sendTool = plugin.tools.find((tool) => tool.name === 'send_course_pdf');
  const sendResult = await sendTool.execute({ file_name: fileB.name }, ownerContext);
  assert.equal(sendResult.success, true);
  assert.equal(sendResult.data.fileName, fileB.name);
  const noAck = await sendTool.execute({ file_name: fileB.name }, { ...ownerContext, sock: { sendMessage: async () => undefined } });
  assert.equal(noAck.success, false, 'The PDF send tool must require WhatsApp acknowledgment.');
  const ambiguous = await sendTool.execute({ file_name: 'CSC' }, ownerContext);
  assert.equal(ambiguous.success, false);
  assert.match(ambiguous.message, /Several course PDFs match/);
  const syncTool = plugin.tools.find((tool) => tool.name === 'sync_course_materials');
  assert.equal((await syncTool.execute({}, { ...ownerContext, senderJid: '2348999999999@s.whatsapp.net', senderName: 'Student' })).success, false,
    'Students must not trigger manual Drive scans.');
  const ownerSyncWithoutSecret = await syncTool.execute({}, ownerContext);
  assert.equal(ownerSyncWithoutSecret.success, false);
  assert.match(ownerSyncWithoutSecret.message, /either the Apps Script URL\/token/i);

  // Academic style examples remain accessible through the style-adapter path.
  await db.prepare(`INSERT INTO dialogue_exemplars (chat_jid, context_text, response_text, response_type, vibe_classification, quality_score, created_at) VALUES (?, ?, ?, 'text', 'academic', 4, ?)`)
    .run(`academic-test-${suffix}`, 'Explain my lecture topic', 'Use the course page first, then explain it simply.', Date.now());
  const style = await styleAdapter.getStyleContext(`academic-test-${suffix}`, 'Help with my course assignment');
  assert(style.fewShotExemplars.some((item) => /lecture topic/.test(item.context)));

  // Study reminders are playful and at-most-once per sentence/chat in a 30-day window.
  const reminderChat = `study-reminder-${suffix}@s.whatsapp.net`;
  const reminderSet = new Set();
  for (let i = 0; i < 6; i++) {
    const response = await appendStudyReminder(`Answer ${i}`, reminderChat, Date.now() + i);
    const reminder = response.split('📚 Study nudge: ')[1];
    assert(reminder, 'Every study response receives exactly one reminder.');
    reminderSet.add(reminder);
  }
  assert.equal(reminderSet.size, 6, 'The reminder rotation must avoid immediate repetition.');
  assert.equal((await appendStudyReminder('Already nudged 📚 Study nudge: go revise', reminderChat)).match(/Study nudge:/g).length, 1);
  assert.equal(isStudyBuddyRequest('What does my CSC 301 course PDF say?'), true);
  assert.equal(isStudyBuddyRequest('Explain binary search'), true);
  assert.equal(isStudyBuddyRequest('What does CSC301 cover?'), true);
  assert.equal(isStudyBuddyRequest('What is the current Bitcoin price?'), false);
  assert.equal(shouldSearchCourseMaterials('Explain recursion for my assignment'), true);
  assert.equal(shouldSearchCourseMaterials('Explain why Bitcoin is volatile'), false,
    'Unrelated explanations must not trigger private course-PDF search.');

  const voiceWithoutRecognition = planVoiceNoteReply('');
  assert.equal(voiceWithoutRecognition.needsTypedQuestion, true);
  assert.match(voiceWithoutRecognition.directReply, /resend|type the question/i);
  const voiceWithRecognizedSpeech = planVoiceNoteReply('', 'Please explain binary search from my lecture notes');
  assert.equal(voiceWithRecognizedSpeech.needsTypedQuestion, false);
  assert.match(voiceWithRecognizedSpeech.promptText, /binary search/);
  assert.match(voiceWithRecognizedSpeech.promptText, /reply directly/i);
  assert.match(voiceWithRecognizedSpeech.promptText, /do not send a separate transcript/i);
  let recognitionCalls = 0;
  const preparedVoice = await prepareVoiceNoteReply('', async () => {
    recognitionCalls++;
    return 'What is normalization in my database course?';
  });
  assert.equal(recognitionCalls, 1);
  assert.match(preparedVoice.promptText, /normalization in my database course/i);
  let captionRecognitionCalls = 0;
  await prepareVoiceNoteReply('Explain binary search', async () => {
    captionRecognitionCalls++;
    return 'ignored';
  });
  assert.equal(captionRecognitionCalls, 0, 'Readable captions skip audio speech recognition.');
  const failedRecognition = await prepareVoiceNoteReply('', async () => { throw new Error('simulated recognition failure'); });
  assert.equal(failedRecognition.needsTypedQuestion, true, 'Recognition failures ask for a repeat rather than guessing.');

  await db.prepare('DELETE FROM study_reminder_history WHERE chat_jid = ?').run(reminderChat);
  await db.prepare('DELETE FROM dialogue_exemplars WHERE chat_jid = ?').run(`academic-test-${suffix}`);
  await db.prepare('DELETE FROM course_document_chunks WHERE drive_file_id LIKE ?').run(`course_%_${suffix}`);
  await db.prepare('DELETE FROM course_documents WHERE drive_file_id LIKE ?').run(`course_%_${suffix}`);
  await db.prepare('DELETE FROM course_sync_file_status WHERE drive_file_id LIKE ?').run(`course_%_${suffix}`);
  await db.prepare('DELETE FROM course_study_drill_sessions WHERE chat_jid LIKE ?').run(`course-test-${suffix}%`);
  await pluginRegistry.unregisterPlugin('DocumentReader');
  await pluginRegistry.unregisterPlugin('CourseMaterials');
  console.log('✅ Course materials: Google Drive and Apps Script adapters, nested listing, grounded indexing, PDF delivery, owner sync, reminders, academic style, and direct voice-note replies verified.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
