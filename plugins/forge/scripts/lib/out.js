'use strict';
const fs = require('fs');
const path = require('path');

/** Create a line printer that prints at most maxLines lines and sends every line to the log file. */
function createOutput(options = {}) {
  const maxLines = options.maxLines || 40;
  const logFile = options.logFile || null;
  const stream = options.stream || process.stdout;
  let total = 0;
  let printed = 0;
  let held = null;
  let result = null;
  let logReady = false;

  function print(text) {
    stream.write(text + '\n');
    printed += 1;
  }

  function log(list) {
    if (!logFile) return;
    if (!logReady) fs.mkdirSync(path.dirname(logFile), { recursive: true });
    logReady = true;
    fs.appendFileSync(logFile, list.join('\n') + '\n');
  }

  function line(text) {
    const list = String(text).replace(/\r?\n$/, '').split(/\r?\n/);
    log(list);
    for (const item of list) {
      total += 1;
      if (total < maxLines) print(item);
      else if (total === maxLines) held = item;
    }
  }

  function lines(list) {
    for (const item of list) line(item);
  }

  function finish() {
    if (result) return result;
    if (total === maxLines) print(held);
    if (total > maxLines) {
      const rest = total - (maxLines - 1);
      print(logFile ? `... ${rest} more lines: ${logFile}` : `... ${rest} more lines`);
    }
    result = { printed, total };
    return result;
  }

  return { line, lines, finish };
}

module.exports = { createOutput };
