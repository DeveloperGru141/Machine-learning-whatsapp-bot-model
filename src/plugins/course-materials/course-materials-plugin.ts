import path from 'node:path';
import { config } from '../../config/env.js';
import { userProfileManager } from '../../memory/user-profiles.js';
import { BotTool, ExecutionContext, IPlugin, ToolResult } from '../types.js';
import { courseMaterialService, CourseMaterialService, googleDriveCourseAdapter } from './course-material-service.js';
import { CourseDriveSource, GOOGLE_PDF_MIME } from './google-drive-adapter.js';

function displayName(fileName: string): string {
  return path.basename(fileName).replace(/[\r\n\u0000-\u001f]/g, '').slice(0, 180) || 'course-material.pdf';
}

export function createCourseMaterialsPlugin(
  service: CourseMaterialService,
  drive: CourseDriveSource,
  syncIntervalMinutes = config.googleDrive.syncIntervalMinutes
): IPlugin {
  let syncTimer: NodeJS.Timeout | null = null;
  const configured = drive.isConfigured();

  const tools: BotTool[] = [
    {
      name: 'search_course_materials',
      description: 'Searches indexed departmental course PDFs and returns relevant excerpts with exact PDF names and page numbers. Use this as the source of truth for course-specific answers; if no evidence matches, say so instead of inventing course facts.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 3, maxLength: 1000, description: 'The question or concept to find in the departmental course PDFs.' },
        },
        required: ['query'],
      },
      execute: async (args: { query?: string }): Promise<ToolResult> => {
        if (typeof args.query !== 'string' || args.query.trim().length < 3) {
          return { success: false, message: 'Please include the course question or topic to search.' };
        }
        const results = await service.search(args.query.trim(), 5);
        if (!results.length) {
          return { success: true, message: 'No indexed course PDF contains a strong match for that question. Do not claim a course-specific answer from the Drive materials.', data: { results: [] } };
        }
        const excerpts = results.map((row, index) => `Excerpt ${index + 1} — ${row.name}, page ${row.pageStart}${row.pageEnd !== row.pageStart ? `-${row.pageEnd}` : ''}\n${row.text.slice(0, 1_000)}`);
        return {
          success: true,
          message: `Found ${results.length} relevant excerpt(s) in the indexed departmental course PDFs. Cite the exact PDF filename and page number in your answer.\n\n${excerpts.join('\n\n')}`,
          data: { sources: results.map(({ fileId, name, pageStart, pageEnd, score }) => ({ fileId, name, pageStart, pageEnd, score })) },
        };
      },
    },
    {
      name: 'list_course_pdfs',
      description: 'Lists the currently indexed departmental PDF course materials by filename. Use when a student asks which course PDFs or notes are available.',
      parameters: { type: 'object', properties: {} },
      execute: async (): Promise<ToolResult> => {
        const files = await service.listDocuments();
        return files.length
          ? { success: true, message: `Indexed course PDFs (${files.length}):\n${files.map((file) => `- ${file.name}`).join('\n')}`, data: { count: files.length } }
          : { success: true, message: 'No course PDFs have been indexed yet. The Google Drive adapter may need its folder and service-account credentials configured.', data: { count: 0 } };
      },
    },
    {
      name: 'send_course_pdf',
      description: 'Finds a specific indexed departmental course PDF and sends the original PDF file to the current WhatsApp chat. If the filename matches multiple files, ask which one.',
      parameters: {
        type: 'object',
        properties: {
          file_name: { type: 'string', minLength: 2, maxLength: 180, description: 'Exact or distinctive filename/title of the course PDF requested.' },
        },
        required: ['file_name'],
      },
      execute: async (args: { file_name?: string }, ctx: ExecutionContext): Promise<ToolResult> => {
        if (typeof args.file_name !== 'string' || args.file_name.trim().length < 2) {
          return { success: false, message: 'Please specify the course PDF filename.' };
        }
        const resolved = await service.resolveDocument(args.file_name);
        if (resolved.kind === 'missing') return { success: false, message: `I couldn't find an indexed course PDF matching "${args.file_name.trim()}".` };
        if (resolved.kind === 'ambiguous') return { success: false, message: `Several course PDFs match. Please choose one: ${resolved.names.join('; ')}` };
        const pdf = await drive.downloadPdf(resolved.file);
        const fileName = displayName(resolved.file.name.toLowerCase().endsWith('.pdf') ? resolved.file.name : `${resolved.file.name}.pdf`);
        const sent = await ctx.sock.sendMessage(ctx.chatJid, { document: pdf, mimetype: GOOGLE_PDF_MIME, fileName });
        if (!sent?.key?.id) return { success: false, message: `The PDF "${fileName}" was fetched, but WhatsApp did not acknowledge sending it.` };
        return { success: true, message: `WhatsApp accepted "${fileName}" for delivery to this chat.`, data: { fileName, bytes: pdf.length, stanzaId: sent.key.id } };
      },
    },
    {
      name: 'sync_course_materials',
      description: 'Refreshes the departmental course PDF index from the configured Google Drive folder. Owner-only maintenance action.',
      parameters: { type: 'object', properties: {} },
      execute: async (_args: unknown, ctx: ExecutionContext): Promise<ToolResult> => {
        if (!userProfileManager.isOwner(ctx.senderJid, ctx.senderName)) return { success: false, message: 'Only the bot owner can refresh the course-material index.' };
        if (!configured) return { success: false, message: 'Google Drive is not configured. Set the folder ID and either the Apps Script URL/token or mount a service-account JSON secret file.' };
        const summary = await service.syncFromDrive();
        return { success: true, message: `Course PDF index refreshed: ${summary.indexed} indexed, ${summary.skipped} unchanged, ${summary.removed} removed, ${summary.failures} failed.`, data: summary };
      },
    },
  ];

  return {
    name: 'CourseMaterials',
    version: '1.0.0',
    description: 'Read-only Google Drive adapter, course PDF indexing, grounded retrieval, and PDF delivery.',
    tools,
    onLoad: async () => {
      if (!configured) {
        console.log('[CourseMaterials] Google Drive sync is waiting for folder and service-account credentials configuration.');
        return;
      }
      void service.syncFromDrive().catch((error: any) => {
        console.warn(`[CourseMaterials] Initial Drive sync failed: ${error?.message || 'request failed'}`);
      });
      syncTimer = setInterval(() => {
        void service.syncFromDrive().catch((error: any) => {
          console.warn(`[CourseMaterials] Scheduled Drive sync failed: ${error?.message || 'request failed'}`);
        });
      }, Math.max(15, syncIntervalMinutes) * 60_000);
      syncTimer.unref?.();
    },
    onUnload: async () => {
      if (syncTimer) clearInterval(syncTimer);
      syncTimer = null;
    },
  };
}

export const courseMaterialsPlugin = createCourseMaterialsPlugin(
  courseMaterialService,
  googleDriveCourseAdapter,
  config.googleDrive.syncIntervalMinutes
);
