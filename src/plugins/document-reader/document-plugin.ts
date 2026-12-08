import { spawn } from 'node:child_process';
import { chown, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { IPlugin, BotTool, ExecutionContext, ToolResult } from '../types.js';
import { unwrapMessage } from '../../core/normalizer.js';
import { downloadMediaMessageBounded } from '../../security/media-limits.js';

const MAX_DOCUMENT_BYTES = 12 * 1024 * 1024;
const MAX_PDF_PAGES = 100;
const MAX_PDF_OUTPUT_BYTES = 2 * 1024 * 1024;
const PDF_PROCESS_TIMEOUT_MS = 20_000;
const MAX_DOCX_XML_BYTES = 8 * 1024 * 1024;
const MAX_DOCUMENT_TEXT_CHARS = 10_000;

export interface PdfExtractionLimits {
  maxPages?: number;
  maxOutputBytes?: number;
  timeoutMs?: number;
  maxOcrPages?: number;
  ocrTimeoutMs?: number;
  /** Test seam for OCR output; production uses Poppler + Tesseract. */
  ocrPageExtractor?: (buffer: Buffer, pageNumber: number, timeoutMs: number) => Promise<string>;
  /** Test seam for deterministic Poppler failure diagnostics. */
  pdftotextSpawn?: typeof spawn;
  /** Test seam for repairing structurally damaged PDFs; production uses qpdf. */
  qpdfRepair?: (buffer: Buffer) => Promise<Buffer>;
  /** Test seam for MuPDF's independent xref/trailer reconstruction fallback. */
  mutoolRepair?: (buffer: Buffer) => Promise<Buffer>;
  /** Internal recursion guard after a single recovery attempt. */
  disableQpdfRepair?: boolean;
}

const TRANSIENT_SPAWN_ERRORS = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM']);

function safeErrorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{2,20}$/.test(code) ? code : undefined;
}

export async function runBoundedCommand(
  command: string,
  args: string[],
  timeoutMs: number,
  maxOutputBytes: number,
  spawnImpl: typeof spawn = spawn
): Promise<Buffer> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await runBoundedCommandOnce(command, args, timeoutMs, maxOutputBytes, spawnImpl);
    } catch (error) {
      const code = safeErrorCode(error);
      if (!code || !TRANSIENT_SPAWN_ERRORS.has(code) || attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 120 * (attempt + 1)));
    }
  }
}

function runBoundedCommandOnce(
  command: string,
  args: string[],
  timeoutMs: number,
  maxOutputBytes: number,
  spawnImpl: typeof spawn
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const runUnprivileged = typeof process.getuid === 'function' && process.getuid() === 0;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnImpl(command, args, {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        env: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          LANG: 'C.UTF-8',
          HOME: '/tmp',
          TMPDIR: '/tmp',
          OMP_THREAD_LIMIT: '1',
          OMP_NUM_THREADS: '1',
        },
        ...(runUnprivileged ? { uid: 65534, gid: 65534 } : {}),
      });
    } catch (error) {
      reject(error);
      return;
    }
    const chunks: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    let timedOut = false;
    let outputExceeded = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(Buffer.concat(chunks, outputBytes));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref?.();
    if (!child.stdout) {
      finish(new Error('PDF OCR process did not expose an output stream.'));
      return;
    }
    child.stdout.on('data', (chunk: Buffer) => {
      const remaining = maxOutputBytes - outputBytes;
      if (remaining > 0) {
        const bounded = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        chunks.push(bounded);
        outputBytes += bounded.length;
      }
      if (chunk.length > remaining) {
        outputExceeded = true;
        child.kill('SIGKILL');
      }
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      const code = safeErrorCode(error);
      const failure = error.code === 'ENOENT'
        ? new Error(command === 'tesseract'
          ? `PDF OCR is unavailable on this server${code ? ` (${code})` : ''}.`
          : `PDF OCR image rendering is unavailable on this server${code ? ` (${code})` : ''}.`)
        : new Error(`The PDF OCR process could not be started${code ? ` (${code})` : ''}.`);
      if (code) (failure as NodeJS.ErrnoException).code = code;
      finish(failure);
    });
    child.on('close', (code) => {
      if (timedOut) return finish(new Error('PDF OCR reached its time limit.'));
      if (outputExceeded) return finish(new Error('PDF OCR output exceeded its safety limit.'));
      if (code !== 0) return finish(new Error('PDF OCR could not read one of the scanned pages.'));
      finish();
    });
  });
}

