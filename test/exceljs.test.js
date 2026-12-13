// exceljs round-trip for the training-plan upload (xlsx.load) and export (xlsx.write).
// package.json pins exceljs's transitive `unzipper` to 0.12.5 (GHSA-2756-j7rr-9464, Zip Slip).
// That version breaks exceljs's *streaming* reader (stream.xlsx.WorkbookReader), which FitFlex
// never uses; these tests guard the two paths it does use. No database needed.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('stream');
const ExcelJS = require('exceljs');

test('xlsx export (write to a stream) then upload (load from a buffer) round-trips cells', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Week 1');
  ws.getCell('A1').value = 'Mon';
  ws.getCell('B1').value = '5 km easy';
  ws.getCell('A2').value = 'Thu';
  ws.getCell('B2').value = '6 x 800 m';

  const out = new PassThrough();
  const chunks = [];
  out.on('data', (c) => chunks.push(c));
  await wb.xlsx.write(out);
  out.end();

  const back = new ExcelJS.Workbook();
  await back.xlsx.load(Buffer.concat(chunks));
  const sheet = back.getWorksheet('Week 1');
  assert.equal(sheet.getCell('B1').value, '5 km easy');
  assert.equal(sheet.getCell('B2').value, '6 x 800 m');
});

test('server.js uses only the non-streaming exceljs reader', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(!/WorkbookReader|stream\.xlsx/.test(src),
    'The streaming reader breaks with the pinned unzipper 0.12.5. Remove the override in package.json or avoid the streaming reader.');
});
