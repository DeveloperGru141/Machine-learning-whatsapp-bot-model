import { CourseDriveSource, DriveCourseFile, GOOGLE_DOC_MIME, GOOGLE_PDF_MIME, WORD_DOCX_MIME } from './google-drive-adapter.js';

const MAX_BRIDGE_PDF_BYTES = 75 * 1024 * 1024;
const MAX_INLINE_PDF_BYTES = 10 * 1024 * 1024;
const PDF_CHUNK_BYTES = 1 * 1024 * 1024;
// Accept replies from the previously deployed 4 MiB chunk bridge during rollout.
const MAX_COMPATIBLE_PDF_CHUNK_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 90_000;
const MAX_REQUEST_ATTEMPTS = 3;
const MAX_BRIDGE_FILES = 500;

function cleanCoursePath(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .split('/')
    .map((segment) => segment.replace(/[\\\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 180))
    .filter(Boolean)
    .join(' / ')
    .slice(0, 1200);
}

function bridgeErrorCode(value: unknown): string {
  const code = typeof value === 'string' ? value : '';
  return /^[a-z][a-z0-9_-]{0,39}$/i.test(code) ? code : 'invalid_response';
}

function isRetryableNetworkFailure(error: unknown): boolean {
  const errorLike = error as { name?: unknown; cause?: { code?: unknown } } | null;
  const name = typeof errorLike?.name === 'string' ? errorLike.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const causeCode = errorLike?.cause?.code;
  const code = typeof causeCode === 'string' ? causeCode : '';
  return error instanceof TypeError && (
    /fetch failed|network error|timed? ?out|terminated/i.test(error.message)
    || ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)
  );
}

function isRetryableBridgeFailure(error: unknown): boolean {
  const message = String((error as Error)?.message || error || '');
  return /\((?:drive_quota|drive_read_failed|request_failed)\)\.?$/.test(message);
}

function waitBeforeRetry(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
}

interface AppsScriptDriveAdapterOptions {
  endpoint: string;
  token: string;
  folderId: string;
  fetchImpl?: typeof fetch;
}

interface AppsScriptResponse {
  ok?: boolean;
  error?: string;
  files?: Array<DriveCourseFile & { mimeType: string }>;
  complete?: boolean;
  mimeType?: string;
  dataBase64?: string;
  totalBytes?: number;
  offset?: number;
  chunkBytes?: number;
}

/** Drive adapter for a token-gated Google Apps Script web app; no Cloud Console key required. */
export class AppsScriptDriveAdapter implements CourseDriveSource {
  private readonly fetchImpl: typeof fetch;
  private lastListingComplete = true;

  constructor(private readonly options: AppsScriptDriveAdapterOptions) {
    this.fetchImpl = options.fetchImpl || fetch;
  }

  private getEndpoint(): URL {
    let endpoint: URL;
    try {
      endpoint = new URL(this.options.endpoint);
    } catch {
      throw new Error('Google Apps Script URL is invalid.');
    }
    if (endpoint.origin !== 'https://script.google.com' || !/^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(endpoint.pathname)) {
      throw new Error('Google Apps Script URL must be an HTTPS deployed web-app /exec URL.');
    }
    return endpoint;
  }

  public isConfigured(): boolean {
    if (!this.options.token || !/^[A-Za-z0-9_-]{5,200}$/.test(this.options.folderId)) return false;
    try {
      this.getEndpoint();
      return true;
    } catch {
      return false;
    }
  }

  public isLastListingComplete(): boolean {
    return this.lastListingComplete;
  }

