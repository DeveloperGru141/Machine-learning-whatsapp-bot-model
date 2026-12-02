import path from 'node:path';
import { IPlugin, BotTool, ExecutionContext, ToolResult } from '../types.js';
import { createPdfBuffer } from './pdf-renderer.js';

function safePdfFileName(value: string): string {
  const base = (value || 'document')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\.pdf$/i, '')
    .replace(/[^a-zA-Z0-9._ -]/g, '')
    .replace(/^[. ]+/g, '')
    .replace(/[. ]+$/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 72);
  const safeBase = base && base !== '.' && base !== '..' ? base : 'document';
  return path.basename(`${safeBase}.pdf`);
}

export const createPdfTool: BotTool = {
  name: 'create_pdf',
  description:
    'Creates a neatly formatted, paginated PDF from the supplied title and content, then sends the PDF document to the current WhatsApp chat. Use this only when someone asks to create or convert content into a PDF.',
  parameters: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        maxLength: 180,
        description: 'A concise title for the PDF.',
      },
      content: {
        type: 'string',
        minLength: 1,
        maxLength: 80000,
        description: 'The complete text to place in the PDF. Preserve the requested facts and wording; do not invent missing details.',
      },
      filename: {
        type: 'string',
        maxLength: 100,
        description: 'Optional download filename without a path. A .pdf extension is added automatically.',
      },
    },
    required: ['title', 'content'],
  },
  execute: async (
    args: { title?: string; content?: string; filename?: string },
    ctx: ExecutionContext
  ): Promise<ToolResult> => {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const content = typeof args.content === 'string' ? args.content.trim() : '';
    if (!title || !content) {
      return { success: false, message: 'A PDF title and the exact content to include are required.' };
    }
    if (title.length > 180 || content.length > 80_000) {
      return { success: false, message: 'That document is too large to create as a single PDF. Please shorten the title or content.' };
    }

    const fileName = safePdfFileName(args.filename?.trim() || title);
    try {
      const pdf = await createPdfBuffer(title, content);
      const sent = await ctx.sock.sendMessage(ctx.chatJid, {
        document: pdf,
        mimetype: 'application/pdf',
        fileName,
      });
      if (!sent?.key?.id) {
        return { success: false, message: 'The PDF was created, but WhatsApp did not confirm sending it.' };
      }
      return {
        success: true,
        message: `PDF "${fileName}" was created and accepted by WhatsApp for delivery to this chat.`,
        data: { fileName, bytes: pdf.length, stanzaId: sent.key.id },
      };
    } catch (error) {
      console.error('[PdfCreation] PDF creation or delivery failed:', error);
      return { success: false, message: 'I could not create and send that PDF right now. Please try again with a shorter document.' };
    }
  },
};

export class PdfCreationPlugin implements IPlugin {
  name = 'PdfCreation';
  version = '1.0.0';
  description = 'Creates and delivers formatted PDF documents to the current WhatsApp chat.';
  tools: BotTool[] = [createPdfTool];
}

export const pdfCreationPlugin = new PdfCreationPlugin();
