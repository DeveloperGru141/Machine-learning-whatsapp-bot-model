import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createSign } from 'node:crypto';

export const GOOGLE_PDF_MIME = 'application/pdf';
export const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';
export const WORD_DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const MAX_DRIVE_FILES = 500;
const MAX_DRIVE_FOLDERS = 500;
const MAX_DRIVE_LISTING_ENTRIES = 5_000;
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_WORD_BYTES = 25 * 1024 * 1024;

export interface DriveCourseFile {
  id: string;
  name: string;
  mimeType: string;
  /** Folder path relative to the configured department folder, with course folders first. */
  coursePath?: string;
  size?: number;
  modifiedTime?: string;
  md5Checksum?: string;
  webViewLink?: string;
}

interface ServiceAccountCredentials {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

interface GoogleDriveAdapterOptions {
  folderId: string;
  credentialsFile: string;
  fetchImpl?: typeof fetch;
  credentialLoader?: () => Promise<ServiceAccountCredentials>;
  now?: () => number;
  maxFiles?: number;
}

export interface CourseDriveSource {
  isConfigured(): boolean;
  listCoursePdfs(): Promise<DriveCourseFile[]>;
  downloadPdf(file: Pick<DriveCourseFile, 'id' | 'mimeType' | 'size'>): Promise<Buffer>;
  downloadCourseFile?(file: Pick<DriveCourseFile, 'id' | 'mimeType' | 'size'>): Promise<Buffer>;
  isLastListingComplete?(): boolean;
}

function base64Url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

function validateFileId(fileId: string): string {
  if (!/^[A-Za-z0-9_-]{5,200}$/.test(fileId)) throw new Error('Google Drive returned an invalid file identifier.');
  return fileId;
}

function safeFolderSegment(value: string): string {
  return value.replace(/[\/\\\u0000-\u001f\u007f]/g, '／').trim().slice(0, 180);
}

async function readBounded(response: Response, limit: number): Promise<Buffer> {
  const declaredLength = Number(response.headers.get('content-length') || 0);
  if (declaredLength > limit) throw new Error('Course file exceeds the configured download size limit.');
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > limit) throw new Error('Course file exceeds the configured download size limit.');
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new Error('Course file exceeds the configured download size limit.');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/** Minimal, read-only Google Drive v3 adapter using a service account. */
export class GoogleDriveAdapter implements CourseDriveSource {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly maxFiles: number;
  private cachedToken: { value: string; expiresAt: number } | null = null;
  private tokenRequest: Promise<string> | null = null;
  private lastListingComplete = true;

  constructor(private readonly options: GoogleDriveAdapterOptions) {
    this.fetchImpl = options.fetchImpl || fetch;
    this.now = options.now || Date.now;
    this.maxFiles = options.maxFiles ?? MAX_DRIVE_FILES;
  }

  public isConfigured(): boolean {
    return Boolean(this.options.folderId && (
      this.options.credentialLoader || (this.options.credentialsFile && existsSync(this.options.credentialsFile))
    ));
  }

  public isLastListingComplete(): boolean {
    return this.lastListingComplete;
  }

  private async loadCredentials(): Promise<ServiceAccountCredentials> {
    const credentials = this.options.credentialLoader
      ? await this.options.credentialLoader()
      : JSON.parse(await fs.readFile(this.options.credentialsFile, 'utf8')) as ServiceAccountCredentials;
    if (!credentials?.client_email || !credentials?.private_key) {
      throw new Error('Google Drive service-account credentials are missing client_email or private_key.');
    }
    return credentials;
  }

