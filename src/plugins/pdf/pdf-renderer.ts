import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_PDF_CONTENT_CHARS = 80_000;
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const PDF_RENDER_TIMEOUT_MS = 20_000;
const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../src/plugins/pdf/create_pdf.py'
);

/** Render plain text into a paginated PDF using ReportLab, without shell interpolation or temp files. */
export async function createPdfBuffer(title: string, content: string): Promise<Buffer> {
  if (!title.trim() || title.length > 180) throw new Error('PDF title must contain 1 to 180 characters.');
  if (!content.trim() || content.length > MAX_PDF_CONTENT_CHARS) {
    throw new Error(`PDF content must contain 1 to ${MAX_PDF_CONTENT_CHARS.toLocaleString()} characters.`);
  }

  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(process.env.PYTHON || 'python3', [SCRIPT_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        PYTHONIOENCODING: 'utf-8',
        PYTHONNOUSERSITE: '1',
      },
    });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    let outputBytes = 0;
    let errorBytes = 0;
    let settled = false;
    const finish = (error?: Error, pdf?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(pdf!);
    };
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('PDF renderer timed out.'));
    }, PDF_RENDER_TIMEOUT_MS);
    timeout.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_PDF_BYTES) {
        child.kill('SIGKILL');
        finish(new Error('Generated PDF exceeded the size limit.'));
        return;
      }
      output.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (errorBytes >= 4_000) return;
      const remaining = 4_000 - errorBytes;
      errors.push(chunk.subarray(0, remaining));
      errorBytes += Math.min(chunk.length, remaining);
    });
    child.once('error', (error) => finish(error));
    child.once('close', (code, signal) => {
      if (settled) return;
      if (code !== 0) {
        const diagnostic = Buffer.concat(errors).toString('utf8').trim();
        finish(new Error(diagnostic || `PDF renderer exited with ${signal || `code ${code}`}.`));
        return;
      }
      const pdf = Buffer.concat(output, outputBytes);
      if (pdf.length < 8 || pdf.subarray(0, 5).toString('ascii') !== '%PDF-') {
        finish(new Error('PDF renderer returned an invalid file.'));
        return;
      }
      finish(undefined, pdf);
    });
    child.stdin.once('error', (error) => finish(error));
    child.stdin.end(JSON.stringify({ title, content }), 'utf8');
  });
}
