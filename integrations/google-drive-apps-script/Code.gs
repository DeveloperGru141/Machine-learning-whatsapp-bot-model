const COURSE_FOLDER_ID = 'REPLACE_WITH_THE_DEPARTMENT_COURSE_FOLDER_ID';
const DRIVE_PDF_MIME = 'application/pdf';
const DRIVE_DOC_MIME = 'application/vnd.google-apps.document';
const DRIVE_DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
const MAX_FILES = 500;
const MAX_FOLDERS = 500;
const MAX_SCANNED_ITEMS = 5000;
const MAX_PDF_BYTES = 75 * 1024 * 1024;
const MAX_INLINE_PDF_BYTES = 10 * 1024 * 1024;
const MAX_PDF_CHUNK_BYTES = 1 * 1024 * 1024;
const COURSE_FILE_CACHE_SECONDS = 3600;

/** Run once from the Apps Script editor after replacing COURSE_FOLDER_ID. */
function setupCourseDriveBridge() {
  if (!/^[A-Za-z0-9_-]{5,200}$/.test(COURSE_FOLDER_ID) || COURSE_FOLDER_ID.startsWith('REPLACE_')) {
    throw new Error('Replace COURSE_FOLDER_ID with the department folder ID before setup.');
  }
  const folder = DriveApp.getFolderById(COURSE_FOLDER_ID);
  folder.getName(); // Validate that the signed-in account can read this folder.

  const token = Array.from({ length: 4 }, () => Utilities.getUuid().replace(/-/g, '')).join('');
  PropertiesService.getScriptProperties().setProperties({
    COURSE_DRIVE_FOLDER_ID: COURSE_FOLDER_ID,
    COURSE_DRIVE_BRIDGE_TOKEN: token,
  }, true);
  console.log('Copy this generated value into Render as GOOGLE_DRIVE_APPS_SCRIPT_TOKEN: ' + token);
  console.log('Do not share the token or put it in this script source.');
}

/** Run once from the Apps Script editor to authorize Drive byte-range requests. */
function authorizeCourseDriveRangeDownloads() {
  const folderId = PropertiesService.getScriptProperties().getProperty('COURSE_DRIVE_FOLDER_ID') || '';
  if (!folderId) throw new Error('Run setupCourseDriveBridge before authorizing Drive range downloads.');
  const response = UrlFetchApp.fetch(
    'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(folderId) + '?fields=id',
    { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true }
  );
  if (response.getResponseCode() !== 200) {
    throw new Error('Drive range authorization check failed (HTTP ' + response.getResponseCode() + ').');
  }
  console.log('Drive byte-range download access is authorized.');
}

function doGet() {
  return jsonOutput({ ok: false, error: 'post_required' });
}

