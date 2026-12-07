'use strict';
const fs = require('node:fs');
const path = require('node:path');
const launcher = require('./launcher');
const sectiontable = require('./sectiontable');
const jsonfile = require('./jsonfile');
const { git } = require('./git');

const MAX_BYTES = 1024 * 1024;
const RULES = [
  { id: 'SL01', level: 'fail', groups: ['stack'], describe: 'image or FROM with the tag "latest", or with no tag and no digest' },
  { id: 'SL02', level: 'fail', groups: ['stack'], describe: 'a published port without the host IP 127.0.0.1' },
  { id: 'SL03', level: 'fail', groups: ['stack', 'tests'], describe: 'a fixed host port in a ports entry, or a fixed local address in a test' },
  { id: 'SL04', level: 'fail', groups: ['stack', 'launcher', 'tests'], describe: 'a password, secret, token or key written as plain text' },
  { id: 'SL05', level: 'fail', groups: ['tests'], describe: 'a fixed sleep in a test' },
  { id: 'SL06', level: 'fail', groups: ['tests', 'launcher', 'ci'], describe: 'retries or a focused test' },
  { id: 'SL07', level: 'fail', groups: ['tests', 'stack'], describe: 'an in-memory database' },
  { id: 'SL08', level: 'fail', groups: ['stack', 'launcher', 'tests'], describe: 'a URL or host that is not local' },
  { id: 'SL09', level: 'fail', groups: ['launcher', 'stack'], describe: 'a command that reaches outside this machine' },
  { id: 'SL10', level: 'warn', groups: ['stack'], describe: 'an mssql/server image without platform: linux/amd64' },
  { id: 'SL11', level: 'fail', groups: ['stack'], describe: 'an image that is not in the approved "Tools and downloads" table' },
  { id: 'SL12', level: 'fail', groups: ['stack'], describe: 'privileged mode, host network, docker.sock, or a mount that leaves the repo' },
  { id: 'SL13', level: 'warn', groups: ['seed'], describe: 'an e-mail address outside example.com, example.org, .test and .invalid' },
  { id: 'SL14', level: 'fail', groups: ['repo'], describe: '.dev/ is missing in .gitignore while a launcher exists' },
];
const LEVEL = Object.fromEntries(RULES.map((r) => [r.id, r.level]));
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', '0.0.0.0', '+', '*', 'host.docker.internal']);
const SECRET_WORD = '(?:PASSWORD|PASSWD|PWD|SECRET|TOKEN|API_?KEY)';
const SECRET_PAIR = new RegExp(`^\\s*(?:-\\s+|ENV\\s+|ARG\\s+|export\\s+)?["']?([A-Za-z0-9_.:-]*${SECRET_WORD}[A-Za-z0-9_.:-]*)["']?\\s*[:=]\\s*(.*)$`, 'i');
const SECRET_CODE = new RegExp(`\\b([A-Z0-9_]*${SECRET_WORD}[A-Z0-9_]*)\\s*[:=]\\s*["']([^"'\`$\{<%][^"']*)["']`);
const CONN_PASSWORD = /\b(?:Password|Pwd)\s*=\s*([^;"'\s]+)/i;
const CONN_HOST = /\b(?:Server|Host|Data Source)\s*=\s*(?:tcp:)?([^;,"'\s]+)/i;
const URL = /\b([a-z][a-z0-9+.-]*):\/\/([^\s"'`<>)\]]+)/gi;
const OUTWARD = /\bgit\s+push\b|\bgh\s|\bkubectl\b|\bhelm\b|\bterraform\b|\baz\s|\baws\s|\bgcloud\b|\bdocker\s+push\b|\bnpm\s+publish\b|\bnuget\s+push\b/;
const SLEEP = /Thread\.Sleep\(|Task\.Delay\(\s*\d|waitForTimeout\(|new Promise.*setTimeout\(|setTimeout\(.*new Promise|\bsleep\s+\d/;
const RETRY = /\bretries\s*:\s*[1-9]|--retries[ =][1-9]|\[Retry|\.only\(|\bfdescribe\(|\bfit\(/;
const IN_MEMORY = /UseInMemoryDatabase\(|EntityFrameworkCore\.InMemory|:memory:|pg-mem|mongodb-memory-server/;
const TEST_ADDRESS = /\b(?:localhost|127\.0\.0\.1):\d{2,5}\b/;
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;
const MAIL_OK = /(^|\.)example\.(com|org)$|\.test$|\.invalid$/i;
const COMMENT = /^\s*(#|\/\/|REM\s|::)/i;

function unquote(value) {
  const text = String(value).trim().replace(/\s+#.*$/, '').replace(/,$/, '').trim();
  const m = /^(["'])(.*)\1$/.exec(text);
  return m ? m[2] : text;
}

function isCompose(rel) {
  return /(^|\/)(docker-)?compose[^/]*\.ya?ml$/i.test(rel);
}

function isDockerfile(rel) {
  return /(^|\/)Dockerfile[^/]*$/i.test(rel);
}

// #region Compose

function newService(name, line) {
  return { name, line, image: null, platform: null, build: false, ports: [], volumes: [] };
}

function addItem(list, line, body) {
  const rest = body.replace(/^-\s*/, '');
  const pair = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(rest);
  if (pair) list.items.push({ line, long: { [pair[1]]: unquote(pair[2] || '') } });
  else list.items.push({ line, short: unquote(rest) });
}

/** Read the services of a Compose file by indentation (no YAML parser): parseCompose(text) -> [{ name, line, image, platform, build, ports, volumes }]. */
function parseCompose(text) {
  const services = [];
  let top = null;
  let indentOfServices = null;
  let service = null;
  let list = null;
  String(text).split(/\r?\n/).forEach((raw, index) => {
    if (/^\s*(#.*)?$/.test(raw)) return;
    const line = index + 1;
    const indent = raw.length - raw.trimStart().length;
    const body = raw.trim();
    if (indent === 0) {
      top = body.replace(/:.*$/, '');
      service = null;
      list = null;
      indentOfServices = null;
      return;
    }
    if (top !== 'services') return;
    if (indentOfServices === null) indentOfServices = indent;
    if (indent === indentOfServices) {
      const m = /^["']?([\w.-]+)["']?:\s*$/.exec(body);
      service = m ? newService(m[1], line) : null;
      if (service) services.push(service);
      list = null;
      return;
    }
    if (!service) return;
    const isItem = /^-(\s|$)/.test(body);
    if (list) {
      if (isItem && (list.itemIndent === null || indent === list.itemIndent) && indent >= list.indent) {
        list.itemIndent = indent;
        addItem(list, line, body);
        return;
      }
      if (list.itemIndent !== null && indent > list.itemIndent) {
        const pair = /^([\w.-]+):\s*(.*)$/.exec(body);
        const last = list.items[list.items.length - 1];
        if (pair && last && last.long) last.long[pair[1]] = unquote(pair[2]);
        return;
      }
      list = null;
    }
    const pair = /^([\w.-]+):\s*(.*)$/.exec(body);
    if (!pair) return;
    const [, key, value] = pair;
    if (key === 'image') service.image = { ref: unquote(value), line };
    else if (key === 'platform') service.platform = unquote(value);
    else if (key === 'build') service.build = true;
    else if (key === 'ports' || key === 'volumes') {
      const inline = /^\[(.*)\]$/.exec(value.trim());
      if (inline) {
        for (const part of inline[1].split(',').map((p) => p.trim()).filter(Boolean)) service[key].push({ line, short: unquote(part) });
      } else {
        list = { indent, itemIndent: null, items: service[key] };
      }
    }
  });
  return services;
}

function portFindings(port) {
  const out = [];
  if (port.long) {
    if (port.long.host_ip !== '127.0.0.1') out.push(['SL02', 'port published without host_ip: 127.0.0.1']);
    if (/^\d+$/.test(port.long.published || '')) out.push(['SL03', `fixed host port ${port.long.published}`]);
    return out;
  }
  const names = [];
  const flat = String(port.short).replace(/\/(tcp|udp)$/i, '').replace(/\$\{[^}]*\}/g, (all) => {
    names.push(all);
    return `\u0001${names.length - 1}\u0001`;
  });
  const parts = flat.split(':');
  if (parts.length === 1) {
    out.push(['SL02', 'port published on all interfaces (no host IP)']);
    return out;
  }
  const host = parts[parts.length - 2];
  const ip = parts.slice(0, -2).join(':');
  if (parts.length === 2) out.push(['SL02', 'port published on 0.0.0.0 (no host IP)']);
  else if (ip !== '127.0.0.1') out.push(['SL02', `port published on ${ip.replace(/\u0001\d+\u0001/g, '<variable>')}`]);
  if (/^\d+(-\d+)?$/.test(host)) out.push(['SL03', `fixed host port ${host}`]);
  return out;
}

function mountSource(volume) {
  if (volume.long) return volume.long.source || '';
  return String(volume.short).split(':')[0];
}

function leavesRepo(source) {
  return /^(~|\$HOME|\$\{HOME\}|\.\.(\/|\\|$)|\/)/.test(source) || /(^|\/)\.\.(\/|$)/.test(source);
}

function tagProblem(ref, aliases) {
  if (!ref || ref.includes('${') || ref === 'scratch' || (aliases && aliases.has(ref.toLowerCase()))) return null;
  if (ref.includes('@sha256:')) return null;
  const last = ref.slice(ref.lastIndexOf('/') + 1);
  const colon = last.indexOf(':');
  if (colon < 0) return `image without a tag or digest (${ref})`;
  return last.slice(colon + 1) === 'latest' ? `image tag "latest" (${ref})` : null;
}

function composeFindings(text, shared) {
  const out = [];
  for (const service of parseCompose(text)) {
    if (service.image && !service.build) {
      const problem = tagProblem(service.image.ref);
      if (problem) out.push(['SL01', service.image.line, `${problem} in service ${service.name}`]);
      if (shared.approvedImages && !service.image.ref.includes('${') && !shared.approvedImages.has(service.image.ref)) {
        out.push(['SL11', service.image.line, `image ${service.image.ref} is not in the approved "Tools and downloads" table`]);
      }
    }
    if (service.image && /mssql\/server/i.test(service.image.ref) && service.platform !== 'linux/amd64') {
      out.push(['SL10', service.image.line, `mssql image without platform: linux/amd64 (${service.name})`]);
    }
    for (const port of service.ports) {
      for (const [rule, message] of portFindings(port)) out.push([rule, port.line, `${message} (${service.name})`]);
    }
    for (const volume of service.volumes) {
      const source = mountSource(volume);
      if (/docker\.sock/.test(source)) continue;
      if (leavesRepo(source)) out.push(['SL12', volume.line, `mount of ${source} leaves the repo (${service.name})`]);
    }
  }
  return out;
}

function dockerfileFindings(text, shared) {
  const out = [];
  const aliases = new Set();
  String(text).split(/\r?\n/).forEach((raw, index) => {
    const m = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(raw);
    if (!m) return;
    const ref = m[1];
    const known = aliases.has(ref.toLowerCase());
    const problem = tagProblem(ref, aliases);
    if (problem) out.push(['SL01', index + 1, problem]);
    if (!known && shared.approvedImages && ref !== 'scratch' && !ref.includes('${') && !shared.approvedImages.has(ref)) {
      out.push(['SL11', index + 1, `image ${ref} is not in the approved "Tools and downloads" table`]);
    }
    if (m[2]) aliases.add(m[2].toLowerCase());
  });
  return out;
}

// #endregion

// #region Line rules

function literalSecret(value) {
  const v = unquote(value);
  if (v === '' || /^[${<%[(]/.test(v) || /^\{/.test(v)) return false;
  if (/^(null|true|false|~|\d+(\.\d+)?)$/i.test(v)) return false;
  return !/^\/run\/secrets\//.test(v);
}

function secretFinding(line, groups) {
  const conn = CONN_PASSWORD.exec(line);
  if (conn && !/^[${<%]/.test(conn[1])) return 'password written in a connection string';
  if (groups.includes('stack')) {
    const m = SECRET_PAIR.exec(line);
    if (m && !/(_FILE|File|Path|_PATH)$/.test(m[1]) && literalSecret(m[2])) return `plain value for ${m[1]}`;
    return null;
  }
  const m = SECRET_CODE.exec(line);
  return m ? `plain value for ${m[1]}` : null;
}

function hostOfAuthority(rest) {
  let host = rest.split(/[/?#]/)[0];
  if (host.includes('@')) host = host.slice(host.lastIndexOf('@') + 1);
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1).toLowerCase();
  return host.replace(/:\d*$/, '').toLowerCase();
}

function isLocalHost(host, shared) {
  if (host === '' || /[${}%<>]/.test(host)) return true;
  if (LOCAL_HOSTS.has(host) || host.startsWith('(local') || host === '.') return true;
  return shared.services.has(host);
}

function foreignHost(line, groups, shared) {
  if (/"\$schema"|xmlns/.test(line)) return null;
  URL.lastIndex = 0;
  let m = URL.exec(line);
  while (m) {
    const host = hostOfAuthority(m[2]);
    if (m[1].toLowerCase() !== 'file' && !isLocalHost(host, shared)) return host;
    m = URL.exec(line);
  }
  if (groups.includes('stack')) {
    const conn = CONN_HOST.exec(line);
    if (conn) {
      const host = conn[1].replace(/[\\:].*$/, '').toLowerCase();
      if (!isLocalHost(host, shared)) return host;
    }
  }
  return null;
}

function lineFindings(rel, text, groups, shared) {
  const out = [];
  const has = (name) => groups.includes(name);
  const e2e = has('tests') && /(^|\/)e2e\//.test(rel);
  const added = shared.addedOnly ? shared.addedOnly(rel) : null;
  String(text).split(/\r?\n/).forEach((line, index) => {
    const n = index + 1;
    if (line.trim() === '') return;
    if (has('stack') || has('launcher') || has('tests')) {
      const secret = secretFinding(line, groups);
      if (secret) out.push(['SL04', n, secret]);
    }
    if (has('tests')) {
      if (TEST_ADDRESS.test(line)) out.push(['SL03', n, 'fixed local address in a test (read it from DEV_RUN_FILE)']);
      if (SLEEP.test(line)) out.push(['SL05', n, 'fixed sleep']);
    }
    if ((has('tests') || has('launcher') || has('ci')) && RETRY.test(line)) out.push(['SL06', n, 'retries or a focused test']);
    if ((has('tests') || has('stack')) && IN_MEMORY.test(line) && (!added || added.has(n))) out.push(['SL07', n, 'in-memory database']);
    if (has('stack') || has('launcher') || e2e) {
      const host = foreignHost(line, groups, shared);
      if (host) out.push(['SL08', n, `host ${host} is not local`]);
    }
    if ((has('launcher') || has('stack')) && !COMMENT.test(line)) {
      const m = OUTWARD.exec(line);
      if (m) out.push(['SL09', n, `outward command "${m[0].trim()}"`]);
    }
    if (has('stack') && isCompose(rel)) {
      if (/^\s*privileged:\s*["']?true/.test(line)) out.push(['SL12', n, 'privileged: true']);
      if (/^\s*network_mode:\s*["']?host/.test(line)) out.push(['SL12', n, 'network_mode: host']);
      if (/docker\.sock/.test(line)) out.push(['SL12', n, 'mount of docker.sock']);
    }
    if (has('seed')) {
      EMAIL.lastIndex = 0;
      let m = EMAIL.exec(line);
      while (m) {
        if (!MAIL_OK.test(m[1])) {
          out.push(['SL13', n, `e-mail address at ${m[1]}`]);
          break;
        }
        m = EMAIL.exec(line);
      }
    }
  });
  return out;
}

// #endregion

/** Lint the text of one file: lintText(rel, text, { groups, services, approvedImages }) -> findings. */
function lintText(rel, text, options) {
  const opts = options || {};
  const groups = opts.groups || launcher.groupsOf(rel);
  const shared = {
    services: opts.services instanceof Set ? opts.services : new Set(opts.services || []),
    approvedImages: opts.approvedImages ? new Set(opts.approvedImages) : null,
    addedOnly: opts.addedOnly || null,
  };
  if (groups.includes('stack') && isCompose(rel)) {
    for (const service of parseCompose(text)) shared.services.add(service.name.toLowerCase());
  }
  let raw = lineFindings(rel, text, groups, shared);
  if (groups.includes('stack') && isCompose(rel)) raw = raw.concat(composeFindings(text, shared));
  if (groups.includes('stack') && isDockerfile(rel)) raw = raw.concat(dockerfileFindings(text, shared));
  const seen = new Set();
  return raw
    .filter(([rule, line]) => !seen.has(`${rule}:${line}`) && seen.add(`${rule}:${line}`))
    .map(([rule, line, message]) => ({ rule, level: LEVEL[rule], file: rel, line, text: message }))
    .sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

function readText(top, rel) {
  const file = path.join(top, ...rel.split('/'));
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    const buffer = fs.readFileSync(file);
    return buffer.includes(0) ? null : buffer.toString('utf8');
  } catch (err) {
    return null;
  }
}

function addedLines(top, base, rel) {
  const r = git(top, ['diff', '-U0', String(base), '--', rel]);
  if (r.code !== 0 || r.stdout.trim() === '') return null;
  const lines = new Set();
  for (const m of r.stdout.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
    const count = m[2] === undefined ? 1 : Number(m[2]);
    for (let i = 0; i < count; i += 1) lines.add(Number(m[1]) + i);
  }
  return lines;
}

/**
 * Lint the stack, launcher, test, CI and seed files of a checkout: lintStack(top, { changedSince, exceptions, approvedImages }) -> { files, findings, allowed }.
 * @remarks `files` counts the files that were read. With `changedSince` only files changed since that commit are read, and SL07 counts only added lines. A finding that matches an exception (rule, file, line) moves to `allowed`.
 */
function lintStack(top, options) {
  const opts = options || {};
  const all = launcher.listFiles(top);
  const scope = opts.changedSince ? new Set(launcher.changedFiles(top, opts.changedSince)) : null;
  const services = new Set();
  for (const rel of all.filter(isCompose)) {
    const text = readText(top, rel);
    if (text !== null) for (const service of parseCompose(text)) services.add(service.name.toLowerCase());
  }
  const addedOnly = opts.changedSince ? (rel) => addedLines(top, opts.changedSince, rel) : null;
  let files = 0;
  let found = [];
  for (const rel of all) {
    if (scope && !scope.has(rel)) continue;
    const groups = launcher.groupsOf(rel);
    if (groups.length === 0) continue;
    const text = readText(top, rel);
    if (text === null) continue;
    files += 1;
    found = found.concat(lintText(rel, text, { groups, services, approvedImages: opts.approvedImages, addedOnly }));
  }
  if (all.includes('dev') && (!scope || scope.has('dev') || scope.has('.gitignore'))) {
    const ignore = readText(top, '.gitignore') || '';
    if (!ignore.split(/\r?\n/).some((line) => /^\/?\.dev\/?\s*$/.test(line))) {
      found.push({ rule: 'SL14', level: 'fail', file: '.gitignore', line: 1, text: '.dev/ is missing in .gitignore' });
    }
  }
  const exceptions = opts.exceptions || [];
  const findings = [];
  const allowed = [];
  for (const finding of found) {
    const match = exceptions.find((e) => e.rule === finding.rule && e.file === finding.file && Number(e.line) === finding.line);
    if (match) allowed.push({ rule: finding.rule, file: finding.file, line: finding.line, reason: match.reason });
    else findings.push(finding);
  }
  return { files, findings, allowed };
}

/** Exception lines of the "Local stack" section: `Exception: SLnn <file>:<line> <reason>` -> [{ rule, file, line, reason }]. */
function readExceptions(designText) {
  const part = sectiontable.section(designText, 'Local stack');
  if (!part) return [];
  const out = [];
  for (const line of part.lines) {
    const m = /^\s*(?:[-*]\s+)?Exception:\s*(SL\d{2})\s+(\S+):(\d+)\s+(.*\S)\s*$/.exec(line);
    if (m) out.push({ rule: m[1], file: m[2], line: Number(m[3]), reason: m[4] });
  }
  return out;
}

function cell(cells, prefix) {
  const key = Object.keys(cells).find((name) => name.toLowerCase().startsWith(prefix));
  return key ? cells[key] : '';
}

/**
 * Rows of the "Tools and downloads" table: [{ name, version, size, neededFor, sendsOut, licence, install, ifDeclined }]. No section or no table gives [].
 * @remarks The first column may have the old header `Name`.
 */
function readTools(designText) {
  const part = sectiontable.section(designText, 'Tools and downloads');
  if (!part) return [];
  return sectiontable.table(part.lines).map(({ cells }) => ({
    name: cell(cells, 'tool') || cell(cells, 'name'), version: cell(cells, 'version'), size: cell(cells, 'size'), neededFor: cell(cells, 'needed'),
    sendsOut: cell(cells, 'sends'), licence: cell(cells, 'licen'), install: cell(cells, 'install'), ifDeclined: cell(cells, 'if declined'),
  }));
}

/** The image reference of a tools row, or null when the row is a tool: `postgres:17-alpine`, `otel/collector:0.1`. */
function imageRef(row) {
  const token = String(row.name).trim().split(/\s+/)[0].replace(/^`|`$/g, '');
  if (!/^[a-z0-9][a-z0-9._/-]*(:[\w][\w.-]*)?(@sha256:[0-9a-f]+)?$/.test(token)) return null;
  return token.includes('/') || token.includes(':') ? token : null;
}

function approvedDesign(ctx) {
  try {
    const found = require('./approved').textOf(ctx, `${ctx.feature.docsRel}/design.md`);
    return found ? found.text : null;
  } catch (err) {
    return null;
  }
}

function saveRecord(ctx, record) {
  const dir = ctx.feature.paths.evidence || path.join(ctx.feature.dir, 'evidence');
  fs.mkdirSync(dir, { recursive: true });
  const name = `stacklint-${String(record.tree || 'notree').slice(0, 8)}.json`;
  jsonfile.writeJsonAtomic(path.join(dir, name), record);
  return `evidence/${name}`;
}

/**
 * Lint the stack for a feature, write the record and the event `stacklint.run`: run(ctx, { scope, changed }) -> { ok, problems, result, record, files, findings, allowed }.
 * @remarks `changed` is a base commit, or `true` for the base commit of the feature. `ok` is false when a rule of level fail has a finding. `problems` holds one line per such finding. Exceptions and the image list come only from the approved design.md. No file to check gives result "skipped" with ok true; with a base commit and no changed file the result is "green".
 */
function run(ctx, options) {
  const opts = options || {};
  const design = approvedDesign(ctx);
  const tools = design ? readTools(design) : [];
  const images = tools.map(imageRef).filter(Boolean);
  const base = ctx.feature.control.base;
  const since = opts.changed === true ? (base && base.sha) || null : opts.changed || null;
  const found = lintStack(ctx.repo.top, {
    changedSince: since,
    exceptions: design ? readExceptions(design) : [],
    approvedImages: images.length ? images : null,
  });
  const fails = found.findings.filter((f) => f.level === 'fail');
  const warns = found.findings.filter((f) => f.level === 'warn');
  const result = found.files === 0 && found.findings.length === 0 && !since ? 'skipped' : fails.length ? 'red' : 'green';
  const scope = opts.scope || (since ? 'changed' : 'all');
  const record = {
    kind: 'stacklint', schema: 1, result, tree: ctx.live.tree(), scope, since, files: found.files,
    findings: found.findings, allowed: found.allowed, time: ctx.now().toISOString(),
  };
  const rel = saveRecord(ctx, record);
  ctx.append('stacklint.run', { ok: fails.length === 0, result, tree: record.tree, scope, fail: fails.length, warn: warns.length, record: rel });
  return {
    ok: fails.length === 0, problems: fails.map((f) => `${f.rule} ${f.file}:${f.line} ${f.text}`), result, record: rel,
    files: found.files, findings: found.findings, allowed: found.allowed, data: record,
  };
}

module.exports = { RULES, lintStack, lintText, parseCompose, readExceptions, readTools, imageRef, run };
