const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function pdfBytes(label) {
  return Buffer.from(`%PDF-1.4\n${label}\n%%EOF`, 'ascii');
}

async function testGoogleDriveAdapter() {
  const { GoogleDriveAdapter, GOOGLE_PDF_MIME, GOOGLE_DOC_MIME, WORD_DOCX_MIME } = await import('../dist/plugins/course-materials/google-drive-adapter.js');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const requests = [];
  const pdf = pdfBytes('adapter pdf bytes');
  const docx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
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
        assert.match(query, /(?:department-folder-123|course_folder_123|week_folder_456)/);
        if (query.includes('week_folder_456')) {
          return Response.json({ files: [
            { id: 'nested_week_pdf', name: 'Week 1.pdf', mimeType: GOOGLE_PDF_MIME, md5Checksum: 'week' },
          ] });
        }
        if (query.includes('course_folder_123')) {
          return Response.json({ files: [
            { id: 'nested_course_pdf', name: 'CSC 303 Networks.pdf', mimeType: GOOGLE_PDF_MIME, size: String(pdf.length), md5Checksum: 'nested' },
            { id: 'nested_word_docx', name: 'CSC 303 Lab.docx', mimeType: WORD_DOCX_MIME, size: String(docx.length), md5Checksum: 'docx' },
            { id: 'week_folder_456', name: 'Week 1', mimeType: 'application/vnd.google-apps.folder' },
          ] });
        }
        return Response.json({ files: [
          { id: 'course_pdf_123', name: 'CSC 301 Algorithms.pdf', mimeType: GOOGLE_PDF_MIME, size: String(pdf.length), md5Checksum: 'a1' },
          { id: 'course_doc_123', name: 'CSC 302 Lab Notes', mimeType: GOOGLE_DOC_MIME, modifiedTime: '2026-12-01T10:00:00Z' },
          { id: 'course_word_123', name: 'CSC 302 Seminar.docx', mimeType: WORD_DOCX_MIME, size: String(docx.length), md5Checksum: 'word1' },
          { id: 'course_folder_123', name: 'Networking Course', mimeType: 'application/vnd.google-apps.folder' },
          { id: 'ignored_sheet', name: 'Not a PDF', mimeType: 'application/vnd.google-apps.spreadsheet' },
        ] });
      }
      if (url.pathname.endsWith('/course_pdf_123')) return new Response(pdf, { headers: { 'content-length': String(pdf.length) } });
      if (url.pathname.endsWith('/course_doc_123/export')) {
        assert.equal(url.searchParams.get('mimeType'), GOOGLE_PDF_MIME);
        return new Response(pdf);
      }
      if (url.pathname.endsWith('/course_word_123') || url.pathname.endsWith('/nested_word_docx')) return new Response(docx);
      return new Response('not found', { status: 404 });
    },
  });

  const files = await adapter.listCoursePdfs();
  assert.deepEqual(files.map((file) => file.id), ['course_pdf_123', 'course_doc_123', 'course_word_123', 'nested_course_pdf', 'nested_word_docx', 'nested_week_pdf']);
  assert.equal(files.find((file) => file.id === 'course_pdf_123').coursePath, '', 'Root files should have an empty relative course path.');
  assert.equal(files.find((file) => file.id === 'nested_course_pdf').coursePath, 'Networking Course');
  assert.equal(files.find((file) => file.id === 'nested_week_pdf').coursePath, 'Networking Course / Week 1');
  assert.equal(files.find((file) => file.id === 'nested_word_docx').coursePath, 'Networking Course');
  assert.equal((await adapter.downloadPdf(files[0])).toString(), pdf.toString());
  assert.equal((await adapter.downloadPdf(files[1])).toString(), pdf.toString());
  assert.deepEqual(await adapter.downloadCourseFile(files.find((file) => file.id === 'course_word_123')), docx);
  assert.deepEqual(await adapter.downloadCourseFile(files.find((file) => file.id === 'nested_word_docx')), docx);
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
  const { GOOGLE_PDF_MIME, GOOGLE_DOC_MIME, WORD_DOCX_MIME } = await import('../dist/plugins/course-materials/google-drive-adapter.js');
  const pdf = pdfBytes('apps script bridge pdf');
  const docx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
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
        { id: 'apps_script_pdf_123', name: 'Networks.pdf', coursePath: 'CSC 401', mimeType: GOOGLE_PDF_MIME, size: pdf.length, modifiedTime: '2026-12-04T12:00:00.000Z' },
        { id: 'apps_script_doc_123', name: 'CSC 402 Lab Notes', mimeType: GOOGLE_DOC_MIME, size: 0, modifiedTime: '2026-12-04T12:00:00.000Z' },
        { id: 'apps_script_word_123', name: 'CSC 402 Handout.docx', mimeType: WORD_DOCX_MIME, size: docx.length, modifiedTime: '2026-12-04T12:00:00.000Z' },
      ] });
      if (body.action === 'download' && body.fileId === 'apps_script_word_123') {
        return Response.json({ ok: true, mimeType: WORD_DOCX_MIME, dataBase64: docx.toString('base64') });
      }
      assert.equal(body.action, 'download');
      assert.equal(body.fileId, 'apps_script_pdf_123');
      return Response.json({ ok: true, mimeType: GOOGLE_PDF_MIME, dataBase64: pdf.toString('base64') });
    },
  });
  assert.equal(adapter.isConfigured(), true);
  const files = await adapter.listCoursePdfs();
  assert.deepEqual(files.map((file) => file.id), ['apps_script_pdf_123', 'apps_script_doc_123', 'apps_script_word_123']);
  assert.equal(files[0].coursePath, 'CSC 401', 'The Apps Script adapter should preserve the nested course folder path.');
  assert.equal(adapter.isLastListingComplete(), true);
  assert.equal((await adapter.downloadPdf(files[0])).toString(), pdf.toString());
  assert.deepEqual(await adapter.downloadCourseFile(files[2]), docx, 'The Apps Script adapter should return original DOCX bytes for Word ingestion.');
  assert.deepEqual(requests.map((request) => request.action), ['list', 'download', 'download']);

  const largePdf = Buffer.alloc(10 * 1024 * 1024 + 73, 0x62);
  Buffer.from('%PDF-1.7\n').copy(largePdf);
  const chunkRequests = [];
  const chunkedAdapter = new AppsScriptDriveAdapter({
    endpoint: 'https://script.google.com/macros/s/deployment_123/exec',
    token: 'bridge-test-secret',
    folderId: 'department-folder-123',
    fetchImpl: async (_input, init = {}) => {
      const body = JSON.parse(String(init.body));
      chunkRequests.push(body);
      assert.equal(body.action, 'download_chunk');
      const offset = body.offset;
      const chunk = largePdf.subarray(offset, Math.min(offset + 4 * 1024 * 1024, largePdf.length));
      return Response.json({
        ok: true,
        mimeType: GOOGLE_PDF_MIME,
        totalBytes: largePdf.length,
        offset,
        dataBase64: chunk.toString('base64'),
      });
    },
  });
  const downloadedLargePdf = await chunkedAdapter.downloadPdf({
    id: 'large_apps_script_pdf_123', mimeType: GOOGLE_PDF_MIME, size: largePdf.length,
  });
  assert.deepEqual(downloadedLargePdf, largePdf, 'The Node adapter must reassemble bounded Apps Script chunks without corrupting PDF bytes.');
  assert.equal(chunkRequests.length, 3, 'A 10 MiB+ PDF should use bounded chunks instead of one oversized JSON response.');
  assert.deepEqual(chunkRequests.map((request) => request.offset), [0, 4 * 1024 * 1024, 8 * 1024 * 1024]);
  assert(chunkRequests.every((request) => request.chunkBytes === 1024 * 1024),
    'The Node adapter should request smaller chunks to reduce Apps Script response timeouts.');

  const mismatchedSizeAdapter = new AppsScriptDriveAdapter({
    endpoint: 'https://script.google.com/macros/s/deployment_123/exec',
    token: 'bridge-test-secret',
    folderId: 'department-folder-123',
    fetchImpl: async () => Response.json({ ok: true, mimeType: GOOGLE_PDF_MIME, dataBase64: pdf.toString('base64') }),
  });
  await assert.rejects(mismatchedSizeAdapter.downloadPdf({
    id: 'small_apps_script_pdf_123', mimeType: GOOGLE_PDF_MIME, size: pdf.length + 1,
  }), /byte count mismatch/i, 'Truncated inline responses must be classified as download failures before PDF parsing.');

  const brokenChunkAdapter = new AppsScriptDriveAdapter({
    endpoint: 'https://script.google.com/macros/s/deployment_123/exec',
    token: 'bridge-test-secret',
    folderId: 'department-folder-123',
    fetchImpl: async () => Response.json({
      ok: true, mimeType: GOOGLE_PDF_MIME, totalBytes: largePdf.length, offset: 5,
      dataBase64: largePdf.subarray(0, 4 * 1024 * 1024).toString('base64'),
    }),
  });
  await assert.rejects(brokenChunkAdapter.downloadPdf({
    id: 'large_apps_script_pdf_123', mimeType: GOOGLE_PDF_MIME, size: largePdf.length,
  }), /invalid PDF chunk metadata/i, 'Malformed chunk offsets must fail safely instead of returning corrupted content.');

  const invalidEndpoint = new AppsScriptDriveAdapter({
    endpoint: 'http://script.google.com/macros/s/deployment_123/exec',
    token: 'bridge-test-secret',
    folderId: 'department-folder-123',
    fetchImpl: async () => Response.json({ ok: true }),
  });
  assert.equal(invalidEndpoint.isConfigured(), false);
  await assert.rejects(invalidEndpoint.listCoursePdfs(), /HTTPS deployed web-app/i);

  let networkAttempts = 0;
  const retryingAdapter = new AppsScriptDriveAdapter({
    endpoint: 'https://script.google.com/macros/s/deployment_123/exec',
    token: 'bridge-test-secret',
    folderId: 'department-folder-123',
    fetchImpl: async () => {
      networkAttempts++;
      if (networkAttempts === 1) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
      return Response.json({ ok: true, complete: true, files: [] });
    },
  });
  assert.deepEqual(await retryingAdapter.listCoursePdfs(), []);
  assert.equal(networkAttempts, 2, 'A transient Apps Script network failure should retry once.');

  let timeoutAttempts = 0;
  const timeoutRetryingAdapter = new AppsScriptDriveAdapter({
    endpoint: 'https://script.google.com/macros/s/deployment_123/exec',
    token: 'bridge-test-secret',
    folderId: 'department-folder-123',
    fetchImpl: async () => {
      timeoutAttempts++;
      if (timeoutAttempts === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return Response.json({ ok: true, complete: true, files: [] });
    },
  });
  assert.deepEqual(await timeoutRetryingAdapter.listCoursePdfs(), []);
  assert.equal(timeoutAttempts, 2, 'An Apps Script timeout must retry the idempotent bridge request.');

  let bridgeReadAttempts = 0;
  const bridgeReadRetryingAdapter = new AppsScriptDriveAdapter({
    endpoint: 'https://script.google.com/macros/s/deployment_123/exec',
    token: 'bridge-test-secret',
    folderId: 'department-folder-123',
    fetchImpl: async () => {
      bridgeReadAttempts++;
      if (bridgeReadAttempts === 1) return Response.json({ ok: false, error: 'drive_read_failed' });
      return Response.json({ ok: true, complete: true, files: [] });
    },
  });
  assert.deepEqual(await bridgeReadRetryingAdapter.listCoursePdfs(), []);
  assert.equal(bridgeReadAttempts, 2, 'A transient Drive byte-range read error must retry once before failing the file.');

  const rejectedAdapter = new AppsScriptDriveAdapter({
    endpoint: 'https://script.google.com/macros/s/deployment_123/exec',
    token: 'bridge-test-secret',
    folderId: 'department-folder-123',
    fetchImpl: async () => Response.json({ ok: false, error: 'pdf_size_limit' }),
  });
  await assert.rejects(rejectedAdapter.listCoursePdfs(), /pdf_size_limit/,
    'Safe Apps Script rejection codes should be visible in per-file sync diagnostics.');
}