  private async request(payload: Record<string, unknown>): Promise<AppsScriptResponse> {
    for (let attempt = 0; attempt < MAX_REQUEST_ATTEMPTS; attempt++) {
      let response: Response;
      try {
        response = await this.fetchImpl(this.getEndpoint(), {
          method: 'POST',
          redirect: 'follow',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...payload, token: this.options.token, folderId: this.options.folderId }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        if (attempt + 1 >= MAX_REQUEST_ATTEMPTS || !isRetryableNetworkFailure(error)) throw error;
        await waitBeforeRetry(attempt);
        continue;
      }

      if (!response.ok) {
        if ([408, 429, 500, 502, 503, 504].includes(response.status) && attempt + 1 < MAX_REQUEST_ATTEMPTS) {
          await waitBeforeRetry(attempt);
          continue;
        }
        throw new Error(`Google Apps Script Drive bridge returned HTTP ${response.status}.`);
      }
      const finalUrl = response.url ? new URL(response.url) : this.getEndpoint();
      if (finalUrl.protocol !== 'https:' || !['script.google.com', 'script.googleusercontent.com'].includes(finalUrl.hostname)) {
        throw new Error('Google Apps Script returned an unexpected response host.');
      }
      let result: AppsScriptResponse;
      try {
        result = await response.json() as AppsScriptResponse;
      } catch {
        if (attempt + 1 < MAX_REQUEST_ATTEMPTS) {
          await waitBeforeRetry(attempt);
          continue;
        }
        throw new Error('Google Apps Script returned an invalid JSON response.');
      }
      if (!result || result.ok !== true) {
        const error = new Error(`Google Apps Script rejected the Drive request (${bridgeErrorCode(result?.error)}).`);
        if (attempt + 1 < MAX_REQUEST_ATTEMPTS && isRetryableBridgeFailure(error)) {
          await waitBeforeRetry(attempt);
          continue;
        }
        throw error;
      }
      return result;
    }
    throw new Error('Google Apps Script Drive bridge returned no response.');
  }

  public async listCoursePdfs(): Promise<DriveCourseFile[]> {
    const response = await this.request({ action: 'list' });
    if (!Array.isArray(response.files)) throw new Error('Google Apps Script returned no Drive file list.');
    const files: DriveCourseFile[] = [];
    for (const item of response.files) {
      if (!item || typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{5,200}$/.test(item.id)) continue;
      if (item.mimeType !== GOOGLE_PDF_MIME && item.mimeType !== GOOGLE_DOC_MIME && item.mimeType !== WORD_DOCX_MIME) continue;
      files.push({
        id: item.id,
        name: String(item.name || 'course-material.pdf').slice(0, 500),
        mimeType: item.mimeType,
        coursePath: cleanCoursePath(item.coursePath),
        size: Number.isFinite(Number(item.size)) ? Number(item.size) : undefined,
        modifiedTime: typeof item.modifiedTime === 'string' ? item.modifiedTime : undefined,
        md5Checksum: typeof item.md5Checksum === 'string' ? item.md5Checksum : undefined,
        webViewLink: typeof item.webViewLink === 'string' ? item.webViewLink : undefined,
      });
      if (files.length >= MAX_BRIDGE_FILES) break;
    }
    this.lastListingComplete = response.complete !== false && files.length < MAX_BRIDGE_FILES;
    return files;
  }

  public async downloadCourseFile(file: Pick<DriveCourseFile, 'id' | 'mimeType' | 'size'>): Promise<Buffer> {
    if (!/^[A-Za-z0-9_-]{5,200}$/.test(file.id)) throw new Error('Google Drive returned an invalid file identifier.');
    if (file.mimeType !== GOOGLE_PDF_MIME && file.mimeType !== GOOGLE_DOC_MIME && file.mimeType !== WORD_DOCX_MIME) {
      throw new Error('Only PDFs, DOCX files, and native Google Docs can be downloaded as course materials.');
    }
    if (file.mimeType === GOOGLE_PDF_MIME && Number(file.size) > MAX_INLINE_PDF_BYTES) {
      return this.downloadPdfInChunks(file.id, Number(file.size));
    }

    try {
      const response = await this.request({ action: 'download', fileId: file.id });
      const expectedMime = file.mimeType === GOOGLE_DOC_MIME ? GOOGLE_PDF_MIME : file.mimeType;
      if (response.mimeType !== expectedMime || typeof response.dataBase64 !== 'string') {
        throw new Error('Google Apps Script did not return the requested course file.');
      }
      const bytes = Buffer.from(response.dataBase64, 'base64');
      if (file.mimeType !== GOOGLE_DOC_MIME) this.validateExpectedSize(bytes, file.size);
      return file.mimeType === WORD_DOCX_MIME ? this.validateWord(bytes) : this.validatePdf(bytes);
    } catch (error) {
      // A stale/missing size field should not force a large PDF back into the
      // old single-response limit. Retry through bounded chunks when the bridge
      // explicitly reports that the inline response is too large.
      if (file.mimeType === GOOGLE_PDF_MIME && /pdf_size_limit|inline bridge limit/i.test(String((error as Error)?.message || error))) {
        return this.downloadPdfInChunks(file.id, Number(file.size));
      }
      throw error;
    }
  }

  public downloadPdf(file: Pick<DriveCourseFile, 'id' | 'mimeType' | 'size'>): Promise<Buffer> {
    if (file.mimeType !== GOOGLE_PDF_MIME && file.mimeType !== GOOGLE_DOC_MIME) {
      throw new Error('Only PDFs and native Google Docs can be downloaded as course PDFs.');
    }
    return this.downloadCourseFile(file);
  }

  private async downloadPdfInChunks(fileId: string, expectedSize?: number): Promise<Buffer> {
    let totalBytes: number | undefined;
    let offset = 0;
    let pdf: Buffer | undefined;

    while (totalBytes === undefined || offset < totalBytes) {
      const response = await this.request({ action: 'download_chunk', fileId, offset, chunkBytes: PDF_CHUNK_BYTES });
      if (response.mimeType !== GOOGLE_PDF_MIME || typeof response.dataBase64 !== 'string') {
        throw new Error('Google Apps Script returned an invalid PDF chunk.');
      }
      const responseTotalBytes = response.totalBytes;
      if (typeof responseTotalBytes !== 'number' || !Number.isSafeInteger(responseTotalBytes) || responseTotalBytes <= 0 ||
          responseTotalBytes > MAX_BRIDGE_PDF_BYTES || response.offset !== offset) {
        throw new Error('Google Apps Script returned invalid PDF chunk metadata.');
      }
      if (Number.isSafeInteger(expectedSize) && expectedSize! > 0 && responseTotalBytes !== expectedSize) {
        throw new Error('The Drive PDF size changed after it was listed; sync it again.');
      }
      if (totalBytes === undefined) {
        totalBytes = responseTotalBytes;
        pdf = Buffer.alloc(totalBytes);
      } else if (responseTotalBytes !== totalBytes) {
        throw new Error('The Drive PDF changed while it was being downloaded.');
      }

      if (totalBytes === undefined || pdf === undefined) {
        throw new Error('Google Apps Script returned invalid PDF chunk metadata.');
      }
      const chunk = Buffer.from(response.dataBase64, 'base64');
      const remainingBytes = totalBytes - offset;
      const expectedBytes = Math.min(PDF_CHUNK_BYTES, remainingBytes);
      // Older deployed bridges ignore chunkBytes and return their fixed 4 MiB range.
      if (chunk.length === 0 || chunk.length > Math.min(MAX_COMPATIBLE_PDF_CHUNK_BYTES, remainingBytes) ||
          (typeof response.chunkBytes === 'number' && response.chunkBytes !== chunk.length) ||
          (chunk.length < expectedBytes && offset + chunk.length < totalBytes)) {
        throw new Error('Google Apps Script returned an incomplete PDF chunk.');
      }
      chunk.copy(pdf!, offset);
      offset += chunk.length;
    }

    return this.validatePdf(pdf!);
  }

  private validateExpectedSize(pdf: Buffer, expectedSize: unknown): void {
    const size = Number(expectedSize);
    if (Number.isSafeInteger(size) && size > 0 && pdf.length !== size) {
      throw new Error(`Downloaded PDF byte count mismatch (Drive lists ${size}, received ${pdf.length}).`);
    }
  }

  private validatePdf(pdf: Buffer): Buffer {
    if (pdf.length === 0 || pdf.length > MAX_BRIDGE_PDF_BYTES) {
      throw new Error('Course PDF exceeds the Apps Script bridge size limit.');
    }
    if (pdf.subarray(0, 1024).indexOf(Buffer.from('%PDF-')) < 0) {
      throw new Error('Google Apps Script did not return a valid PDF file.');
    }
    return pdf;
  }

  private validateWord(docx: Buffer): Buffer {
    if (docx.length === 0 || docx.length > MAX_BRIDGE_PDF_BYTES) {
      throw new Error('Course DOCX exceeds the Apps Script bridge size limit.');
    }
    if (docx.length < 4 || docx.readUInt32LE(0) !== 0x04034b50) throw new Error('Google Apps Script did not return a valid DOCX file.');
    return docx;
  }
}
