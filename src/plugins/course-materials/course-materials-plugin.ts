import path from 'node:path';
import { config } from '../../config/env.js';
import { userProfileManager } from '../../memory/user-profiles.js';
import { BotTool, ExecutionContext, IPlugin, ToolResult } from '../types.js';
import { courseMaterialService, CourseMaterialService, googleDriveCourseAdapter } from './course-material-service.js';
import { CourseDriveSource, GOOGLE_PDF_MIME } from './google-drive-adapter.js';
import { studyCheckInService } from './study-checkins.js';
import { extractCourseSelection } from '../../agent/study-intent.js';

function unindexedCourseGuidance(course: string): string {
  return `No indexed course documents match "${course}". The shared Drive index currently contains Information Technology (IT) course materials only. Before starting a course-specific study session, tell the student this course is not currently in that index and ask which option they prefer: provide/upload the course material here, explicitly ask for a live web search about the course, or get a general explanation from model knowledge. Do not substitute another indexed course or start a quiz from unrelated PDFs.`;
}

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
      description: 'Searches indexed departmental course PDFs, Word DOCX files, and native Google Docs, returning relevant excerpts with filenames and page numbers. Use this as the source of truth for course-specific answers; if no evidence matches, say so instead of inventing course facts.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 3, maxLength: 1000, description: 'The question or concept to find in departmental PDFs, Word documents, or Google Docs.' },
        },
        required: ['query'],
      },
      execute: async (args: { query?: string }): Promise<ToolResult> => {
        if (typeof args.query !== 'string' || args.query.trim().length < 3) {
          return { success: false, message: 'Please include the course question or topic to search.' };
        }
        const results = await service.search(args.query.trim(), 5);
        if (!results.length) {
          const courseScope = args.query.match(/\b[A-Z]{2,6}[\s_-]?\d{2,4}\b/i)?.[0]
            || extractCourseSelection(args.query)
            || args.query.match(/\b(?:under|inside|from|in)\s+(?:the\s+)?(.{2,100}?)(?:\s+folder|[?.!,]|$)/i)?.[1]?.trim();
          if (courseScope) {
            const overview = await service.getCourseOverview(courseScope);
            if (overview?.excerptCount) {
              return {
                success: true,
              message: `The exact wording did not match indexed chunks. ${overview.documentCount} course document(s) are indexed for ${courseScope}; these page-labelled excerpts cover ${overview.excerptCount} of them. Use only the supplied evidence, cite each filename and page, and do not present this sample as a complete syllabus.`,
                data: overview.text,
              };
            }
            if (overview) {
              return { success: true, message: `${overview.documentCount} course document(s) are indexed for ${courseScope}, but they have no extracted searchable text. Do not say the folder is empty or ask the student to re-upload; report that text extraction needs attention.`, data: { documentCount: overview.documentCount, excerptCount: 0 } };
            }
          }
          if (courseScope && !(await service.listDocuments(courseScope)).length) {
            return { success: true, message: unindexedCourseGuidance(courseScope), data: { courseScope, indexedDocumentCount: 0, courseAvailable: false } };
          }
          return { success: true, message: 'No strong text match was found for that query. This does not prove that course materials are absent. Check list_course_pdfs for the active course before describing its index or asking anyone to upload files.', data: { results: [] } };
        }
        const excerpts = results.map((row, index) => `Excerpt ${index + 1} — ${row.coursePath ? `${row.coursePath} / ` : ''}${row.name}, page ${row.pageStart}${row.pageEnd !== row.pageStart ? `-${row.pageEnd}` : ''}\n${row.text.slice(0, 1_000)}`);
        return {
          success: true,
          message: `Found ${results.length} relevant excerpt(s) in the indexed departmental course materials. Cite the exact filename and page number in your answer.\n\n${excerpts.join('\n\n')}`,
          data: { sources: results.map(({ fileId, name, coursePath, pageStart, pageEnd, score }) => ({ fileId, name, coursePath, pageStart, pageEnd, score })) },
        };
      },
    },
    {
      name: 'list_course_pdfs',
      description: 'Lists indexed departmental PDFs, Word documents, and native Google Docs. Pass course_or_folder to restrict results to that course folder or course code; do not claim files are present unless they appear in this result.',
      parameters: {
        type: 'object',
        properties: {
          course_or_folder: { type: 'string', minLength: 2, maxLength: 180, description: 'Optional course code or folder name, such as IFT 201 or UIL-IFT 201.' },
          folder: { type: 'string', minLength: 2, maxLength: 180, description: 'Alias for course_or_folder.' },
          course_name: { type: 'string', minLength: 2, maxLength: 180, description: 'Alias for course_or_folder used by some model tool-call formats.' },
        },
      },
      execute: async (args: { course_or_folder?: string; folder?: string; course_name?: string }): Promise<ToolResult> => {
        const scope = [args.course_or_folder, args.folder, args.course_name]
          .find((value) => typeof value === 'string' && value.trim())?.trim() || '';
        const files = await service.listDocuments(scope || undefined);
        return files.length
          ? { success: true, message: `${scope ? `Indexed course documents matching "${scope}"` : 'Indexed course documents'} (${files.length}):\n${files.map((file) => `- ${file.coursePath ? `${file.coursePath} / ` : ''}${file.name}`).join('\n')}`, data: { count: files.length, courseOrFolder: scope || null } }
          : { success: true, message: scope
            ? unindexedCourseGuidance(scope)
            : 'No course documents have been indexed yet. The Google Drive adapter may need its folder and credentials configured.', data: { count: 0, courseOrFolder: scope || null } };
      },
    },
    {
      name: 'course_pdf_sync_status',
      description: 'Reports which departmental Drive PDFs, Word documents, and native Google Docs downloaded and indexed successfully, and which files failed or still have stale indexed content.',
      parameters: { type: 'object', properties: {} },
      execute: async (): Promise<ToolResult> => {
        const statuses = await service.getSyncFileStatuses(500);
        if (!statuses.length) {
          return { success: true, message: 'No per-file Drive sync results have been recorded yet. The first sync may still be running.', data: { listed: 0, indexed: 0, failed: 0 } };
        }
        const indexed = statuses.filter((file) => file.indexStatus === 'indexed');
        const failedDownloads = statuses.filter((file) => file.downloadStatus === 'failed');
        const failedIndexes = statuses.filter((file) => file.indexStatus === 'failed');
        const stale = statuses.filter((file) => file.indexStatus === 'stale');
        const lines = [
          `Drive course-material status: ${statuses.length} recorded; ${indexed.length} searchable; ${failedDownloads.length} download failures; ${failedIndexes.length} downloaded but not indexed; ${stale.length} with an older searchable version.`,
        ];
        if (indexed.length) lines.push(`Searchable course materials:\n${indexed.slice(0, 20).map((file) => `- ${file.coursePath ? `${file.coursePath} / ` : ''}${file.name}${file.downloadedBytes ? ` (${file.downloadedBytes.toLocaleString()} bytes)` : ''}`).join('\n')}`);
        const needsAttention = statuses.filter((file) => file.indexStatus !== 'indexed');
        if (needsAttention.length) {
          lines.push(`Needs attention:\n${needsAttention.slice(0, 20).map((file) => `- ${file.coursePath ? `${file.coursePath} / ` : ''}${file.name}: ${file.errorMessage || (file.indexStatus === 'pending' ? 'download succeeded; indexing is pending' : file.indexStatus)}`).join('\n')}`);
        }
        if (statuses.length >= 500) lines.push('Showing the latest 500 recorded files.');
        return { success: true, message: lines.join('\n\n'), data: { listed: statuses.length, indexed: indexed.length, downloadFailures: failedDownloads.length, indexFailures: failedIndexes.length, stale: stale.length } };
      },
    },
    {
      name: 'summarize_course_pdf',
      description: 'Builds source material from an indexed departmental course document (PDF, Word DOCX, or Google Doc). Identify it by filename/title or course_folder; if a folder contains multiple files, list them and ask which one to summarize.',
      parameters: {
        type: 'object',
        properties: {
          file_name: { type: 'string', minLength: 2, maxLength: 180, description: 'Name, distinctive title, or full course path of the indexed course document to summarize.' },
          course_folder: { type: 'string', minLength: 2, maxLength: 180, description: 'Course code or folder name that narrows the PDF to summarize.' },
        },
      },
      execute: async (args: { file_name?: string; course_folder?: string }): Promise<ToolResult> => {
        let requestedFile = typeof args.file_name === 'string' ? args.file_name.trim() : '';
        const courseFolder = typeof args.course_folder === 'string' ? args.course_folder.trim() : '';
        if (!requestedFile && courseFolder) {
          const files = await service.listDocuments(courseFolder);
          if (files.length === 0) return { success: false, message: `No indexed course documents match the folder "${courseFolder}".` };
          if (files.length > 1) {
            const choices = files.slice(0, 12).map((file) => `${file.coursePath ? `${file.coursePath} / ` : ''}${file.name}`);
            return { success: false, message: `That course folder has multiple indexed documents. Ask which one to summarize: ${choices.join('; ')}` };
          }
          requestedFile = `${files[0].coursePath ? `${files[0].coursePath} / ` : ''}${files[0].name}`;
        }
        if (requestedFile.length < 2) {
          return { success: false, message: 'Please name the course document or course folder you want summarized.' };
        }
        const result = await service.getSummarySource(requestedFile);
        if (result.kind === 'missing') return { success: false, message: `I couldn't find an indexed course document matching "${requestedFile}".` };
        if (result.kind === 'ambiguous') return { success: false, message: `Several course documents match. Please choose one: ${result.names.join('; ')}` };
        const source = result.source;
        const pageLabel = source.pageStart === source.pageEnd ? `page ${source.pageStart}` : `pages ${source.pageStart}-${source.pageEnd}`;
        const coverage = source.complete
          ? `The indexed text from all ${source.totalChunks} section(s) is included.`
          : `This is a representative sample of ${source.selectedChunks} of ${source.totalChunks} indexed sections; mention that coverage is partial.`;
        return {
          success: true,
          message: `Summarize "${source.name}"${source.coursePath ? ` from ${source.coursePath}` : ''} in plain language for a student. Explain the main ideas, define key terms simply, add a small example only when supported by the source, and finish with a short recap. Keep facts grounded in the provided pages and cite the PDF/page numbers. ${coverage}`,
          data: `${source.coursePath ? `${source.coursePath} / ` : ''}${source.name} (${pageLabel})\n${source.text}`,
        };
      },
    },
    {
      name: 'start_course_drill',
      description: 'Starts one randomized, source-grounded exam-practice question from an indexed course document. Ask only one question and do not reveal its answer; use the saved source to grade the student’s next reply.',
      parameters: {
        type: 'object',
        properties: {
          course_or_pdf: { type: 'string', minLength: 2, maxLength: 180, description: 'Optional course code, topic, or PDF title to focus the random practice question.' },
        },
      },
      execute: async (args: { course_or_pdf?: string }, ctx: ExecutionContext): Promise<ToolResult> => {
        const focus = typeof args.course_or_pdf === 'string' ? args.course_or_pdf.trim() : '';
        const source = await service.getRandomStudySource(focus || undefined);
        if (!source) {
          if (focus) {
            const resolved = await service.resolveDocument(focus);
            if (resolved.kind === 'ambiguous') return { success: false, message: `Several course documents match that focus: ${resolved.names.join('; ')}` };
          }
          return { success: false, message: 'There is no indexed course material for that drill yet. Sync the Drive materials first or choose a different course/document.' };
        }
        await service.setPendingStudyDrill(ctx.chatJid, source);
        const pages = source.pageStart === source.pageEnd ? `page ${source.pageStart}` : `pages ${source.pageStart}-${source.pageEnd}`;
        return {
          success: true,
          message: `Ask the student exactly one likely exam-style practice question that can be answered from the following source. Do not reveal the answer or invent material outside it. Keep it short, cite "${source.coursePath ? `${source.coursePath} / ` : ''}${source.name}" ${pages}, and let the student answer before giving feedback. The source has been saved privately for grading the next reply.`,
          data: `${source.coursePath ? `${source.coursePath} / ` : ''}${source.name} (${pages})\n${source.text}`,
        };
      },
    },
    {
      name: 'allow_group_study_checkins',
      description: 'Owner-only permission to post automatic course quizzes and study reminders in the current WhatsApp group. The group must be specifically approved first.',
      parameters: { type: 'object', properties: {} },
      execute: async (_args: unknown, ctx: ExecutionContext): Promise<ToolResult> => {
        if (!ctx.isGroup || !ctx.chatJid.endsWith('@g.us')) return { success: false, message: 'Run this permission action inside the WhatsApp group you want to approve.' };
        const isOwner = userProfileManager.isOwner(ctx.senderJid, ctx.senderName) || await userProfileManager.isConfiguredOwnerAlias(ctx.senderJid);
        if (!isOwner) return { success: false, message: 'Only the bot owner can approve automatic study posts in a group.' };
        await studyCheckInService.allowGroup(ctx.chatJid, ctx.senderJid);
        return { success: true, message: 'This group is approved for automatic study quizzes and reminders. They will start after a course discussion matches an indexed course document. Only approved groups can receive these automatic posts.' };
      },
    },
    {
      name: 'disable_group_study_checkins',
      description: 'Owner-only action to revoke permission and stop automatic course quizzes and study reminders in the current WhatsApp group.',
      parameters: { type: 'object', properties: {} },
      execute: async (_args: unknown, ctx: ExecutionContext): Promise<ToolResult> => {
        if (!ctx.isGroup || !ctx.chatJid.endsWith('@g.us')) return { success: false, message: 'Run this permission action inside the WhatsApp group you want to disable.' };
        const isOwner = userProfileManager.isOwner(ctx.senderJid, ctx.senderName) || await userProfileManager.isConfiguredOwnerAlias(ctx.senderJid);
        if (!isOwner) return { success: false, message: 'Only the bot owner can revoke automatic study-post permission for a group.' };
        const disabled = await studyCheckInService.disableGroup(ctx.chatJid);
        return disabled
          ? { success: true, message: 'Automatic quizzes and study reminders are disabled for this group. Existing study schedules have been paused.' }
          : { success: true, message: 'This group did not have automatic study-post permission enabled.' };
      },
    },
    {
      name: 'pause_study_checkins',
      description: 'Pauses automatic course quizzes and study reminder check-ins for the current private chat.',
      parameters: { type: 'object', properties: {} },
      execute: async (_args: unknown, ctx: ExecutionContext): Promise<ToolResult> => {
        if (ctx.isGroup || ctx.chatJid.endsWith('@g.us')) return { success: false, message: 'Study check-ins can only be managed in a private chat.' };
        const paused = await studyCheckInService.pause(ctx.chatJid);
        return paused
          ? { success: true, message: 'Automatic study check-ins and surprise quizzes are paused for this chat. Say “resume study check-ins” whenever you want them back.' }
          : { success: true, message: 'There is no active automatic study-check-in schedule in this chat.' };
      },
    },
    {
      name: 'resume_study_checkins',
      description: 'Resumes automatic course quizzes and study reminder check-ins for the current private chat.',
      parameters: { type: 'object', properties: {} },
      execute: async (_args: unknown, ctx: ExecutionContext): Promise<ToolResult> => {
        if (ctx.isGroup || ctx.chatJid.endsWith('@g.us')) return { success: false, message: 'Study check-ins can only be managed in a private chat.' };
        const resumed = await studyCheckInService.resume(ctx.chatJid);
        return resumed
          ? { success: true, message: 'Automatic study check-ins are back on. I’ll send a source-grounded quiz or playful study check-up at a randomized interval of about two hours.' }
          : { success: true, message: 'There is no recent course-study schedule to resume yet. Discuss an indexed course document with me first.' };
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
        const courseLabel = resolved.file.coursePath ? `${resolved.file.coursePath} / ` : '';
        return { success: true, message: `WhatsApp accepted "${courseLabel}${fileName}" for delivery to this chat.`, data: { fileName, coursePath: resolved.file.coursePath || '', bytes: pdf.length, stanzaId: sent.key.id } };
      },
    },
    {
      name: 'sync_course_materials',
      description: 'Refreshes the departmental PDF, Word DOCX, and native Google Docs index from the configured Google Drive folder. Owner-only maintenance action.',
      parameters: { type: 'object', properties: {} },
      execute: async (_args: unknown, ctx: ExecutionContext): Promise<ToolResult> => {
        if (!userProfileManager.isOwner(ctx.senderJid, ctx.senderName)) return { success: false, message: 'Only the bot owner can refresh the course-material index.' };
        if (!configured) return { success: false, message: 'Google Drive is not configured. Set the folder ID and either the Apps Script URL/token or mount a service-account JSON secret file.' };
        const summary = await service.syncFromDrive();
        return { success: true, message: `Course-material index refreshed: ${summary.listed} listed, ${summary.downloaded} downloaded now, ${summary.indexed} indexed, ${summary.skipped} unchanged, ${summary.downloadFailures} download failures, ${summary.indexFailures} indexing failures, ${summary.removed} removed.`, data: summary };
      },
    },
    {
      name: 'sync_course_word_documents',
      description: 'Owner-only ingestion action that scans Drive and indexes or refreshes Word DOCX course documents without pruning any PDF or other Drive index records.',
      parameters: { type: 'object', properties: {} },
      execute: async (_args: unknown, ctx: ExecutionContext): Promise<ToolResult> => {
        if (!userProfileManager.isOwner(ctx.senderJid, ctx.senderName)) return { success: false, message: 'Only the bot owner can refresh the course-material index.' };
        if (!configured) return { success: false, message: 'Google Drive is not configured. Set the folder ID and either the Apps Script URL/token or mount a service-account JSON secret file.' };
        const summary = await service.syncWordDocumentsFromDrive();
        return { success: true, message: `Word DOCX ingestion complete: ${summary.listed} listed, ${summary.downloaded} downloaded, ${summary.indexed} indexed, ${summary.skipped} unchanged, ${summary.downloadFailures} download failures, ${summary.indexFailures} indexing failures.`, data: summary };
      },
    },
  ];

  return {
    name: 'CourseMaterials',
    version: '1.0.0',
    description: 'Read-only Google Drive adapter, course PDF and Word document indexing, grounded retrieval, and PDF delivery.',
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