function loadAppsScriptBridge(getFileById, options = {}) {
  const scriptProperties = {
    COURSE_DRIVE_BRIDGE_TOKEN: 'bridge-test-secret',
    COURSE_DRIVE_FOLDER_ID: 'department-folder-123',
  };
  const cacheValues = options.cacheValues || new Map();
  const cacheWrites = options.cacheWrites || [];
  const context = {
    console: { error() {}, log() {} },
    PropertiesService: {
      getScriptProperties: () => ({ getProperty: (key) => scriptProperties[key] || null }),
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (text) => ({ text, setMimeType() { return this; } }),
    },
    DriveApp: {
      getFileById,
      getFolderById: options.getFolderById || (() => { throw new Error('Folder not found.'); }),
    },
    CacheService: {
      getScriptCache: () => ({
        get: (key) => cacheValues.get(key) || null,
        put: (key, value, ttl) => { cacheValues.set(key, value); cacheWrites.push({ key, value, ttl }); },
      }),
    },
    ScriptApp: { getOAuthToken: () => 'test-script-oauth-token' },
    UrlFetchApp: {
      fetch: options.fetchRange || (() => { throw new Error('Unexpected Apps Script URL Fetch request.'); }),
    },
    Utilities: { base64Encode: (bytes) => Buffer.from(bytes).toString('base64') },
  };
  const sourcePath = path.resolve(__dirname, '../integrations/google-drive-apps-script/Code.gs');
  vm.runInNewContext(fs.readFileSync(sourcePath, 'utf8'), context, { filename: sourcePath });
  return context;
}

function appsScriptIterator(items) {
  let index = 0;
  return {
    hasNext: () => index < items.length,
    next: () => items[index++],
  };
}

