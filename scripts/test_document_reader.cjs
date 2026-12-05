const assert = require('node:assert/strict');
const zlib = require('node:zlib');

function createCompressedPdf(text) {
  const escape = (value) => value.replace(/([\\()])/g, '\\$1');
  const content = Buffer.from(`BT\n/F1 14 Tf\n72 720 Td\n(${escape(text)}) Tj\nET`, 'ascii');
  const compressed = zlib.deflateSync(content);
  const header = Buffer.from('%PDF-1.5\n', 'ascii');
  const objects = [
    Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'ascii'),
    Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'ascii'),
    Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'ascii'),
    Buffer.from('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'ascii'),
    Buffer.concat([
      Buffer.from(`5 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'ascii'),
      compressed,
      Buffer.from('\nendstream\nendobj\n', 'ascii'),
    ]),
  ];

  const parts = [header];
  const offsets = [0];
  let offset = header.length;
  for (const object of objects) {
    offsets.push(offset);
    parts.push(object);
    offset += object.length;
  }

  const xrefOffset = offset;
  const xref = [
    `xref\n0 ${objects.length + 1}\n`,
    '0000000000 65535 f \n',
    ...offsets.slice(1).map((value) => `${String(value).padStart(10, '0')} 00000 n \n`),
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  ].join('');
  parts.push(Buffer.from(xref, 'ascii'));
  return Buffer.concat(parts);
}

async function main() {
  const [{ extractTextFromPdf, documentReaderPlugin }, { pluginRegistry }] = await Promise.all([
    import('../dist/plugins/document-reader/document-plugin.js'),
    import('../dist/plugins/registry.js'),
  ]);
  await pluginRegistry.registerPlugin(documentReaderPlugin);
  const routedTools = await pluginRegistry.getRelevantToolDefinitions('Read this attached PDF and answer my question', false);
  assert(routedTools.some((tool) => tool.function.name === 'read_document'),
    'The harness should route PDF reading requests to read_document.');
  const extracted = await extractTextFromPdf(createCompressedPdf('Compressed PDF text extracts correctly.'));
  assert.match(extracted, /Page 1/);
  assert.match(extracted, /Compressed PDF text extracts correctly/);
  let ocrPage = 0;
  const scannedPdfText = await extractTextFromPdf(createCompressedPdf(''), {
    ocrPageExtractor: async (_buffer, pageNumber) => {
      ocrPage = pageNumber;
      return 'A scanned page recovered by OCR.';
    },
  });
  assert.equal(ocrPage, 1, 'Sparse scanned pages should use the OCR fallback with the original page number.');
  assert.match(scannedPdfText, /Page 1[\s\S]*A scanned page recovered by OCR/);
  await assert.rejects(extractTextFromPdf(Buffer.from('not a PDF')), /not a valid PDF/i);
  console.log('✅ PDF reader extracts text, OCRs sparse pages, and rejects invalid files.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