async function extractScannedPageWithTesseract(
  pdfPath: string,
  tempDir: string,
  pageNumber: number,
  timeoutMs: number
): Promise<string> {
  const prefix = path.join(tempDir, `page-${pageNumber}`);
  await runBoundedCommand('pdftoppm', [
    '-f', String(pageNumber), '-l', String(pageNumber), '-singlefile', '-scale-to', '2000', '-gray', '-png', pdfPath, prefix,
  ], Math.min(timeoutMs, 20_000), 1024);
  const pngPath = `${prefix}.png`;
  return (await runBoundedCommand('tesseract', [pngPath, 'stdout', '-l', 'eng', '--psm', '3'], timeoutMs, 200_000))
    .toString('utf8').replace(/\s+/g, ' ').trim();
}

function pageNeedsOcr(text: string): boolean {
  const clean = text.trim();
  const words = clean.match(/[\p{L}\p{N}]{2,}/gu) || [];
  return clean.length < 30 || words.length < 3;
}

function cleanPdfParserDiagnostic(buffer: Buffer): string {
  return buffer.toString('utf8')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 360);
}

async function rewritePdfWithTool(buffer: Buffer, command: 'qpdf' | 'mutool'): Promise<Buffer> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'wa-pdf-repair-'));
  try {
    if (typeof process.getuid === 'function' && process.getuid() === 0) await chown(tempDir, 65534, 65534);
    const sourcePath = path.join(tempDir, 'source.pdf');
    const repairedPath = path.join(tempDir, 'repaired.pdf');
    await writeFile(sourcePath, buffer, { mode: 0o600 });
    if (typeof process.getuid === 'function' && process.getuid() === 0) await chown(sourcePath, 65534, 65534);
    await new Promise<void>((resolve, reject) => {
      const runUnprivileged = typeof process.getuid === 'function' && process.getuid() === 0;
      let child: ReturnType<typeof spawn>;
      try {
        const args = command === 'qpdf'
          ? ['--warning-exit-0', sourcePath, repairedPath]
          : ['clean', '-gggg', sourcePath, repairedPath];
        child = spawn(command, args, {
          stdio: ['ignore', 'ignore', 'ignore'],
          windowsHide: true,
          env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: '/tmp', TMPDIR: '/tmp' },
          ...(runUnprivileged ? { uid: 65534, gid: 65534 } : {}),
        });
      } catch (error) {
        reject(error);
        return;
      }
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(new Error('PDF structural recovery reached its time limit.'));
      }, 20_000);
      timer.unref?.();
      child.on('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ENOENT'
        ? new Error(`${command} PDF recovery is unavailable on this server.`)
        : new Error('The damaged PDF could not be recovered.')));
      child.on('close', (code) => code === 0
        ? finish()
        : finish(new Error(`${command} could not recover the PDF structure.`)));
    });
    const repaired = await import('node:fs/promises').then(({ readFile: read }) => read(repairedPath));
    if (repaired.length === 0 || repaired.length > 30 * 1024 * 1024 || !repaired.subarray(0, 1024).includes(Buffer.from('%PDF-'))) {
      throw new Error('QPDF returned an invalid or oversized repaired PDF.');
    }
    return repaired;
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function recoverPdfStructure(buffer: Buffer, limits: PdfExtractionLimits): Promise<{ buffer: Buffer; method: string }> {
  try {
    return { buffer: limits.qpdfRepair ? await limits.qpdfRepair(buffer) : await rewritePdfWithTool(buffer, 'qpdf'), method: 'QPDF' };
  } catch (qpdfError) {
    try {
      return { buffer: limits.mutoolRepair ? await limits.mutoolRepair(buffer) : await rewritePdfWithTool(buffer, 'mutool'), method: 'MuPDF' };
    } catch (mutoolError) {
      const qpdfMessage = String((qpdfError as Error)?.message || 'QPDF recovery failed.').slice(0, 240);
      const mutoolMessage = String((mutoolError as Error)?.message || 'MuPDF recovery failed.').slice(0, 240);
      throw new Error(`PDF structure recovery failed (${qpdfMessage}; ${mutoolMessage}).`);
    }
  }
}