function doPost(event) {
  let action = 'parse';
  try {
    const raw = event && event.postData && event.postData.contents;
    if (typeof raw !== 'string' || raw.length > 2048) return jsonOutput({ ok: false, error: 'invalid_request' });
    const request = JSON.parse(raw);
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      return jsonOutput({ ok: false, error: 'invalid_request' });
    }
    const properties = PropertiesService.getScriptProperties();
    const expectedToken = properties.getProperty('COURSE_DRIVE_BRIDGE_TOKEN') || '';
    const folderId = properties.getProperty('COURSE_DRIVE_FOLDER_ID') || '';
    if (!expectedToken || typeof request.token !== 'string' || !constantTimeEqual(request.token, expectedToken)) {
      return jsonOutput({ ok: false, error: 'unauthorized' });
    }
    if (!folderId || request.folderId !== folderId) return jsonOutput({ ok: false, error: 'invalid_folder' });

    action = typeof request.action === 'string' ? request.action : 'unknown';
    if (request.action === 'list') return jsonOutput({ ok: true, ...listCourseFiles(folderId) });
    if (request.action === 'download') {
      if (typeof request.fileId !== 'string' || !/^[A-Za-z0-9_-]{5,200}$/.test(request.fileId)) {
        return jsonOutput({ ok: false, error: 'invalid_file' });
      }
      return jsonOutput({ ok: true, ...downloadCourseFile(folderId, request.fileId) });
    }
    if (request.action === 'download_chunk') {
      if (typeof request.fileId !== 'string' || !/^[A-Za-z0-9_-]{5,200}$/.test(request.fileId) ||
          !Number.isSafeInteger(request.offset) || request.offset < 0 ||
          (request.chunkBytes !== undefined && (!Number.isSafeInteger(request.chunkBytes) ||
            request.chunkBytes < 1 || request.chunkBytes > MAX_PDF_CHUNK_BYTES))) {
        return jsonOutput({ ok: false, error: 'invalid_file' });
      }
      return jsonOutput({ ok: true, ...downloadCoursePdfChunk(folderId, request.fileId, request.offset, request.chunkBytes) });
    }
    return jsonOutput({ ok: false, error: 'unsupported_action' });
  } catch (error) {
    const errorCode = safeBridgeErrorCode(error);
    console.error('Course Drive bridge request failed during ' + action + ' (' + errorCode + ').');
    return jsonOutput({ ok: false, error: errorCode });
  }
}

function safeBridgeErrorCode(error) {
  const message = String(error && error.message || '').toLowerCase();
  if (/^(drive_lookup_failed|drive_parent_lookup_failed|drive_metadata_failed|drive_read_failed|drive_quota|drive_permission|drive_file_unavailable|file_outside_folder|invalid_file|pdf_size_limit|unsupported_file)$/.test(message)) return message;
  if (message === 'invalid_file') return 'invalid_file';
  if (message === 'drive_file_unavailable' || isUnavailableDriveFileError(error)) return 'drive_file_unavailable';
  if (message.indexOf('outside the configured course folder') >= 0) return 'file_outside_folder';
  if (message.indexOf('inline bridge limit') >= 0 || message.indexOf('75 mib bridge limit') >= 0 || message.indexOf('too large') >= 0) return 'pdf_size_limit';
  if (message.indexOf('only pdf files') >= 0 || message.indexOf('supported') >= 0) return 'unsupported_file';
  if (message.indexOf('permission') >= 0 || message.indexOf('access denied') >= 0 || message.indexOf('not authorized') >= 0 || message.indexOf('insufficient privileges') >= 0) return 'drive_permission';
  if (message.indexOf('quota') >= 0 || message.indexOf('rate limit') >= 0 || message.indexOf('too many times') >= 0) return 'drive_quota';
  if (message.indexOf('getblob') >= 0 || message.indexOf('could not convert') >= 0 || message.indexOf('unable to export') >= 0 || message.indexOf('failed to read') >= 0) return 'drive_read_failed';
  return 'request_failed';
}

