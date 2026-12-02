const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

async function main() {
  const [{ pdfCreationPlugin }, { createPdfBuffer }, { documentReaderPlugin }, { pluginRegistry }] = await Promise.all([
    import('../dist/plugins/pdf/pdf-plugin.js'),
    import('../dist/plugins/pdf/pdf-renderer.js'),
    import('../dist/plugins/document-reader/document-plugin.js'),
    import('../dist/plugins/registry.js'),
  ]);

  await pluginRegistry.registerPlugin(pdfCreationPlugin);
  await pluginRegistry.registerPlugin(documentReaderPlugin);
  const toolNames = async (text) => (await pluginRegistry.getRelevantToolDefinitions(text, false, 'pdf-test@s.whatsapp.net'))
    .map((tool) => tool.function.name);
  assert((await toolNames('create a PDF with this content')).includes('create_pdf'));
  assert(!(await toolNames('create a PDF with this content')).includes('read_document'));
  assert((await toolNames('read this PDF and summarize it')).includes('read_document'));
  assert(!(await toolNames('read this PDF and summarize it')).includes('create_pdf'));

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-pdf-creation-'));
  try {
    let sentPayload;
    const result = await pdfCreationPlugin.tools[0].execute({
      title: 'PDF creation smoke test',
      filename: '../../Smoke: test.pdf',
      content: '# Harness output\n\nThe PDF writer preserves punctuation: 3 < 5 & 7 > 2. Yoruba text: ọ̀rẹ́.\n\nSecond paragraph.',
    }, {
      chatJid: 'pdf-test@s.whatsapp.net',
      senderJid: '2347058967815@s.whatsapp.net',
      senderName: 'Test User',
      isGroup: false,
      sock: { sendMessage: async (_jid, payload) => {
        sentPayload = payload;
        return { key: { id: 'pdf-smoke-test-id' } };
      } },
    });

    assert.equal(result.success, true);
    assert.match(sentPayload.fileName, /^[A-Za-z0-9._-]+\.pdf$/);
    assert.equal(sentPayload.mimetype, 'application/pdf');
    assert.equal(sentPayload.document.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.equal(result.data.bytes, sentPayload.document.length);
    assert.equal(result.data.stanzaId, 'pdf-smoke-test-id');

    const pdfPath = path.join(tempDir, 'smoke.pdf');
    const imagePrefix = path.join(tempDir, 'page');
    fs.writeFileSync(pdfPath, sentPayload.document);
    const extracted = execFileSync('pdftotext', [pdfPath, '-'], { encoding: 'utf8' });
    assert.match(extracted, /PDF creation smoke test/);
    assert.match(extracted, /The PDF writer preserves punctuation/);
    assert.match(extracted, /Second paragraph/);
    const pageInfo = execFileSync('pdfinfo', [pdfPath], { encoding: 'utf8' });
    assert.match(pageInfo, /Pages:\s+1/);
    execFileSync('pdftoppm', ['-f', '1', '-l', '1', '-singlefile', '-png', pdfPath, imagePrefix]);
    assert(fs.statSync(`${imagePrefix}.png`).size > 1_000, 'Rendered page should contain visible PDF content.');

    const multiPagePath = path.join(tempDir, 'multi-page.pdf');
    const longContent = Array.from({ length: 100 }, (_, index) =>
      `Section ${index + 1}: This paragraph checks automatic page flow, safe wrapping, and readable body spacing across the generated document.`
    ).join('\n\n');
    fs.writeFileSync(multiPagePath, await createPdfBuffer('Multi-page PDF check', longContent));
    const multiPageInfo = execFileSync('pdfinfo', [multiPagePath], { encoding: 'utf8' });
    const pageCount = Number(multiPageInfo.match(/Pages:\s+(\d+)/)?.[1] || 0);
    assert(pageCount > 1, 'Long content should flow into multiple PDF pages.');

    const noAck = await pdfCreationPlugin.tools[0].execute({
      title: 'Missing send acknowledgement',
      content: 'The file should not report success without a WhatsApp message ID.',
    }, {
      chatJid: 'pdf-test@s.whatsapp.net',
      senderJid: '2347058967815@s.whatsapp.net',
      senderName: 'Test User',
      isGroup: false,
      sock: { sendMessage: async () => undefined },
    });
    assert.equal(noAck.success, false);
    console.log('✅ PDF creation: routing, safe filename, text extraction, rendering, and WhatsApp acknowledgement verified');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