function testAppsScriptBridgeErrorHandling() {
  const unavailableBridge = loadAppsScriptBridge(() => {
    throw new Error('Exception: Invalid argument: id');
  });
  assert.equal(unavailableBridge.constantTimeEqual(), false,
    'Missing credentials must fail closed rather than throw while reading length.');
  assert.throws(() => unavailableBridge.downloadCoursePdf('department-folder-123', undefined), /invalid_file/,
    'Running the downloader helper without a file ID should fail cleanly before calling DriveApp.');
  assert.deepEqual(JSON.parse(unavailableBridge.doPost().text), { ok: false, error: 'invalid_request' },
    'Running the web-app handler without an HTTP event should return a safe error instead of throwing.');
  assert.deepEqual(JSON.parse(unavailableBridge.doPost({
    postData: { contents: JSON.stringify({ action: 'list', folderId: 'department-folder-123' }) },
  }).text), { ok: false, error: 'unauthorized' }, 'A missing bridge token must be rejected safely.');
  assert.deepEqual(JSON.parse(unavailableBridge.doPost({
    postData: { contents: JSON.stringify({
      action: 'download', fileId: 'valid-looking-file-id', token: 'bridge-test-secret', folderId: 'department-folder-123',
    }) },
  }).text), { ok: false, error: 'drive_file_unavailable' },
  'A stale or invalid Drive file ID should be classified per file instead of returning request_failed.');

  const rootFolder = { getId: () => 'department-folder-123', getParents: () => appsScriptIterator([]) };
  const file = {
    getParents: () => appsScriptIterator([rootFolder]),
    getMimeType: () => 'application/pdf',
    getBlob: () => ({ getBytes: () => Buffer.from('%PDF-1.4 test') }),
  };
  const workingBridge = loadAppsScriptBridge((fileId) => {
    assert.equal(fileId, 'valid-looking-file-id');
    return file;
  });
  const success = JSON.parse(workingBridge.doPost({
    postData: { contents: JSON.stringify({
      action: 'download', fileId: 'valid-looking-file-id', token: 'bridge-test-secret', folderId: 'department-folder-123',
    }) },
  }).text);
  assert.equal(success.ok, true, 'A valid in-folder PDF should still download through the bridge.');
  assert.equal(Buffer.from(success.dataBase64, 'base64').toString(), '%PDF-1.4 test');

  const wordBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
  const wordFile = {
    getParents: () => appsScriptIterator([rootFolder]),
    getMimeType: () => 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    getBlob: () => ({ getBytes: () => wordBytes }),
  };
  const wordBridge = loadAppsScriptBridge(() => wordFile);
  const wordSuccess = JSON.parse(wordBridge.doPost({
    postData: { contents: JSON.stringify({
      action: 'download', fileId: 'valid-looking-word-file-id', token: 'bridge-test-secret', folderId: 'department-folder-123',
    }) },
  }).text);
  assert.equal(wordSuccess.mimeType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.deepEqual(Buffer.from(wordSuccess.dataBase64, 'base64'), wordBytes,
    'The Apps Script bridge should return original DOCX bytes and their MIME type.');

  const listedWordFile = {
    getId: () => 'listed-word-file-123',
    getName: () => 'ENT 211 Handout.docx',
    getMimeType: () => 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    getSize: () => wordBytes.length,
    getLastUpdated: () => new Date('2026-12-01T00:00:00Z'),
    getUrl: () => 'https://drive.google.com/file/d/listed-word-file-123/view',
  };
  const wordListBridge = loadAppsScriptBridge(() => listedWordFile, {
    getFolderById: () => ({ getFiles: () => appsScriptIterator([listedWordFile]), getFolders: () => appsScriptIterator([]) }),
  });
  assert.equal(wordListBridge.listCourseFiles('department-folder-123').files[0].mimeType,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'Apps Script folder listings must include Word DOCX files for course ingestion.');

  const quotaBridge = loadAppsScriptBridge(() => ({
    getParents: () => appsScriptIterator([rootFolder]),
    getMimeType: () => 'application/pdf',
    getBlob: () => { throw new Error('Service invoked too many times for one day: drive.'); },
  }));
  const quotaFailure = JSON.parse(quotaBridge.doPost({
    postData: { contents: JSON.stringify({
      action: 'download', fileId: 'valid-looking-file-id', token: 'bridge-test-secret', folderId: 'department-folder-123',
    }) },
  }).text);
  assert.deepEqual(quotaFailure, { ok: false, error: 'drive_quota' },
    'Apps Script should classify Drive quota failures instead of reporting an opaque request_failed result.');
  const readFailureBridge = loadAppsScriptBridge(() => ({
    getParents: () => appsScriptIterator([rootFolder]),
    getMimeType: () => 'application/pdf',
    getBlob: () => { throw new Error('Drive backend temporarily unavailable.'); },
  }));
  const readFailure = JSON.parse(readFailureBridge.doPost({
    postData: { contents: JSON.stringify({
      action: 'download', fileId: 'valid-looking-file-id', token: 'bridge-test-secret', folderId: 'department-folder-123',
    }) },
  }).text);
  assert.deepEqual(readFailure, { ok: false, error: 'drive_read_failed' },
    'Apps Script should report the failed download stage so future missing-file sync errors are diagnosable.');

  const largePdf = Buffer.alloc(4 * 1024 * 1024 + 37, 0x61);
  Buffer.from('%PDF-1.7\n').copy(largePdf);
  const largeFile = {
    getId: () => 'large-course-file-123',
    getName: () => 'Large course PDF.pdf',
    getMimeType: () => 'application/pdf',
    getSize: () => largePdf.length,
    getLastUpdated: () => new Date('2026-12-01T00:00:00Z'),
    getUrl: () => 'https://drive.google.com/file/d/large-course-file-123/view',
    // The file was returned by the root listing, but its parent metadata is unavailable.
    getParents: () => appsScriptIterator([]),
    getBlob: () => { throw new Error('Large PDF chunking must use Drive byte ranges.'); },
  };
  const cacheValues = new Map();
  const cacheWrites = [];
  const largeRootFolder = {
    getFiles: () => appsScriptIterator([largeFile]),
    getFolders: () => appsScriptIterator([]),
  };
  const rangeRequests = [];
  const chunkedBridge = loadAppsScriptBridge(
    (fileId) => {
      assert.equal(fileId, 'large-course-file-123');
      return largeFile;
    },
    {
      getFolderById: () => largeRootFolder,
      cacheValues,
      cacheWrites,
      fetchRange: (url, request) => {
        rangeRequests.push({ url, request });
        if (url === 'https://www.googleapis.com/drive/v3/files/department-folder-123?fields=id') {
          assert.equal(request.headers.Authorization, 'Bearer test-script-oauth-token');
          assert.equal(request.muteHttpExceptions, true);
          return { getResponseCode: () => 200 };
        }
        assert.equal(url, 'https://www.googleapis.com/drive/v3/files/large-course-file-123?alt=media');
        assert.equal(request.headers.Authorization, 'Bearer test-script-oauth-token');
        const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.Range);
        assert(match, 'Drive request must include a valid byte range.');
        const start = Number(match[1]);
        const end = Number(match[2]);
        return { getResponseCode: () => 206, getContent: () => largePdf.subarray(start, end + 1) };
      },
    }
  );
  chunkedBridge.authorizeCourseDriveRangeDownloads();
  const listed = chunkedBridge.listCourseFiles('department-folder-123');
  assert.equal(listed.files[0].id, 'large-course-file-123');
  assert.equal(cacheWrites[0].ttl, 3600, 'The verified file allow-list should use a short cache lifetime.');
  const invalidChunkSize = JSON.parse(chunkedBridge.doPost({
    postData: { contents: JSON.stringify({
      action: 'download_chunk', fileId: 'large-course-file-123', offset: 0, chunkBytes: 2 * 1024 * 1024,
      token: 'bridge-test-secret', folderId: 'department-folder-123',
    }) },
  }).text);
  assert.deepEqual(invalidChunkSize, { ok: false, error: 'invalid_file' },
    'The Apps Script bridge must cap requested byte ranges at its configured per-response limit.');
  const rangeChunks = [];
  for (let offset = 0; offset < largePdf.length;) {
    const chunk = JSON.parse(chunkedBridge.doPost({
      postData: { contents: JSON.stringify({
        action: 'download_chunk', fileId: 'large-course-file-123', offset, chunkBytes: 1024 * 1024,
        token: 'bridge-test-secret', folderId: 'department-folder-123',
      }) },
    }).text);
    assert.equal(chunk.totalBytes, largePdf.length);
    assert.equal(chunk.offset, offset);
    assert.equal(chunk.chunkBytes, Buffer.from(chunk.dataBase64, 'base64').length);
    rangeChunks.push(Buffer.from(chunk.dataBase64, 'base64'));
    offset += chunk.chunkBytes;
  }
  assert.deepEqual(Buffer.concat(rangeChunks), largePdf,
    'Large PDFs should be returned as exact smaller Drive byte-range chunks.');
  assert.equal(rangeRequests.filter(({ url }) => url.includes('?alt=media')).length, 5,
    'Each Apps Script chunk request should fetch only its requested Drive byte range.');

  const permissionBridge = loadAppsScriptBridge(
    () => largeFile,
    {
      cacheValues: new Map([['course_file_ids_department-folder-123', JSON.stringify(['large-course-file-123'])]]),
      fetchRange: () => ({ getResponseCode: () => 403, getContent: () => Buffer.alloc(0) }),
    }
  );
  const permissionFailure = JSON.parse(permissionBridge.doPost({
    postData: { contents: JSON.stringify({
      action: 'download_chunk', fileId: 'large-course-file-123', offset: 0,
      token: 'bridge-test-secret', folderId: 'department-folder-123',
    }) },
  }).text);
  assert.deepEqual(permissionFailure, { ok: false, error: 'drive_permission' },
    'Drive authorization failures should be reported as a permission issue rather than a timeout or corrupted chunk.');
}

