import { CourseDriveSource, DriveCourseFile, GOOGLE_DOC_MIME, GOOGLE_PDF_MIME } from './google-drive-adapter.js';

const MAX_BRIDGE_PDF_BYTES = 10 * 1024 * 1024;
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
  const causeCode = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  const code = typeof causeCode === 'string' ? causeCode : '';
  return error instanceof TypeError && (
    /fetch failed|network error/i.test(error.message)
    || ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)
  );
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
    let response: Response | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        response = await this.fetchImpl(this.getEndpoint(), {
          method: 'POST',
          redirect: 'follow',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...payload, token: this.options.token, folderId: this.options.folderId }),
          signal: AbortSignal.timeout(60_000),
        });
        break;
      } catch (error) {
        if (attempt > 0 || !isRetryableNetworkFailure(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    if (!response) throw new Error('Google Apps Script Drive bridge returned no response.');
    if (!response.ok) throw new Error(`Google Apps Script Drive bridge returned HTTP ${response.status}.`);
    const finalUrl = response.url ? new URL(response.url) : this.getEndpoint();
    if (finalUrl.protocol !== 'https:' || !['script.google.com', 'script.googleusercontent.com'].includes(finalUrl.hostname)) {
      throw new Error('Google Apps Script returned an unexpected response host.');
    }
    const result = await response.json() as AppsScriptResponse;
    if (!result || result.ok !== true) {
      throw new Error(`Google Apps Script rejected the Drive request (${bridgeErrorCode(result?.error)}).`);
    }
    return result;
  }

  public async listCoursePdfs(): Promise<DriveCourseFile[]> {
    const response = await this.request({ action: 'list' });
    if (!Array.isArray(response.files)) throw new Error('Google Apps Script returned no Drive file list.');
    const files: DriveCourseFile[] = [];
    for (const item of response.files) {
      if (!item || typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{5,200}$/.test(item.id)) continue;
      if (item.mimeType !== GOOGLE_PDF_MIME && item.mimeType !== GOOGLE_DOC_MIME) continue;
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

  public async downloadPdf(file: Pick<DriveCourseFile, 'id' | 'mimeType'>): Promise<Buffer> {
    if (!/^[A-Za-z0-9_-]{5,200}$/.test(file.id)) throw new Error('Google Drive returned an invalid file identifier.');
    if (file.mimeType !== GOOGLE_PDF_MIME && file.mimeType !== GOOGLE_DOC_MIME) {
      throw new Error('Only PDF files and native Google Docs can be downloaded as course PDFs.');
    }
    const response = await this.request({ action: 'download', fileId: file.id });
    if (response.mimeType !== GOOGLE_PDF_MIME || typeof response.dataBase64 !== 'string') {
      throw new Error('Google Apps Script did not return a PDF file.');
    }
    const pdf = Buffer.from(response.dataBase64, 'base64');
    if (pdf.length === 0 || pdf.length > MAX_BRIDGE_PDF_BYTES) throw new Error('Course PDF exceeds the Apps Script bridge size limit.');
    if (pdf.subarray(0, 1024).indexOf(Buffer.from('%PDF-')) < 0) throw new Error('Google Apps Script did not return a valid PDF file.');
    return pdf;
  }
}
