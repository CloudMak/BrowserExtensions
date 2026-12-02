// Google Apps Script for the "YouTube Subtitle Word Translator" extension.
// Paste into Extensions > Apps Script of your spreadsheet, then
// Deploy > New deployment > Web app (Execute as: Me, Who has access: Anyone).
// Each clicked word becomes a row:
// English | Russian | Type | Example | Context | Context (RU)

var HEADER = ["English", "Russian", "Type", "Example", "Context", "Context (RU)"];

function doPost(e) {
  var data = JSON.parse(e.postData.contents);
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  ensureHeader(sheet);
  sheet.appendRow([
    data.en || "",
    data.ru || "",
    data.type || "",
    data.example || "",
    data.context || "",
    data.contextRu || "",
  ]);
  return ContentService.createTextOutput(JSON.stringify({ ok: true })).setMimeType(
    ContentService.MimeType.JSON
  );
}

function ensureHeader(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADER);
    sheet.setFrozenRows(1);
    return;
  }
  var first = sheet.getRange(1, 1, 1, HEADER.length).getValues()[0];
  if (first.join("|") === HEADER.join("|")) return;
  sheet.getRange(1, 1, 1, HEADER.length).setValues([HEADER]);
  sheet.setFrozenRows(1);
}