async function testOcrProcessSpawnRetry() {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const { runBoundedCommand } = await import('../dist/plugins/document-reader/document-plugin.js');
  let attempts = 0;
  const retryableSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => undefined;
    attempts++;
    process.nextTick(() => {
      if (attempts === 1) child.emit('error', Object.assign(new Error('temporary process limit'), { code: 'EAGAIN' }));
      else child.emit('close', 0);
    });
    return child;
  };
  const output = await runBoundedCommand('tesseract', [], 1000, 1024, retryableSpawn);
  assert.equal(attempts, 2, 'A transient OCR process-spawn error should be retried once.');
  assert.equal(output.length, 0);

  let permanentAttempts = 0;
  const permanentSpawnFailure = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => undefined;
    permanentAttempts++;
    process.nextTick(() => child.emit('error', Object.assign(new Error('permission denied'), { code: 'EPERM' })));
    return child;
  };
  await assert.rejects(runBoundedCommand('tesseract', [], 1000, 1024, permanentSpawnFailure), /EPERM/);
  assert.equal(permanentAttempts, 1, 'Permanent OCR spawn failures should not be retried.');
}

async function testPdfParserDiagnostics() {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const { extractTextFromPdf } = await import('../dist/plugins/document-reader/document-plugin.js');
  const diagnosticSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => undefined;
    process.nextTick(() => {
      child.stderr.end('Syntax Error: synthetic missing trailer dictionary');
      child.stdout.end();
      setImmediate(() => child.emit('close', 1));
    });
    return child;
  };
  await assert.rejects(
    extractTextFromPdf(pdfBytes('malformed file'), { pdftotextSpawn: diagnosticSpawn, disableQpdfRepair: true }),
    /The PDF could not be read by Poppler: Syntax Error: synthetic missing trailer dictionary/,
    'PDF index failures should retain a short sanitized parser diagnostic for troubleshooting.'
  );
}