/** Extracts page text with Poppler and uses bounded Tesseract OCR on sparse/scanned pages. */
export async function extractTextFromPdf(buffer: Buffer, limits: PdfExtractionLimits = {}): Promise<string> {
  const header = buffer.subarray(0, Math.min(buffer.length, 1024)).toString('latin1');
  if (!header.includes('%PDF-')) {
    throw new Error('The attached file is not a valid PDF.');
  }
  const maxPages = Number.isInteger(limits.maxPages) ? Math.min(Math.max(1, limits.maxPages!), 500) : MAX_PDF_PAGES;
  const maxOutputBytes = Number.isInteger(limits.maxOutputBytes) ? Math.min(Math.max(1024, limits.maxOutputBytes!), 8 * 1024 * 1024) : MAX_PDF_OUTPUT_BYTES;
  const timeoutMs = Number.isInteger(limits.timeoutMs) ? Math.min(Math.max(1000, limits.timeoutMs!), 60_000) : PDF_PROCESS_TIMEOUT_MS;
  const maxOcrPages = Number.isInteger(limits.maxOcrPages) ? Math.min(Math.max(0, limits.maxOcrPages!), 200) : Math.min(maxPages, 100);
  const ocrTimeoutMs = Number.isInteger(limits.ocrTimeoutMs)
    ? Math.min(Math.max(1000, limits.ocrTimeoutMs!), 300_000)
    : Math.min(120_000, timeoutMs * 3);

  let extraction: { output: Buffer; outputLimitReached: boolean };
  try {
    extraction = await new Promise<{ output: Buffer; outputLimitReached: boolean }>((resolve, reject) => {
    const runUnprivileged = typeof process.getuid === 'function' && process.getuid() === 0;
    const child = (limits.pdftotextSpawn || spawn)(
      'pdftotext',
      ['-layout', '-enc', 'UTF-8', '-f', '1', '-l', String(maxPages), '-', '-'],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: '/tmp', TMPDIR: '/tmp' },
        ...(runUnprivileged ? { uid: 65534, gid: 65534 } : {}),
      }
    );
    const chunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let outputBytes = 0;
    let stderrBytes = 0;
    let outputLimitReached = false;
    let timedOut = false;
    let settled = false;
    const finish = (err?: Error, result?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve({ output: result || Buffer.alloc(0), outputLimitReached });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      const remaining = maxOutputBytes - outputBytes;
      if (remaining > 0) {
        const boundedChunk = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        chunks.push(boundedChunk);
        outputBytes += boundedChunk.length;
      }
      if (chunk.length > remaining) {
        outputLimitReached = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const remaining = 2048 - stderrBytes;
      if (remaining <= 0) return;
      const boundedChunk = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(boundedChunk);
      stderrBytes += boundedChunk.length;
    });
    // Poppler may close stdin after an early parse error or when the output cap is reached.
    child.stdin.on('error', () => {});
    child.on('error', (err: NodeJS.ErrnoException) => {
      finish(
        err.code === 'ENOENT'
          ? new Error('PDF reading is unavailable on this server.')
          : new Error('The PDF could not be processed.')
      );
    });
    child.on('close', (code) => {
      if (timedOut) {
        finish(new Error('PDF processing took too long. Please try a smaller PDF.'));
        return;
      }
      if (code !== 0 && !outputLimitReached) {
        const diagnostic = cleanPdfParserDiagnostic(Buffer.concat(stderrChunks, stderrBytes));
        finish(new Error(diagnostic
          ? `The PDF could not be read by Poppler: ${diagnostic}`
          : 'The PDF could not be read. It may be damaged or password-protected.'));
        return;
      }
      finish(undefined, Buffer.concat(chunks, outputBytes));
    });
    child.stdin.end(buffer);
    });
  } catch (error) {
    if (limits.disableQpdfRepair) throw error;
    try {
      const recovery = await recoverPdfStructure(buffer, limits);
      console.warn(`[DocumentReader] Rebuilt a damaged PDF structure with ${recovery.method}.`);
      return extractTextFromPdf(recovery.buffer, { ...limits, disableQpdfRepair: true });
    } catch (repairError) {
      const parserMessage = String((error as Error)?.message || 'Poppler could not read the PDF.').slice(0, 360);
      const repairMessage = String((repairError as Error)?.message || 'PDF structure recovery failed.').slice(0, 520);
      throw new Error(`${parserMessage} ${repairMessage}`);
    }
  }

  const extracted = extraction.output.toString('utf8');
  const rawPages = extracted.replace(/\r\n/g, '\n').split('\f');
  if (rawPages.length > 1 && rawPages[rawPages.length - 1].trim() === '') rawPages.pop();
  const pageTexts = rawPages.slice(0, maxPages).map((page) => page.replace(/[ \t]+\n/g, '\n').trim());
  const pageCount = pageTexts.length;
  const sparsePageIndexesAll = pageTexts
    .map((text, index) => pageNeedsOcr(text) ? index : -1)
    .filter((index) => index >= 0);
  const sparsePageIndexes = sparsePageIndexesAll.slice(0, maxOcrPages);
  let ocrLimitReached = sparsePageIndexesAll.length > sparsePageIndexes.length;
  let ocrIncomplete = false;
  let ocrFailure: Error | undefined;

  if (sparsePageIndexes.length > 0) {
    const deadline = Date.now() + ocrTimeoutMs;
    let tempDir: string | undefined;
    let pdfPath: string | undefined;
    try {
      if (!limits.ocrPageExtractor) {
        tempDir = await mkdtemp(path.join(os.tmpdir(), 'wa-pdf-ocr-'));
        if (typeof process.getuid === 'function' && process.getuid() === 0) await chown(tempDir, 65534, 65534);
        pdfPath = path.join(tempDir, 'source.pdf');
        await writeFile(pdfPath, buffer, { mode: 0o644 });
        if (typeof process.getuid === 'function' && process.getuid() === 0) await chown(pdfPath, 65534, 65534);
      }

      for (const pageIndex of sparsePageIndexes) {
        const remainingMs = deadline - Date.now();
        if (remainingMs < 1000) {
          ocrLimitReached = true;
          break;
        }
        try {
          const ocrText = limits.ocrPageExtractor
            ? await limits.ocrPageExtractor(buffer, pageIndex + 1, remainingMs)
            : await extractScannedPageWithTesseract(pdfPath!, tempDir!, pageIndex + 1, Math.min(remainingMs, 20_000));
          if (ocrText.trim().length > pageTexts[pageIndex].length) pageTexts[pageIndex] = ocrText.trim();
        } catch (error) {
          ocrFailure = error instanceof Error ? error : new Error('PDF OCR failed.');
          ocrIncomplete = true;
          if (pageTexts.every((page) => pageNeedsOcr(page))) break;
        }
      }
    } catch (error) {
      ocrFailure = error instanceof Error ? error : new Error('PDF OCR failed.');
      ocrIncomplete = true;
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const pages = pageTexts
    .map((page, index) => page ? `[Page ${index + 1}]\n${page}` : '')
    .filter(Boolean);
  let text = pages.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text && ocrFailure && sparsePageIndexes.length > 0) throw ocrFailure;
  const reachedPageLimit = pageCount >= maxPages;
  const combinedOutputLimitReached = Buffer.byteLength(text, 'utf8') > maxOutputBytes;
  const outputTruncated = extraction.outputLimitReached || reachedPageLimit || ocrLimitReached || ocrIncomplete || combinedOutputLimitReached;
  if (combinedOutputLimitReached) text = Buffer.from(text, 'utf8').subarray(0, maxOutputBytes).toString('utf8');
  return outputTruncated || reachedPageLimit
    ? `${text}\n\n[PDF extraction was limited by a page, OCR, or output cap; some content may be missing.]`.trim()
    : text;
}