  private async getAccessToken(): Promise<string> {
    if (this.cachedToken && this.cachedToken.expiresAt - this.now() > 60_000) return this.cachedToken.value;
    if (this.tokenRequest) return this.tokenRequest;

    this.tokenRequest = (async () => {
      const credentials = await this.loadCredentials();
      const issuedAt = Math.floor(this.now() / 1000);
      const tokenUri = credentials.token_uri || TOKEN_ENDPOINT;
      if (tokenUri !== TOKEN_ENDPOINT) throw new Error('Google service-account token_uri must use the Google OAuth endpoint.');
      const jwtHeader = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const jwtClaims = base64Url(JSON.stringify({
        iss: credentials.client_email,
        scope: DRIVE_SCOPE,
        aud: TOKEN_ENDPOINT,
        iat: issuedAt,
        exp: issuedAt + 3600,
      }));
      const unsigned = `${jwtHeader}.${jwtClaims}`;
      const signer = createSign('RSA-SHA256');
      signer.update(unsigned);
      signer.end();
      const assertion = `${unsigned}.${signer.sign(credentials.private_key).toString('base64url')}`;

      const response = await this.fetchImpl(TOKEN_ENDPOINT, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Google OAuth token request failed with HTTP ${response.status}.`);
      const token = await response.json() as { access_token?: string; expires_in?: number };
      if (!token.access_token || typeof token.access_token !== 'string') throw new Error('Google OAuth returned no access token.');
      this.cachedToken = {
        value: token.access_token,
        expiresAt: this.now() + Math.max(60, Number(token.expires_in) || 3600) * 1000,
      };
      return token.access_token;
    })();

    try {
      return await this.tokenRequest;
    } finally {
      this.tokenRequest = null;
    }
  }

  private async driveFetch(url: URL): Promise<Response> {
    if (url.origin !== 'https://www.googleapis.com' || !url.pathname.startsWith('/drive/v3/')) {
      throw new Error('Refusing an unexpected Google Drive API URL.');
    }
    const token = await this.getAccessToken();
    return this.fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
  }

  public async listCoursePdfs(): Promise<DriveCourseFile[]> {
    if (!this.options.folderId || !/^[A-Za-z0-9_-]{5,200}$/.test(this.options.folderId)) {
      throw new Error('GOOGLE_DRIVE_FOLDER_ID is missing or invalid.');
    }
    this.lastListingComplete = true;
    const files: DriveCourseFile[] = [];
    const folders: Array<{ id: string; coursePath: string }> = [
      { id: validateFileId(this.options.folderId), coursePath: '' },
    ];
    const visitedFolders = new Set<string>();
    const supportedTypes = new Set([GOOGLE_PDF_MIME, GOOGLE_DOC_MIME, WORD_DOCX_MIME]);
    let scannedEntries = 0;

    // Walk nested folders too, so departments can organize materials by course.
    scanFolders: while (folders.length > 0 && files.length < this.maxFiles && visitedFolders.size < MAX_DRIVE_FOLDERS) {
      const parent = folders.shift()!;
      const parentId = parent.id;
      if (visitedFolders.has(parentId)) continue;
      visitedFolders.add(parentId);
      let pageToken = '';
      const query = `trashed = false and '${parentId}' in parents and (mimeType = '${GOOGLE_PDF_MIME}' or mimeType = '${GOOGLE_DOC_MIME}' or mimeType = '${WORD_DOCX_MIME}' or mimeType = 'application/vnd.google-apps.folder')`;

      do {
        const url = new URL(`${DRIVE_API}/files`);
        url.searchParams.set('q', query);
        url.searchParams.set('pageSize', '100');
        url.searchParams.set('orderBy', 'name');
        url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,modifiedTime,md5Checksum,webViewLink)');
        url.searchParams.set('supportsAllDrives', 'true');
        url.searchParams.set('includeItemsFromAllDrives', 'true');
        if (pageToken) url.searchParams.set('pageToken', pageToken);
        const response = await this.driveFetch(url);
        if (!response.ok) throw new Error(`Google Drive file listing failed with HTTP ${response.status}.`);
        const payload = await response.json() as { files?: DriveCourseFile[]; nextPageToken?: string };
        const pageFiles = Array.isArray(payload.files) ? payload.files : [];
        for (const item of pageFiles) {
          scannedEntries++;
          if (scannedEntries > MAX_DRIVE_LISTING_ENTRIES) {
            this.lastListingComplete = false;
            break scanFolders;
          }
          if (!item || typeof item.id !== 'string' || typeof item.name !== 'string') continue;
          const id = validateFileId(item.id);
          if (item.mimeType === 'application/vnd.google-apps.folder') {
            if (!visitedFolders.has(id)) {
              const segment = safeFolderSegment(item.name);
              folders.push({
                id,
                coursePath: [parent.coursePath, segment].filter(Boolean).join(' / ').slice(0, 1200),
              });
            }
          } else if (supportedTypes.has(item.mimeType || '')) {
            files.push({
              ...item,
              id,
              name: item.name.slice(0, 500),
              coursePath: parent.coursePath,
            });
            if (files.length >= this.maxFiles) {
              this.lastListingComplete = false;
              break scanFolders;
            }
          }
        }
        pageToken = files.length < this.maxFiles ? (payload.nextPageToken || '') : '';
      } while (pageToken);
    }
    if (folders.length > 0) this.lastListingComplete = false;
    return files;
  }

  public async downloadCourseFile(file: Pick<DriveCourseFile, 'id' | 'mimeType' | 'size'>): Promise<Buffer> {
    const id = validateFileId(file.id);
    const endpoint = file.mimeType === GOOGLE_DOC_MIME
      ? `${DRIVE_API}/files/${encodeURIComponent(id)}/export`
      : `${DRIVE_API}/files/${encodeURIComponent(id)}`;
    const url = new URL(endpoint);
    const expectedMime = file.mimeType === GOOGLE_DOC_MIME ? GOOGLE_PDF_MIME : file.mimeType;
    if (file.mimeType === GOOGLE_DOC_MIME) url.searchParams.set('mimeType', GOOGLE_PDF_MIME);
    else if (file.mimeType === GOOGLE_PDF_MIME || file.mimeType === WORD_DOCX_MIME) url.searchParams.set('alt', 'media');
    else throw new Error('Only PDFs, DOCX files, and native Google Docs can be downloaded as course materials.');

    const response = await this.driveFetch(url);
    if (!response.ok) throw new Error(`Google Drive course file download failed with HTTP ${response.status}.`);
    const buffer = await readBounded(response, file.mimeType === WORD_DOCX_MIME ? MAX_WORD_BYTES : MAX_PDF_BYTES);
    if (expectedMime === GOOGLE_PDF_MIME && buffer.subarray(0, 1024).indexOf(Buffer.from('%PDF-')) < 0) {
      throw new Error('Google Drive did not return a valid PDF file.');
    }
    return buffer;
  }

  public downloadPdf(file: Pick<DriveCourseFile, 'id' | 'mimeType' | 'size'>): Promise<Buffer> {
    if (file.mimeType !== GOOGLE_PDF_MIME && file.mimeType !== GOOGLE_DOC_MIME) {
      throw new Error('Only PDFs and native Google Docs can be downloaded as course PDFs.');
    }
    return this.downloadCourseFile(file);
  }
}
