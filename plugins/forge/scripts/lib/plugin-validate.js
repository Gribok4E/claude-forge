'use strict';

const BIN_WARNING = 'bin: claude.ai refuses a plugin with files in its bin/ folder, though Claude Code loads it.';
const STRICT_END = '✘ Validation failed (--strict treats warnings as errors)';

/**
 * Judge the output of "claude plugin validate --strict": { ok, binWarning }.
 * @remarks Forge ships bin/ on purpose, so exactly one warning is accepted: that claude.ai refuses bin/. Any other warning or error, and any output of an unknown form, is red.
 */
function judge(code, text) {
  if (code === 0) return { ok: true, binWarning: false };
  const red = { ok: false, binWarning: false };
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const end = lines.indexOf('Provides:');
  if (code !== 1 || end < 0 || !lines.includes(STRICT_END)) return red;
  const head = lines.slice(0, end);
  const found = head.filter((line) => /^[⚠✘]/u.test(line));
  const items = head.filter((line) => line.startsWith('❯'));
  if (found.length !== 1 || found[0] !== '⚠ Found 1 warning:') return red;
  if (items.length !== 1 || !items[0].slice(1).trim().startsWith(BIN_WARNING)) return red;
  return { ok: true, binWarning: true };
}

module.exports = { judge, BIN_WARNING, STRICT_END };