/**
 * Extracts plain text from DOCX (zipped XML) without external packages
 */
export function extractTextFromDocx(buffer: Buffer): string {
  try {
    // 1. Primary parser: Central Directory (handles standard zips, streaming writers, and data descriptors)
    const eocdSig = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
    const eocdOffset = buffer.lastIndexOf(eocdSig);
    if (eocdOffset !== -1 && eocdOffset + 22 <= buffer.length) {
      const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
      let cdPos = cdOffset;
      while (cdPos < eocdOffset && cdPos + 46 <= buffer.length) {
        if (buffer.readUInt32LE(cdPos) !== 0x02014b50) break;
        const method = buffer.readUInt16LE(cdPos + 10);
        const compSize = buffer.readUInt32LE(cdPos + 20);
        const fnLen = buffer.readUInt16LE(cdPos + 28);
        const extraLen = buffer.readUInt16LE(cdPos + 30);
        const commentLen = buffer.readUInt16LE(cdPos + 32);
        const localHeaderOffset = buffer.readUInt32LE(cdPos + 42);
        const filename = buffer.toString('utf8', cdPos + 46, cdPos + 46 + fnLen);

        if (filename === 'word/document.xml') {
          if (localHeaderOffset + 30 <= buffer.length && buffer.readUInt32LE(localHeaderOffset) === 0x04034b50) {
            const locFnLen = buffer.readUInt16LE(localHeaderOffset + 26);
            const locExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
            const dataOffset = localHeaderOffset + 30 + locFnLen + locExtraLen;
            const compData = buffer.subarray(dataOffset, dataOffset + compSize);
            const decomp = method === 8
              ? zlib.inflateRawSync(compData, { maxOutputLength: MAX_DOCX_XML_BYTES })
              : compData;
            const xml = decomp.toString('utf8');
            const textMatches = xml.match(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g) || [];
            const clean = textMatches.map((m) => m.replace(/<[^>]+>/g, '')).join(' ');
            if (clean.trim()) return clean.trim();
          }
        }
        cdPos += 46 + fnLen + extraLen + commentLen;
      }
    }

    // 2. Secondary fallback: sequential local header scanning
    let offset = 0;
    while (offset < buffer.length - 30) {
      if (buffer.readUInt32LE(offset) !== 0x04034b50) {
        offset++;
        continue;
      }
      const method = buffer.readUInt16LE(offset + 8);
      const compSize = buffer.readUInt32LE(offset + 18);
      const fnLen = buffer.readUInt16LE(offset + 26);
      const extraLen = buffer.readUInt16LE(offset + 28);
      const filename = buffer.toString('utf8', offset + 30, offset + 30 + fnLen);
      const dataOffset = offset + 30 + fnLen + extraLen;

      if (filename === 'word/document.xml' && compSize > 0) {
        const compData = buffer.subarray(dataOffset, dataOffset + compSize);
        const decomp = method === 8
          ? zlib.inflateRawSync(compData, { maxOutputLength: MAX_DOCX_XML_BYTES })
          : compData;
        const xml = decomp.toString('utf8');
        const textMatches = xml.match(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g) || [];
        const clean = textMatches.map((m) => m.replace(/<[^>]+>/g, '')).join(' ');
        if (clean.trim()) return clean.trim();
      }
      offset = dataOffset + Math.max(1, compSize);
    }
  } catch {
    // If ZIP decompression fails, fallback to regex search
  }

  const xmlMatches = buffer.toString('utf-8').match(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g);
  if (xmlMatches && xmlMatches.length > 0) {
    return xmlMatches.map((m) => m.replace(/<[^>]+>/g, '')).join(' ').trim();
  }

  return '';
}