function listCourseFiles(rootFolderId) {
  const pending = [{ id: rootFolderId, coursePath: '' }];
  const visited = {};
  const files = [];
  let scannedItems = 0;
  let complete = true;

  scan: while (pending.length > 0 && Object.keys(visited).length < MAX_FOLDERS && files.length < MAX_FILES) {
    const current = pending.shift();
    const folderId = current.id;
    if (visited[folderId]) continue;
    visited[folderId] = true;
    const folder = DriveApp.getFolderById(folderId);
    const iterator = folder.getFiles();
    while (iterator.hasNext()) {
      scannedItems++;
      if (scannedItems > MAX_SCANNED_ITEMS) {
        complete = false;
        break scan;
      }
      const file = iterator.next();
      const mimeType = file.getMimeType();
      if (mimeType !== DRIVE_PDF_MIME && mimeType !== DRIVE_DOC_MIME && mimeType !== DRIVE_DOCX_MIME) continue;
      files.push({
        id: file.getId(),
        name: file.getName().slice(0, 500),
        mimeType: mimeType,
        coursePath: current.coursePath,
        size: file.getSize(),
        modifiedTime: file.getLastUpdated().toISOString(),
        webViewLink: file.getUrl(),
      });
      if (files.length >= MAX_FILES) {
        complete = false;
        break scan;
      }
    }

    const childFolders = folder.getFolders();
    while (childFolders.hasNext()) {
      scannedItems++;
      if (scannedItems > MAX_SCANNED_ITEMS) {
        complete = false;
        break scan;
      }
      const child = childFolders.next();
      if (!visited[child.getId()]) {
        const segment = child.getName().replace(/[\/\\\u0000-\u001f\u007f]/g, '／').trim().slice(0, 180);
        const coursePath = [current.coursePath, segment].filter(Boolean).join(' / ').slice(0, 1200);
        pending.push({ id: child.getId(), coursePath: coursePath });
      }
    }
  }
  if (pending.length > 0) complete = false;
  files.sort((left, right) => left.name.localeCompare(right.name));
  cacheListedCourseFiles(rootFolderId, files);
  return { files: files, complete: complete };
}

function downloadCourseFile(rootFolderId, fileId) {
  const file = getCourseFile(rootFolderId, fileId);
  let originalMimeType;
  try {
    originalMimeType = file.getMimeType();
  } catch (error) {
    throw new Error(classifyBridgeFailure(error, 'drive_metadata_failed'));
  }
  if (originalMimeType !== DRIVE_PDF_MIME && originalMimeType !== DRIVE_DOC_MIME && originalMimeType !== DRIVE_DOCX_MIME) {
    throw new Error('Only PDF files, DOCX files, and Google Docs are supported.');
  }
  const outputMimeType = originalMimeType === DRIVE_DOC_MIME ? DRIVE_PDF_MIME : originalMimeType;
  let bytes;
  try {
    const blob = originalMimeType === DRIVE_DOC_MIME
      ? file.getAs(DRIVE_PDF_MIME).setName(file.getName() + '.pdf')
      : file.getBlob();
    bytes = blob.getBytes();
  } catch (error) {
    throw new Error(classifyBridgeFailure(error, 'drive_read_failed'));
  }
  if (bytes.length === 0 || bytes.length > MAX_INLINE_PDF_BYTES) throw new Error('Course file exceeds the inline bridge limit.');
  return {
    mimeType: outputMimeType,
    dataBase64: Utilities.base64Encode(bytes),
  };
}

// Compatibility wrapper for editor-side diagnostics that still use the old helper name.
function downloadCoursePdf(rootFolderId, fileId) {
  return downloadCourseFile(rootFolderId, fileId);
}

function downloadCoursePdfChunk(rootFolderId, fileId, offset, requestedChunkBytes) {
  const file = getCourseFile(rootFolderId, fileId);
  let originalMimeType;
  let size;
  try {
    originalMimeType = file.getMimeType();
    size = file.getSize();
  } catch (error) {
    throw new Error(classifyBridgeFailure(error, 'drive_metadata_failed'));
  }
  if (originalMimeType !== DRIVE_PDF_MIME) throw new Error('Only PDF files support chunked downloads.');
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_PDF_BYTES) {
    throw new Error(size > MAX_PDF_BYTES ? 'Course PDF exceeds the 75 MiB bridge limit.' : 'Course PDF size is unavailable.');
  }
  if (offset >= size) throw new Error('invalid_file');

  const chunkBytes = Number.isSafeInteger(requestedChunkBytes) && requestedChunkBytes > 0
    ? Math.min(requestedChunkBytes, MAX_PDF_CHUNK_BYTES)
    : MAX_PDF_CHUNK_BYTES;
  const end = Math.min(offset + chunkBytes, size) - 1;
  let response;
  try {
    response = UrlFetchApp.fetch(
      'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + '?alt=media',
      {
        headers: {
          Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
          Range: 'bytes=' + offset + '-' + end,
        },
        muteHttpExceptions: true,
      }
    );
  } catch (error) {
    throw new Error(classifyBridgeFailure(error, 'drive_read_failed'));
  }
  const status = response.getResponseCode();
  if (status === 401 || status === 403) throw new Error('drive_permission');
  if (status === 404) throw new Error('drive_file_unavailable');
  if (status === 429) throw new Error('drive_quota');
  if (status !== 206) throw new Error('drive_read_failed');
  const chunk = response.getContent();
  if (!chunk || chunk.length !== end - offset + 1) throw new Error('drive_read_failed');
  return {
    mimeType: DRIVE_PDF_MIME,
    totalBytes: size,
    offset: offset,
    chunkBytes: chunk.length,
    dataBase64: Utilities.base64Encode(chunk),
  };
}

