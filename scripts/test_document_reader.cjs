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

function createDocx(text) {
  const name = Buffer.from('word/document.xml');
  const xml = Buffer.from(`<w:document><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
  const compressed = zlib.deflateRawSync(xml);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(xml.length, 22);
  local.writeUInt16LE(name.length, 26);
  const localPart = Buffer.concat([local, name, compressed]);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(xml.length, 24);
  central.writeUInt16LE(name.length, 28);
  const centralPart = Buffer.concat([central, name]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralPart.length, 12);
  eocd.writeUInt32LE(localPart.length, 16);
  return Buffer.concat([localPart, centralPart, eocd]);
}

async function main() {
  const [{ extractTextFromPdf, extractTextFromDocx, documentReaderPlugin }, { pluginRegistry }] = await Promise.all([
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
  assert.match(extractTextFromDocx(createDocx('Word course text extracted successfully.')), /Word course text extracted successfully\./,
    'The existing DOCX extractor should read text from a valid Word OpenXML document.');
  let ocrPage = 0;
  const scannedPdfText = await extractTextFromPdf(createCompressedPdf(''), {
    ocrPageExtractor: async (_buffer, pageNumber) => {
      ocrPage = pageNumber;
      return 'A scanned page recovered by OCR.';
    },
  });
  assert.equal(ocrPage, 1, 'Sparse scanned pages should use the OCR fallback with the original page number.');
  assert.match(scannedPdfText, /Page 1[\s\S]*A scanned page recovered by OCR/);
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  let recoveryAttempts = 0;
  let repairCalls = 0;
  const recoverySpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => undefined;
    recoveryAttempts++;
    process.nextTick(() => {
      child.stderr.end(recoveryAttempts === 1 ? 'Syntax Error: missing trailer dictionary' : '');
      if (recoveryAttempts === 1) child.stdout.end();
      else child.stdout.end('Recovered course text after xref repair.\f');
      setImmediate(() => child.emit('close', recoveryAttempts === 1 ? 1 : 0));
    });
    return child;
  };
  const recovered = await extractTextFromPdf(createCompressedPdf('damaged xref'), {
    pdftotextSpawn: recoverySpawn,
    qpdfRepair: async () => { repairCalls++; return createCompressedPdf('recovered'); },
  });
  assert.equal(repairCalls, 1, 'A structurally damaged PDF should trigger one bounded recovery attempt.');
  assert.match(recovered, /Recovered course text after xref repair/);
  assert.equal(recoveryAttempts, 2, 'Recovered PDF bytes should be passed through the normal Poppler extraction path.');
  let mutoolFallbackCalls = 0;
  let mutoolRetryAttempts = 0;
  const mutoolRetrySpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => undefined;
    mutoolRetryAttempts++;
    process.nextTick(() => {
      child.stderr.end(mutoolRetryAttempts === 1 ? 'Syntax Error: missing trailer dictionary' : '');
      child.stdout.end(mutoolRetryAttempts === 1 ? '' : 'MuPDF reconstructed the damaged course PDF.\f');
      setImmediate(() => child.emit('close', mutoolRetryAttempts === 1 ? 1 : 0));
    });
    return child;
  };
  const mutoolRecovered = await extractTextFromPdf(createCompressedPdf('damaged trailer'), {
    pdftotextSpawn: mutoolRetrySpawn,
    qpdfRepair: async () => { throw new Error('QPDF could not recover the trailer.'); },
    mutoolRepair: async () => { mutoolFallbackCalls++; return createCompressedPdf('mutool repair'); },
  });
  assert.equal(mutoolFallbackCalls, 1, 'MuPDF recovery must run after the first repair method fails.');
  assert.match(mutoolRecovered, /MuPDF reconstructed the damaged course PDF/);
  assert.equal(mutoolRetryAttempts, 2, 'The MuPDF-repaired bytes should re-enter the bounded Poppler extraction path.');
  await assert.rejects(extractTextFromPdf(Buffer.from('not a PDF')), /not a valid PDF/i);
  console.log('✅ PDF reader extracts text, repairs recoverable structures, OCRs sparse pages, and rejects invalid files.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