export class DocumentReaderPlugin implements IPlugin {
  name = 'DocumentReader';
  version = '1.0.0';
  description = 'Reads and summarizes PDF, DOCX, TXT, CSV, TSV, JSON, and Markdown files sent to the bot or quoted in chat';

  tools: BotTool[] = [
    {
      name: 'read_document',
      description:
        'Reads text from an attached or quoted PDF, DOCX, TXT, CSV, TSV, JSON, or Markdown file so the bot can answer questions or summarize it. PDF reading uses OCR on sparse or scanned pages when needed, with page, time, and output limits.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Optional question, query, or topic to focus on when reviewing the document content.',
            maxLength: 1000,
          },
        },
      },
      execute: async (args: { query?: string }, ctx: ExecutionContext): Promise<ToolResult> => {
        try {
          const raw = ctx.rawMessage;
          if (!raw) {
            return {
              success: false,
              message:
                'No document detected. Please send a document (PDF, TXT, CSV, DOCX) or reply directly to a document message with your request.',
            };
          }

          const unwrappedRaw = unwrapMessage(raw.message);
          const contextInfo =
            unwrappedRaw?.extendedTextMessage?.contextInfo ||
            raw.message?.extendedTextMessage?.contextInfo ||
            unwrappedRaw?.documentMessage?.contextInfo ||
            (raw.message as any)?.documentMessage?.contextInfo;

          let targetMessage: any = null;
          let docMessage: any = null;

          // Check if quoted message is a document
          const unwrappedQuoted = unwrapMessage(contextInfo?.quotedMessage);
          if (unwrappedQuoted?.documentMessage) {
            targetMessage = {
              key: {
                remoteJid: ctx.chatJid,
                id: contextInfo?.stanzaId,
                participant: contextInfo?.participant,
              },
              message: contextInfo?.quotedMessage,
            };
            docMessage = unwrappedQuoted.documentMessage;
          } else if (unwrappedRaw?.documentMessage) {
            targetMessage = raw;
            docMessage = unwrappedRaw.documentMessage;
          }

          if (!targetMessage || !docMessage) {
            return {
              success: false,
              message:
                'No document detected. Please send a document (PDF, TXT, CSV, DOCX) or reply directly to a document message with your request.',
            };
          }

          const fileName = docMessage.fileName || 'document';
          const mimetype = (docMessage.mimetype || '').toLowerCase();
          console.log(`[DocumentReader] Downloading document: "${fileName}" (${mimetype})...`);

          const buffer = await downloadMediaMessageBounded(targetMessage, MAX_DOCUMENT_BYTES);

          if (!buffer || buffer.length === 0) {
            return {
              success: false,
              message: `Failed to download document "${fileName}" from WhatsApp.`,
            };
          }

          const lowerName = fileName.toLowerCase();
          let extractedText = '';

          if (lowerName.endsWith('.pdf') || mimetype.includes('pdf')) {
            console.log(`[DocumentReader] Extracting text from PDF (${buffer.length} bytes)...`);
            extractedText = await extractTextFromPdf(buffer);
          } else if (lowerName.endsWith('.docx') || mimetype.includes('word') || mimetype.includes('officedocument')) {
            console.log(`[DocumentReader] Extracting text from DOCX (${buffer.length} bytes)...`);
            extractedText = extractTextFromDocx(buffer);
          } else if (
            lowerName.endsWith('.txt') ||
            lowerName.endsWith('.csv') ||
            lowerName.endsWith('.tsv') ||
            lowerName.endsWith('.json') ||
            lowerName.endsWith('.md') ||
            mimetype.includes('text')
          ) {
            console.log(`[DocumentReader] Reading text file (${buffer.length} bytes)...`);
            extractedText = buffer.toString('utf-8');
          } else {
            // General fallback is limited to readable text; binary files are never guessed to be PDFs.
            const asUtf8 = buffer.toString('utf-8');
            const nonPrintable = asUtf8.slice(0, 500).replace(/[\x20-\x7E\t\n\r]/g, '').length;
            if (nonPrintable < 30) {
              extractedText = asUtf8;
            } else {
              return {
                success: false,
                message: `The file format for "${fileName}" is not supported. Send a PDF, DOCX, TXT, CSV, TSV, JSON, or Markdown file.`,
              };
            }
          }

          if (!extractedText.trim()) {
            return {
              success: false,
              message: `Could not extract readable text from "${fileName}". The file may be image-only (scanned), password-protected, or in an unsupported format.`,
            };
          }

          // Bound the extracted context so it fits alongside the prompt and answer.
          const MAX_CHARS = MAX_DOCUMENT_TEXT_CHARS;
          const isTruncated = extractedText.length > MAX_CHARS;
          const finalData = isTruncated ? extractedText.slice(0, MAX_CHARS) : extractedText;

          console.log(`[DocumentReader] Successfully extracted ${finalData.length} chars (truncated: ${isTruncated}) from "${fileName}".`);

          return {
            success: true,
            message: `Document "${fileName}" read successfully. Extracted ${finalData.length} characters of content${
              args.query ? ` for query: "${args.query}"` : ''
            }.${isTruncated ? ` (Content truncated to first ${MAX_CHARS.toLocaleString()} chars to fit token limit)` : ''}`,
            data: finalData,
          };
        } catch (err: any) {
          console.error('[DocumentReader] Error processing document:', err);
          return {
            success: false,
            message: 'I could not read that document right now. Please try sending it again or use a text-based copy.',
          };
        }
      },
    },
  ];
}

export const documentReaderPlugin = new DocumentReaderPlugin();