function courseFileCacheKey(rootFolderId) {
  return 'course_file_ids_' + rootFolderId;
}

function cacheListedCourseFiles(rootFolderId, files) {
  try {
    const ids = JSON.stringify(files.map(function(file) { return file.id; }));
    // CacheService caps a value at 100 KB; stay below that limit with margin.
    if (ids.length <= 90000) {
      CacheService.getScriptCache().put(courseFileCacheKey(rootFolderId), ids, COURSE_FILE_CACHE_SECONDS);
    }
  } catch (error) {
    console.warn('Could not cache the verified course Drive file list.');
  }
}

function isFileInRecentCourseListing(rootFolderId, fileId) {
  try {
    const rawIds = CacheService.getScriptCache().get(courseFileCacheKey(rootFolderId));
    if (!rawIds) return false;
    const ids = JSON.parse(rawIds);
    return Array.isArray(ids) && ids.indexOf(fileId) >= 0;
  } catch (error) {
    return false;
  }
}

function getCourseFile(rootFolderId, fileId) {
  if (typeof rootFolderId !== 'string' || !/^[A-Za-z0-9_-]{5,200}$/.test(rootFolderId) ||
      typeof fileId !== 'string' || !/^[A-Za-z0-9_-]{5,200}$/.test(fileId)) {
    throw new Error('invalid_file');
  }
  let file;
  try {
    file = DriveApp.getFileById(fileId);
  } catch (error) {
    throw new Error(classifyBridgeFailure(error, 'drive_lookup_failed'));
  }
  // The list endpoint has already traversed the configured root. Its short-lived
  // allow-list avoids relying on incomplete parent metadata for shared Drive files.
  if (isFileInRecentCourseListing(rootFolderId, fileId)) return file;
  const pending = [];
  const visited = {};
  let checked = 0;
  try {
    const parents = file.getParents();
    while (parents.hasNext()) pending.push(parents.next());
    while (pending.length > 0 && checked < MAX_FOLDERS) {
      const folder = pending.shift();
      const parentId = folder.getId();
      if (parentId === rootFolderId) return file;
      if (visited[parentId]) continue;
      visited[parentId] = true;
      checked++;
      const grandparents = folder.getParents();
      while (grandparents.hasNext()) pending.push(grandparents.next());
    }
  } catch (error) {
    throw new Error(classifyBridgeFailure(error, 'drive_parent_lookup_failed'));
  }
  throw new Error('File is outside the configured course folder.');
}

function classifyBridgeFailure(error, fallbackCode) {
  const code = safeBridgeErrorCode(error);
  return code === 'request_failed' ? fallbackCode : code;
}

function constantTimeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

function isUnavailableDriveFileError(error) {
  const message = String(error && error.message || '').toLowerCase();
  return message.indexOf('invalid argument: id') >= 0 ||
    message.indexOf('file not found') >= 0 ||
    message.indexOf('no item with the given id') >= 0 ||
    message.indexOf('does not exist') >= 0;
}

function jsonOutput(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}