async function main() {
  const [{ initDatabase, db }, { CourseMaterialService, isLikelyCourseDrillAnswer }, { createCourseMaterialsPlugin }, { GoogleDriveAdapter, GOOGLE_PDF_MIME }, { pluginRegistry }, { isStudyBuddyRequest, shouldSearchCourseMaterials }, { appendStudyReminder }, { planVoiceNoteReply, prepareVoiceNoteReply }, { styleAdapter }, { vectorStore }] = await Promise.all([
    import('../dist/memory/db.js'),
    import('../dist/plugins/course-materials/course-material-service.js'),
    import('../dist/plugins/course-materials/course-materials-plugin.js'),
    import('../dist/plugins/course-materials/google-drive-adapter.js'),
    import('../dist/plugins/registry.js'),
    import('../dist/agent/study-intent.js'),
    import('../dist/agent/study-reminder.js'),
    import('../dist/core/voice-note-policy.js'),
    import('../dist/learning/style-adapter.js'),
    import('../dist/learning/vector-store.js'),
  ]);
  await initDatabase();
  testAppsScriptBridgeErrorHandling();
  await testGoogleDriveAdapter();
  await testAppsScriptDriveAdapter();
  await testOcrProcessSpawnRetry();
  await testPdfParserDiagnostics();
  const { documentReaderPlugin } = await import('../dist/plugins/document-reader/document-plugin.js');
  await pluginRegistry.registerPlugin(documentReaderPlugin);
  const { webSearchPlugin } = await import('../dist/plugins/web-search/search-plugin.js');
  await pluginRegistry.registerPlugin(webSearchPlugin);

  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const fileA = { id: `course_a_${suffix}`, name: `CSC 301 Algorithms ${suffix}.pdf`, mimeType: GOOGLE_PDF_MIME, modifiedTime: '2026-12-01T10:00:00Z', md5Checksum: 'a1' };
  const fileB = { id: `course_b_${suffix}`, name: `CSC 302 Databases ${suffix}.pdf`, mimeType: GOOGLE_PDF_MIME, modifiedTime: '2026-12-01T10:00:00Z', md5Checksum: 'b1' };
  const fileC = { id: `course_c_${suffix}`, name: `Lecture 01 ${suffix}.pdf`, coursePath: 'IFT 201', mimeType: GOOGLE_PDF_MIME, modifiedTime: '2026-12-01T10:00:00Z', md5Checksum: 'c1' };
  const fileD = { id: `course_d_${suffix}`, name: `Lecture 01 ${suffix}.pdf`, coursePath: 'IFT 206', mimeType: GOOGLE_PDF_MIME, modifiedTime: '2026-12-01T10:00:00Z', md5Checksum: 'd1' };
  fileA.coursePath = 'CSC 301';
  fileB.coursePath = 'CSC 302';
  let driveFiles = [fileA, fileB, fileC, fileD];
  let downloadCalls = 0;
  let extractionMode = 'normal';
  let failDownloadId = null;
  const fakeDrive = {
    isConfigured: () => true,
    listCoursePdfs: async () => driveFiles,
    downloadPdf: async (file) => {
      downloadCalls++;
      if (file.id === failDownloadId) throw new Error('simulated Drive download failure');
      return Buffer.from(file.id === fileA.id ? 'algorithms-v1'
        : file.id === fileB.id ? 'databases-v1'
        : file.id === fileC.id ? 'ift201-v1'
        : file.id === fileD.id ? 'ift206-v1'
        : 'unexpected');
    },
  };
  const extract = async (buffer) => {
    if (extractionMode === 'throw') throw new Error('simulated PDF extraction failure');
    if (buffer.toString() === 'algorithms-v1') return '[Page 1]\nBinary search repeatedly halves a sorted search interval. Its time complexity is O(log n).\n\n[Page 2]\nEach comparison discards half of the remaining search space.';
    if (buffer.toString() === 'algorithms-v2') return '[Page 1]\nThe revised lecture defines binary search as a divide and conquer algorithm for sorted arrays.';
    if (buffer.toString() === 'ift201-v1') return '[Page 1]\nThe IFT 201 lecture describes how startups validate a business idea by testing a small product with early customers.';
    if (buffer.toString() === 'ift206-v1') return '[Page 1]\nThe IFT 206 lecture introduces web design, page layout, and browser-based interfaces.';
    return '[Page 5]\nDatabase normalization organizes relational data to reduce duplication and update anomalies. First normal form requires atomic values.';
  };
  const service = new CourseMaterialService(fakeDrive, extract, () => 0);
  const initial = await service.syncFromDrive();
  assert.equal(initial.listed, 4);
  assert.equal(initial.downloaded, 4);
  assert.equal(initial.indexed, 4);
  assert.equal(initial.downloadFailures, 0);
  const initialStatuses = await service.getSyncFileStatuses();
  assert.equal(initialStatuses.length, 4);
  assert.equal(initialStatuses.find((status) => status.fileId === fileC.id).coursePath, 'IFT 201');
  assert(initialStatuses.every((status) => status.downloadStatus === 'downloaded' && status.indexStatus === 'indexed'),
    'Successfully downloaded and indexed PDFs should be visible in persistent sync status.');
  const binaryResults = await service.search('Explain binary search and why the search interval halves', 4);
  assert(binaryResults.length > 0);
  assert.equal(binaryResults[0].fileId, fileA.id);
  assert.equal(binaryResults[0].pageStart, 1);
  assert.match(binaryResults[0].text, /halves a sorted search interval/);
  assert((await service.getRelevantContext('What is binary search?')).includes(`${fileA.coursePath} / ${fileA.name} (p. 1)`));
  assert.equal((await service.search('how to bake a chocolate cake', 4)).length, 0,
    'Unrelated queries must not return a weak semantic/hash collision as evidence.');
  const courseResults = await service.search('IFT 201 startups', 4);
  assert(courseResults.length > 0);
  assert(courseResults.every((result) => result.fileId === fileC.id && result.coursePath === 'IFT 201'),
    'A course-code query must use the matching Drive course folder and exclude neighboring course PDFs.');
  assert.equal((await service.search('IFT 201 web design', 4)).length, 0,
    'A topic match from another course must not leak into a code-specific search.');
  assert.equal((await service.search('IFT 201', 4))[0].fileId, fileC.id,
    'A course-code-only query should still surface indexed material from that course folder.');
  assert.deepEqual((await service.listDocuments('IFT 201')).map((file) => file.fileId), [fileC.id],
    'Folder scope lookup should match the indexed course path and exclude adjacent courses.');
  assert.equal((await service.resolveDocument(fileA.name)).kind, 'found');
  assert.equal((await service.resolveDocument(`IFT 201 / ${fileC.name}`)).kind, 'found',
    'A PDF can be resolved by its folder path plus filename even when the filename has no course code.');
  assert.equal((await service.resolveDocument('IFT 201')).kind, 'found');
  assert.equal((await service.resolveDocument('CSC')).kind, 'ambiguous');
  const summarySource = await service.getSummarySource(fileA.name);
  assert.equal(summarySource.kind, 'found');
  assert.equal(summarySource.source.complete, true);
  assert.match(summarySource.source.text, /binary search repeatedly halves/i);
  assert.match(summarySource.source.text, /Page 2/);
  const randomStudySource = await service.getRandomStudySource();
  assert.equal(randomStudySource.name, fileA.name, 'The injected random source should make drill selection testable and repeatable.');
  const courseScopedStudySource = await service.getRandomStudySource('IFT 201');
  assert.equal(courseScopedStudySource.fileId, fileC.id,
    'A course-scoped drill should choose from that course folder rather than an unrelated PDF.');
  await service.setPendingStudyDrill(`drill-test-${suffix}`, randomStudySource);
  assert.equal((await service.getPendingStudyDrill(`drill-test-${suffix}`)).fileName, fileA.name);
  assert.equal(await service.getPendingStudyDrill(`drill-test-${suffix}`, Date.now() + 25 * 60 * 60 * 1000), null,
    'A pending drill must expire instead of being applied to unrelated future messages.');
  await service.clearPendingStudyDrill(`drill-test-${suffix}`);

  const unchanged = await service.syncFromDrive();
  assert.equal(unchanged.skipped, 4);
  assert.equal(downloadCalls, 4, 'Unchanged Drive PDFs should not be downloaded again.');

  const wordFile = {
    id: `course_word_${suffix}`,
    name: `ENT 211 Handout ${suffix}.docx`,
    coursePath: 'ENT 211',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: 8,
    modifiedTime: '2026-12-02T10:00:00Z',
    md5Checksum: 'word-v1',
  };
  const wordDrive = {
    isConfigured: () => true,
    listCoursePdfs: async () => [wordFile],
    downloadPdf: async (file) => {
      assert.equal(file.mimeType, wordFile.mimeType, 'The Word ingestion path should pass the DOCX MIME type through the Drive adapter.');
      return Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    },
  };
  const wordService = new CourseMaterialService(wordDrive, async () => {
    throw new Error('DOCX ingestion must use the Word extractor rather than Poppler.');
  }, () => 0, () => 'ENT 211 discusses entrepreneurship, opportunity recognition, and small business planning.');
  const wordSync = await wordService.syncWordDocumentsFromDrive();
  assert.deepEqual({ listed: wordSync.listed, downloaded: wordSync.downloaded, indexed: wordSync.indexed, removed: wordSync.removed },
    { listed: 1, downloaded: 1, indexed: 1, removed: 0 });
  assert.match((await wordService.getRelevantContext('ENT 211 opportunity recognition')), /ENT 211 Handout/);
  assert.match((await wordService.getRelevantContext('ENT 211 opportunity recognition')), /opportunity recognition/);
  assert((await service.listDocuments()).some((file) => file.fileId === fileA.id),
    'A DOCX-only sync must not prune PDF documents that were absent from that filtered sync inventory.');

  fileC.coursePath = 'IFT 201 / Week 1';
  const movedFolder = await service.syncFromDrive();
  assert.equal(movedFolder.skipped, 4, 'Moving a Drive PDF between folders should not force a byte-for-byte re-download.');
  assert.equal((await service.listDocuments()).find((file) => file.fileId === fileC.id).coursePath, 'IFT 201 / Week 1',
    'A folder move should refresh the persisted course path even when the PDF checksum is unchanged.');
  assert.equal((await service.getSyncFileStatuses()).find((file) => file.fileId === fileC.id).coursePath, 'IFT 201 / Week 1');
  assert.equal(downloadCalls, 4, 'Folder-only metadata changes should reuse already indexed content.');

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
  assert.equal(docsBeforeRemoval.length, 4);
  driveFiles = [fileB, fileC, fileD];
  const removal = await service.syncFromDrive();
  assert.equal(removal.removed, 1);
  assert.equal((await service.listDocuments()).length, 3);
  driveFiles = [previousFile, fileB, fileC, fileD];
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
  assert(!(await namesFor('Explain binary search')).includes('search_course_materials'),
    'A general academic question must not assume a matching course exists in Drive.');
  assert(!(await namesFor('Quiz me on photosynthesis')).includes('start_course_drill'),
    'A general subject quiz must not be grounded in an unrelated indexed course.');
  assert((await namesFor('Send me the CSC 301 Algorithms PDF')).includes('send_course_pdf'));
  assert((await namesFor('Which course PDFs are available?')).includes('list_course_pdfs'));
  assert((await namesFor('Sync the course materials from Drive')).includes('sync_course_materials'));
  assert((await namesFor('Index the Word documents from Drive')).includes('sync_course_word_documents'));
  assert((await namesFor('Summarize the CSC 301 Algorithms PDF in simple terms')).includes('summarize_course_pdf'));
  const attachedPdfTools = await namesFor('Summarize this PDF in simple terms');
  assert(attachedPdfTools.includes('read_document'));
  assert(!attachedPdfTools.includes('summarize_course_pdf'), 'An attached generic PDF should use the document reader, not look up a Drive course file.');
  assert((await namesFor('Quiz me with a random CSC 301 exam question')).includes('start_course_drill'));
  assert((await namesFor('Show the Drive course PDF sync status and downloaded files')).includes('course_pdf_sync_status'));
  const ownerContext = { senderJid: '2348108574293@s.whatsapp.net', senderName: 'Ademola', chatJid: `course-test-${suffix}@s.whatsapp.net`, isGroup: false, sock: { sendMessage: async () => ({ key: { id: 'ack-pdf' } }) } };
  const { buildCourseConversationContext } = await import('../dist/agent/course-context.js');
  const { applyCourseScopeToToolArguments } = await import('../dist/agent/course-context.js');
  const { isExplicitWebLookupRequest, requiresCurrentWebEvidence } = await import('../dist/agent/query-intent.js');
  const { extractCourseSelection } = await import('../dist/agent/study-intent.js');
  const initialTopicQuestion = 'We want to study UIL IFT 201 today. What topics are under the course?';
  const initialTopicContext = buildCourseConversationContext(initialTopicQuestion);
  assert.equal(initialTopicContext.shouldSearch, true, 'A course-code topic question should route to indexed course materials.');
  assert.equal(initialTopicContext.activeCourseCode, 'IFT 201');
  assert.equal(requiresCurrentWebEvidence(initialTopicQuestion), false, 'A temporal word in an indexed-course question must not independently trigger web search.');
  assert.equal(isExplicitWebLookupRequest(initialTopicQuestion), false, 'A course question mentioning “today” is not an explicit web search.');
  const topicFollowUp = buildCourseConversationContext('What topics are under the course?', [initialTopicQuestion]);
  assert.equal(topicFollowUp.shouldSearch, true, 'Topic-list follow-ups should inherit the active course scope.');
  assert.match(topicFollowUp.query, /IFT 201/i);
  const pdfListFollowUp = buildCourseConversationContext('List the PDFs under it', [initialTopicQuestion]);
  assert.equal(pdfListFollowUp.shouldSearch, true, 'A PDF-list follow-up should inherit the active course scope.');
  const pdfListFollowUpTools = await pluginRegistry.getRelevantToolDefinitions('List the PDFs under it', false, ownerContext.chatJid, pdfListFollowUp);
  assert(pdfListFollowUpTools.some((tool) => tool.function.name === 'list_course_pdfs'),
    'A follow-up asking to list PDFs must expose the course inventory tool.');
  const indexedPdfFollowUp = buildCourseConversationContext('The one you have in your index', ['Send me IFT 211 PDF']);
  assert.equal(indexedPdfFollowUp.shouldSearch, true, 'An indexed-file clarification must retain the explicit course context.');
  assert.equal(indexedPdfFollowUp.activeCourseCode, 'IFT 211');
  const indexedPdfFollowUpTools = await pluginRegistry.getRelevantToolDefinitions(
    'The one you have in your index', false, ownerContext.chatJid, indexedPdfFollowUp,
  );
  assert(indexedPdfFollowUpTools.some((tool) => tool.function.name === 'send_course_pdf'),
    'An index clarification after a PDF-send request must expose the original send action.');
  assert(!indexedPdfFollowUpTools.some((tool) => tool.function.name === 'send_message_to_contact'));
  const scopedSendArgs = applyCourseScopeToToolArguments('send_course_pdf', { file_name: 'PDF' }, indexedPdfFollowUp);
  assert.match(scopedSendArgs.file_name, /IFT 211/i, 'PDF send lookup must inherit the active course scope.');
  const courseBundleTools = await pluginRegistry.getRelevantToolDefinitions('Give me the indexed course bundle', false, ownerContext.chatJid, topicFollowUp);
  assert(courseBundleTools.some((tool) => tool.function.name === 'list_course_pdfs'),
    'An indexed-course-bundle request must expose the inventory tool.');
  const scopedSearchArgs = applyCourseScopeToToolArguments('search_course_materials', { query: 'What topics are under the course?' }, topicFollowUp);
  assert.match(scopedSearchArgs.query, /IFT 201/i, 'Search calls must retain the active course when the model omits it.');
  const scopedListArgs = applyCourseScopeToToolArguments('list_course_pdfs', {}, topicFollowUp);
  assert.equal(scopedListArgs.course_or_folder, 'IFT 201', 'Course listing calls must be scoped from conversation context.');
  const modelNamedScopedListArgs = applyCourseScopeToToolArguments('list_course_pdfs', { course_name: 'UIL IFT 201' }, pdfListFollowUp);
  assert.equal(modelNamedScopedListArgs.course_name, 'UIL IFT 201', 'Model course_name scope must be preserved and accepted as a list alias.');
  const topicTools = await pluginRegistry.getRelevantToolDefinitions(initialTopicQuestion, false, undefined, initialTopicContext);
  const topicToolNames = topicTools.map((tool) => tool.function.name);
  assert(topicToolNames.includes('search_course_materials'), 'Course-topic questions should expose indexed search.');
  assert(topicToolNames.includes('list_course_pdfs'), 'Course-topic questions should expose a scoped index inventory check.');
  assert(!topicToolNames.includes('web_search'), 'The word “today” must not displace course retrieval with web search.');
  const explicitWebCourseTools = await pluginRegistry.getRelevantToolDefinitions('Search the web for the latest IFT 201 syllabus today', false, undefined, initialTopicContext);
  assert(explicitWebCourseTools.some((tool) => tool.function.name === 'web_search'), 'An explicit web request should keep live web search available.');
  const followUp = buildCourseConversationContext('Summarize from its page one', [
    'Let us study IFT 201 and start with startups.',
    'All of these PDFs are under the UIL-IFT 201 folder.',
  ]);
  assert.equal(followUp.shouldSearch, true);
  assert.equal(followUp.activeCourseCode, 'IFT 201');
  assert((await service.search(followUp.query, 4)).some((result) => result.fileId === fileC.id),
    'A short follow-up should retrieve the matching PDF using its recent course code and topic.');
  const followUpNames = (await pluginRegistry.getRelevantToolDefinitions('Summarize from its page one', false, ownerContext.chatJid, followUp))
    .map((tool) => tool.function.name);
  assert(followUpNames.includes('search_course_materials'), 'Course follow-ups should keep indexed search exposed.');
  assert(followUpNames.includes('summarize_course_pdf'), 'A short summary follow-up should expose the course summary action.');
  assert(followUpNames.includes('list_course_pdfs'), 'A short summary follow-up should expose course file lookup for resolution.');
  const folderFollowUp = buildCourseConversationContext('Check the next PDF in the folder and summarize it', [
    'We are working on IFT 201.',
    'All these PDFs are under the UIL-IFT 201 folder.',
  ]);
  const folderFollowUpNames = (await pluginRegistry.getRelevantToolDefinitions('Check the next PDF in the folder and summarize it', false, ownerContext.chatJid, folderFollowUp))
    .map((tool) => tool.function.name);
  assert(folderFollowUpNames.includes('list_course_pdfs'), 'Folder follow-ups should expose a folder-scoped listing.');
  assert(folderFollowUpNames.includes('summarize_course_pdf'), 'Folder follow-ups requesting a summary should expose the summary tool.');
  assert.equal(buildCourseConversationContext('Thanks', ['We are studying IFT 201.']).shouldSearch, false,
    'Generic acknowledgements should not pull course evidence just because a course was discussed earlier.');
  assert.equal(pluginRegistry.resolveAlias('tool.list_course_pdfs'), 'list_course_pdfs');
  assert.equal(pluginRegistry.resolveAlias('tool:list_course_pdfs'), 'list_course_pdfs');
  const searchTool = plugin.tools.find((tool) => tool.name === 'search_course_materials');
  const searchResult = await searchTool.execute({ query: 'what does binary search do' }, ownerContext);
  assert.equal(searchResult.success, true);
  assert.match(searchResult.message, /page 1/i);
  const topicOverviewResult = await searchTool.execute({ query: 'What topics are under the course IFT 201?' }, ownerContext);
  assert.equal(topicOverviewResult.success, true);
  assert.match(topicOverviewResult.message, /course document\(s\) are indexed for IFT 201/i,
    'A lexical miss should check and report indexed course documents before claiming the course is missing.');
  assert.match(topicOverviewResult.data, /IFT 201 \/ .*Lecture 01/);
  assert.match(topicOverviewResult.data, /startups validate a business idea/i,
    'The bounded course overview should return factual, page-labelled text from the indexed PDF.');
  assert.doesNotMatch(topicOverviewResult.message, /re-upload/i);
  const listTool = plugin.tools.find((tool) => tool.name === 'list_course_pdfs');
  const scopedList = await listTool.execute({ course_or_folder: 'IFT 201' }, ownerContext);
  assert.equal(scopedList.data.count, 1);
  assert.match(scopedList.message, /IFT 201/i);
  assert.doesNotMatch(scopedList.message, /IFT 206/);
  const scopedListAlias = await listTool.execute({ folder: 'IFT 201' }, ownerContext);
  assert.equal(scopedListAlias.data.count, 1, 'The folder argument alias should retain course scope.');
  const scopedCourseNameAlias = await listTool.execute({ course_name: 'UIL IFT 201' }, ownerContext);
  assert.equal(scopedCourseNameAlias.data.count, 1, 'The course_name argument alias must list the requested course PDFs.');
  const unindexedCourseList = await listTool.execute({ course_or_folder: 'PHY 101' }, ownerContext);
  assert.match(unindexedCourseList.message, /Information Technology \(IT\) course materials only/i);
  assert.match(unindexedCourseList.message, /provide\/upload.*live web search.*general explanation/i);
  const unindexedCourseSearch = await searchTool.execute({ query: 'What topics are covered in PHY 101?' }, ownerContext);
  assert.match(unindexedCourseSearch.message, /Information Technology \(IT\) course materials only/i,
    'A scoped course miss should explain index limits and ask before starting another study mode.');
  const summaryTool = plugin.tools.find((tool) => tool.name === 'summarize_course_pdf');
  const summaryResult = await summaryTool.execute({ file_name: fileA.name }, ownerContext);
  assert.equal(summaryResult.success, true);
  assert.match(summaryResult.message, /plain language/i);
  assert.match(summaryResult.data, /Page 1/);
  const scopedSummary = await summaryTool.execute({ course_folder: 'IFT 201' }, ownerContext);
  assert.equal(scopedSummary.success, true, 'A one-file course folder can be summarized without repeating its filename.');
  assert.match(scopedSummary.data, /IFT 201/);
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
  assert.match(statusResult.message, /Searchable course materials/);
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

  // Study nudges rotate but are limited to one per chat in a 24-hour window.
  const reminderChat = `study-reminder-${suffix}@s.whatsapp.net`;
  await db.prepare('DELETE FROM study_reminder_history WHERE chat_jid = ?').run(reminderChat);
  const reminderNow = Date.now();
  const firstNudge = await appendStudyReminder('First course answer', reminderChat, reminderNow);
  assert.match(firstNudge, /📚 Study nudge:/, 'The first qualifying study reply can include a nudge.');
  const repeatedNudge = await appendStudyReminder('Another course answer', reminderChat, reminderNow + 60 * 60 * 1000);
  assert.doesNotMatch(repeatedNudge, /Study nudge:/, 'Replies inside the cooldown must not append another study nudge.');
  const nextDayNudge = await appendStudyReminder('Next day course answer', reminderChat, reminderNow + 25 * 60 * 60 * 1000);
  assert.match(nextDayNudge, /📚 Study nudge:/, 'A later study reply can receive a nudge after the daily cooldown.');
  assert.equal((await appendStudyReminder('Already nudged 📚 Study nudge: go revise', reminderChat, reminderNow + 26 * 60 * 60 * 1000)).match(/Study nudge:/g).length, 1);

  const concurrentChat = `study-reminder-concurrent-${suffix}@s.whatsapp.net`;
  const concurrentReplies = await Promise.all([
    appendStudyReminder('Concurrent answer one', concurrentChat, reminderNow),
    appendStudyReminder('Concurrent answer two', concurrentChat, reminderNow),
  ]);
  assert.equal(concurrentReplies.filter((reply) => /Study nudge:/.test(reply)).length, 1,
    'Concurrent replies must reserve at most one nudge for the chat cooldown.');
  assert.equal(isStudyBuddyRequest('What does my CSC 301 course PDF say?'), true);
  assert.equal(isStudyBuddyRequest('Explain binary search'), true);
  assert.equal(isStudyBuddyRequest('What does CSC301 cover?'), true);
  assert.equal(isStudyBuddyRequest('What is the current Bitcoin price?'), false);
  assert.equal(shouldSearchCourseMaterials('Explain recursion for my assignment'), false,
    'An assignment mention alone must not search the shared Drive index.');
  assert.equal(shouldSearchCourseMaterials('Explain recursion'), false,
    'A general academic explanation should be answered from model knowledge, not assumed to belong to a Drive course.');
  assert.equal(shouldSearchCourseMaterials('Explain recursion from my lecture notes'), true,
    'A clear request to use lecture notes should search Drive.');
  assert.equal(shouldSearchCourseMaterials('What does CSC 301 cover?'), true,
    'A named course code is a sufficiently explicit Drive scope.');
  assert.equal(shouldSearchCourseMaterials('Give me the indexed course bundle'), true,
    'A request for the indexed course bundle is an explicit Drive request.');
  assert.equal(extractCourseSelection('I want to study Physics 101 today'), 'Physics 101',
    'The selected course should be extracted without conversational time words.');
  assert.equal(isStudyBuddyRequest('Explain recursion'), true,
    'General study intent remains available for conversational study features without triggering Drive search.');
  assert.equal(shouldSearchCourseMaterials('Explain why Bitcoin is volatile'), false,
    'Unrelated explanations must not trigger private course-PDF search.');
  const generalAcademicContext = buildCourseConversationContext('Explain binary search');
  assert.equal(generalAcademicContext.shouldSearch, false, 'A general academic topic with no course source must not activate course retrieval.');
  assert.equal(generalAcademicContext.hasActiveCourse, false, 'A generic academic topic must not invent an active Drive course.');
  const courseFollowUpContext = buildCourseConversationContext('Summarize from its page one', ['We are studying IFT 201 from the indexed course PDFs.']);
  assert.equal(courseFollowUpContext.shouldSearch, true, 'A clear follow-up should retain the explicitly identified course source.');
  const changedCourseContext = buildCourseConversationContext('I want to study Economics 201', ['We were studying IFT 201 from the indexed course PDFs.']);
  assert.equal(changedCourseContext.requestedCourse, 'Economics 201');
  assert.equal(changedCourseContext.activeCourseCode, '', 'A non-IT course name must not be mislabeled as an IT course code.');
  assert.equal(changedCourseContext.activeCourse, 'Economics 201');
  assert.equal(changedCourseContext.shouldSearch, true, 'A newly selected course must replace the previous course context.');
  const changedCourseTools = (await pluginRegistry.getRelevantToolDefinitions('I want to study Economics 201', false, ownerContext.chatJid, changedCourseContext))
    .map((tool) => tool.function.name);
  assert(changedCourseTools.includes('search_course_materials') && changedCourseTools.includes('list_course_pdfs'),
    'A newly selected course must be checked explicitly against the indexed course inventory.');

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
  await db.prepare('DELETE FROM study_reminder_history WHERE chat_jid = ?').run(concurrentChat);
  await db.prepare('DELETE FROM dialogue_exemplars WHERE chat_jid = ?').run(`academic-test-${suffix}`);
  await db.prepare('DELETE FROM course_document_chunks WHERE drive_file_id LIKE ?').run(`course_%_${suffix}`);
  await db.prepare('DELETE FROM course_documents WHERE drive_file_id LIKE ?').run(`course_%_${suffix}`);
  await db.prepare('DELETE FROM course_sync_file_status WHERE drive_file_id LIKE ?').run(`course_%_${suffix}`);
  await db.prepare('DELETE FROM course_study_drill_sessions WHERE chat_jid LIKE ?').run(`course-test-${suffix}%`);
  const coveragePaddingId = `coverage_padding_${suffix}`;
  const coverageTargetId = `coverage_target_${suffix}`;
  await db.prepare(`INSERT INTO course_documents
    (drive_file_id, name, course_path, mime_type, chunk_count, indexed_at)
    VALUES (?, ?, '', ?, 8001, ?)`)
    .run(coveragePaddingId, `AAA Search Coverage Padding ${suffix}.pdf`, GOOGLE_PDF_MIME, Date.now());
  await db.prepare(`INSERT INTO course_documents
    (drive_file_id, name, course_path, mime_type, chunk_count, indexed_at)
    VALUES (?, ?, 'Coverage Course', ?, 1, ?)`)
    .run(coverageTargetId, `ZZZ Coverage Target ${suffix}.pdf`, GOOGLE_PDF_MIME, Date.now());
  const paddingEmbedding = Buffer.from(vectorStore.embed('padding segment')).toString('base64');
  for (let offset = 0; offset < 8001; offset += 100) {
    const batch = Array.from({ length: Math.min(100, 8001 - offset) }, (_, index) => offset + index);
    const placeholders = batch.map(() => '(?, ?, 1, 1, ?, ?)').join(', ');
    const values = batch.flatMap((chunkIndex) => [coveragePaddingId, chunkIndex, `Padding filler chunk ${chunkIndex}.`, paddingEmbedding]);
    await db.prepare(`INSERT INTO course_document_chunks (drive_file_id, chunk_index, page_start, page_end, text, embedding) VALUES ${placeholders}`).run(...values);
  }
  const targetEmbedding = Buffer.from(vectorStore.embed('rare coverage needletoken')).toString('base64');
  await db.prepare(`INSERT INTO course_document_chunks (drive_file_id, chunk_index, page_start, page_end, text, embedding)
    VALUES (?, 0, 1, 1, ?, ?)`)
    .run(coverageTargetId, 'Rare coverage needletoken is explained in this indexed section.', targetEmbedding);
  const coverageResults = await service.search('needletoken course coverage', 4);
  assert(coverageResults.some((result) => result.fileId === coverageTargetId),
    'Search must reach matching chunks after 8,000 earlier alphabetical chunks.');
  await db.prepare('DELETE FROM course_document_chunks WHERE drive_file_id IN (?, ?)').run(coveragePaddingId, coverageTargetId);
  await db.prepare('DELETE FROM course_documents WHERE drive_file_id IN (?, ?)').run(coveragePaddingId, coverageTargetId);
  await pluginRegistry.unregisterPlugin('DocumentReader');
  await pluginRegistry.unregisterPlugin('CourseMaterials');
  console.log('✅ Course materials: Google Drive and Apps Script adapters, nested listing, grounded indexing, PDF delivery, owner sync, reminders, academic style, and direct voice-note replies verified.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
