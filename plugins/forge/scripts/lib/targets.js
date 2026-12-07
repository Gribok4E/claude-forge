'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { git } = require('./git');

const KINDS = ['unit', 'integration', 'app', 'e2e', 'attack'];
const PLACEHOLDER = /\$\{[^}]*\}|\$\([^)]*\)|%[A-Za-z_][A-Za-z0-9_]*%|\{\{[^}]*\}\}|#\{[^}]*\}#?|__[A-Z][A-Z0-9_]*__|<[A-Za-z][A-Za-z0-9_ -]*>/;
const HOSTLIKE = /^(\[[0-9a-f:]+\]|[A-Za-z0-9_]([A-Za-z0-9_.-]*[A-Za-z0-9])?)(:\d{1,5})?$/i;
const LIST_KEYS = ['files', 'skipSuffix', 'pinVars', 'ignoreHosts', 'ignoreKeys', 'ignoreSchemes', 'envNames', 'cloudSuffix', 'dbSchemes', 'disposableDbParts'];
const PATTERN_KEYS = ['composeFile', 'secretsProject', 'dotnetProject', 'deployFile', 'deployDir', 'deployValue', 'hostKeys', 'connKeys', 'dbKeys', 'fileDbKeys', 'envNever'];
const DOTNET_PIN = { ASPNETCORE_ENVIRONMENT: 'Development', DOTNET_ENVIRONMENT: 'Development' };
const ORDER = { 'not-local': 0, unknown: 1, local: 2 };

const rx = (source, flags = 'i') => new RegExp(source, flags);
const baseOf = (rel) => path.posix.basename(rel).toLowerCase();

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function rulesFile(pluginRoot) {
  return path.join(pluginRoot || path.resolve(__dirname, '..', '..'), 'rules', 'targets.json');
}

/** Read and check rules/targets.json: loadRules(pluginRoot?) -> rules. Throws ETARGETS_RULES. */
function loadRules(pluginRoot) {
  const file = rulesFile(pluginRoot);
  let rules;
  try {
    rules = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    throw fail('ETARGETS_RULES', `rules/targets.json cannot be read (${err.code || 'bad JSON'})`);
  }
  const bad = (key) => fail('ETARGETS_RULES', `rules/targets.json: the key "${key}" is missing or wrong`);
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw bad('(root)');
  for (const key of LIST_KEYS) {
    if (!Array.isArray(rules[key]) || rules[key].length === 0 || rules[key].some((item) => typeof item !== 'string')) throw bad(key);
  }
  for (const key of PATTERN_KEYS) {
    if (typeof rules[key] !== 'string' || rules[key] === '') throw bad(key);
  }
  for (const key of ['maxFileBytes', 'maxFiles']) {
    if (!Number.isInteger(rules[key]) || rules[key] < 1) throw bad(key);
  }
  try {
    for (const source of [...rules.files, ...rules.envNames, ...PATTERN_KEYS.map((key) => rules[key])]) rx(source);
  } catch (err) {
    throw fail('ETARGETS_RULES', 'rules/targets.json holds a pattern that is not a regular expression');
  }
  return rules;
}

function gitList(top, args) {
  let result;
  try {
    result = git(top, ['ls-files', '-z', ...args]);
  } catch (err) {
    throw fail('ETARGETS_GIT', 'git ls-files could not start');
  }
  if (result.code !== 0) throw fail('ETARGETS_GIT', `git ls-files failed (exit ${result.code})`);
  return result.stdout.split('\0').filter(Boolean);
}

function listRepo(top) {
  const tracked = gitList(top, ['-c']);
  const untracked = gitList(top, ['-o', '--exclude-standard']);
  const ignored = gitList(top, ['-o', '-i', '--exclude-standard', '--directory']).filter((rel) => !rel.endsWith('/'));
  return { tracked, all: [...new Set([...tracked, ...untracked, ...ignored])].sort() };
}

function configFiles(all, rules) {
  const patterns = rules.files.map((source) => rx(source));
  return all.filter((rel) => {
    const base = baseOf(rel);
    if (rules.skipSuffix.some((suffix) => base.endsWith(suffix))) return false;
    return patterns.some((pattern) => pattern.test(base));
  });
}

/** 'deploy' or 'run' for a repo-relative file name. */
function layerOf(rel, rules) {
  const stem = baseOf(rel).replace(/\.(json|config|ya?ml|env|properties)$/, '');
  if (rx(rules.deployFile).test(stem)) return 'deploy';
  if (rx(rules.deployDir).test(rel.toLowerCase())) return 'deploy';
  return 'run';
}

/** Names of the services and containers of one compose file, lower case. */
function composeServices(text) {
  const names = new Set();
  let inServices = false;
  let indent = null;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\S/.test(raw)) {
      inServices = /^services\s*:/.test(raw);
      indent = null;
      continue;
    }
    const entry = /^(\s+)([A-Za-z0-9_.-]+)\s*:/.exec(raw);
    if (inServices && entry) {
      if (indent === null) indent = entry[1].length;
      if (entry[1].length === indent) names.add(entry[2].toLowerCase());
    }
    const container = /^\s+container_name\s*:\s*["']?([A-Za-z0-9_.-]+)/.exec(raw);
    if (container) names.add(container[1].toLowerCase());
  }
  return names;
}

/** Split "tcp:host,1433", "host\INSTANCE", "[::1]:5432" or "host:port" into { host, port }. */
function splitHost(value) {
  let text = String(value).trim().replace(/^(tcp|np|lpc|admin):/i, '');
  const slash = text.indexOf('\\');
  if (slash >= 0) text = text.slice(0, slash);
  let port = '';
  let found = /^(.*),(\d{1,5})$/.exec(text);
  if (found) {
    text = found[1];
    port = found[2];
  }
  found = /^(\[[0-9a-f:]+\])(?::(\d{1,5}))?$/i.exec(text);
  if (found) return { host: found[1].slice(1, -1).toLowerCase(), port: found[2] || port };
  found = /^([^:]+):(\d{1,5})$/.exec(text);
  if (found) {
    text = found[1];
    port = found[2];
  }
  return { host: text.toLowerCase(), port };
}

function hostParts(text) {
  return PLACEHOLDER.test(text) ? { host: String(text).trim(), port: '' } : splitHost(text);
}

function isPrivateIp(host) {
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!v4) return /^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host);
  const a = Number(v4[1]);
  const b = Number(v4[2]);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

function shippedCloudSuffix() {
  try {
    return loadRules().cloudSuffix;
  } catch (err) {
    return [];
  }
}

/** Class of one host: classify(host, { hostname, services, cloudSuffix? }) -> [class, hint]. */
function classify(host, ctx) {
  const where = ctx || {};
  const h = String(host).toLowerCase();
  const machine = String(where.hostname || '').toLowerCase();
  const services = where.services || new Set();
  const cloud = where.cloudSuffix || shippedCloudSuffix();
  if (h === '') return ['unknown', 'empty'];
  if (PLACEHOLDER.test(host)) return ['unknown', 'placeholder'];
  if (h === 'localhost' || h.endsWith('.localhost') || /^127\.\d+\.\d+\.\d+$/.test(h) || h === '::1' || h === '0.0.0.0' || h === '::') return ['local', 'loopback'];
  if (h === '(localdb)' || h === '(local)' || h === '.') return ['local', 'loopback'];
  if (h.endsWith('.docker.internal')) return ['local', 'docker-host'];
  if (machine !== '' && (h === machine || h === machine.split('.')[0])) return ['local', 'this-machine'];
  if (!h.includes('.') && services.has(h)) return ['local', 'compose-service'];
  if (isPrivateIp(h)) return ['not-local', 'private-ip'];
  if (cloud.some((suffix) => h.endsWith(suffix))) return ['not-local', 'cloud'];
  if (!h.includes('.') && !h.includes(':')) return ['not-local', 'single-label'];
  return ['not-local', 'public'];
}

function stripJsonComments(text) {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const c = text[i];
    const d = text[i + 1];
    if (inString) {
      out += c;
      if (c === '\\') {
        out += d === undefined ? '' : d;
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i += 1;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      i += 1;
      continue;
    }
    if (c === '/' && d === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && d === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function flatPairs(text) {
  let parsed;
  try {
    parsed = JSON.parse(stripJsonComments(text));
  } catch (err) {
    return null;
  }
  const out = new Map();
  const walk = (value, key) => {
    if (value && typeof value === 'object') {
      for (const name of Object.keys(value)) walk(value[name], key ? key + ':' + name : name);
    } else {
      out.set(key.toLowerCase(), [key, value]);
    }
  };
  walk(parsed, '');
  return out;
}

function settingsEnv(rel) {
  const found = /^appsettings\.(.+)\.json$/i.exec(path.posix.basename(rel));
  return found ? found[1] : null;
}

function syntaxOf(rel) {
  const base = baseOf(rel);
  if (base.endsWith('.json')) return 'json';
  if (base.endsWith('.config') || base.endsWith('.runsettings')) return 'xml';
  if (/\.config\.(js|cjs|mjs|ts|mts|cts)$/.test(base)) return 'js';
  return 'line';
}

function pairsOf(line, syntax) {
  const out = [];
  if (syntax === 'json') {
    for (const m of line.matchAll(/"([^"]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) out.push([m[1], m[2].replace(/\\\\/g, '\\')]);
  } else if (syntax === 'xml') {
    const named = /(?:name|key)\s*=\s*"([^"]*)"[^>]*?(?:value|connectionString)\s*=\s*"([^"]*)"/i.exec(line);
    if (named) out.push([named[1], named[2]]);
    else for (const m of line.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*"([^"]*)"/g)) out.push([m[1], m[2]]);
  } else if (syntax === 'js') {
    for (const m of line.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*['"`]([^'"`]*)['"`]/g)) out.push([m[1], m[2]]);
  } else {
    const m = /^\s*(?:-\s+)?(?:export\s+)?["']?([A-Za-z0-9_$.:-]+)["']?\s*[:=]\s*(.*)$/.exec(line);
    if (m) out.push([m[1], m[2].trim().replace(/\s+#.*$/, '').replace(/^["']|["']$/g, '')]);
  }
  return out;
}

function cleanDb(name) {
  const text = String(name || '').trim();
  return PLACEHOLDER.test(text) ? '' : text;
}

function scanUrls(value, rules, emit) {
  let found = false;
  for (const m of value.matchAll(/([A-Za-z][A-Za-z0-9+.-]{1,20}):\/\/([^\s"'<>\\,;)]+)/g)) {
    const scheme = m[1].toLowerCase();
    if (rules.ignoreSchemes.includes(scheme)) continue;
    let authority = m[2].split(/[/?#]/)[0];
    const rest = m[2].slice(authority.length);
    if (authority.includes('@')) authority = authority.slice(authority.lastIndexOf('@') + 1);
    const { host, port } = hostParts(authority);
    found = true;
    if (rules.ignoreHosts.includes(host)) continue;
    const db = rules.dbSchemes.includes(scheme) ? (/^\/([^/?#]+)/.exec(rest) || [])[1] : '';
    emit({ host, port, db: cleanDb(db), kind: scheme });
  }
  return found;
}

function scanConnection(value, rules, emit) {
  const connRx = new RegExp('(?:^|[;"\'\\s=])(' + rules.connKeys + ')\\s*=\\s*([^;"\'\\r\\n]*)', 'ig');
  const dbRx = new RegExp('(?:^|[;"\'\\s])(?:' + rules.dbKeys + ')\\s*=\\s*([^;"\'\\r\\n]+)', 'i');
  let found = false;
  for (const m of value.matchAll(connRx)) {
    const part = m[2].trim();
    if (!part) continue;
    const key = m[1].toLowerCase();
    found = true;
    if ((key === 'data source' || key === 'datasource') && (part === ':memory:' || /\.(db|sqlite3?|mdf)$/i.test(part))) {
      emit({ fileDb: true, host: '', port: '', db: '', kind: 'file' });
      continue;
    }
    const { host, port } = hostParts(part);
    emit({ host, port, db: cleanDb((dbRx.exec(value) || [])[1]), kind: 'connection-string' });
  }
  return found;
}

function scanSetting(key, value, inConn, rules, emit) {
  const hostKey = rx(rules.hostKeys).test(key.toLowerCase().replace(/^.*(__|:|\.)/, ''));
  if (!key || !(hostKey || inConn)) return;
  const text = value.trim().replace(/[",;]+$/, '');
  if (!text || text === '*' || /^(true|false|null|\d+)$/i.test(text)) return;
  const parts = inConn && !hostKey ? [text.split(/[,;]/)[0]] : text.split(',');
  for (const raw of parts) {
    const part = raw.trim();
    if (!part || /=/.test(part)) continue;
    if (PLACEHOLDER.test(part)) {
      emit({ host: part, port: '', db: '', kind: 'setting' });
      continue;
    }
    if (!HOSTLIKE.test(part)) continue;
    const { host, port } = splitHost(part);
    emit({ host, port, db: '', kind: 'setting' });
  }
}

function scanValue(key, value, inConn, rules, emit) {
  if (scanUrls(value, rules, emit)) return;
  if (scanConnection(value, rules, emit)) return;
  if (new RegExp('(?:^|[;"\'\\s])(?:' + rules.fileDbKeys + ')\\s*=', 'i').test(value)) {
    emit({ fileDb: true, host: '', port: '', db: '', kind: 'file' });
    return;
  }
  scanSetting(key, value, inConn, rules, emit);
}

function findPins(lines, rel, rules) {
  const pinRx = new RegExp('(' + rules.pinVars.join('|') + ')["\']?\\s*[:=]\\s*["\']?([A-Za-z0-9_-]+)');
  const deploy = rx(rules.deployValue);
  const pins = [];
  lines.forEach((line, i) => {
    const found = pinRx.exec(line);
    if (found && deploy.test(found[2])) pins.push({ file: rel, line: i + 1, name: found[1], value: found[2].toLowerCase() });
  });
  return pins;
}

function scanText(text, rel, rules, add) {
  const syntax = syntaxOf(rel);
  const ignored = (key) => rules.ignoreKeys.includes(key.toLowerCase()) || key.toLowerCase().startsWith('xmlns');
  const flat = syntax === 'json' ? flatPairs(text) : null;
  if (flat) {
    for (const [low, [orig, value]] of flat) {
      if (typeof value !== 'string') continue;
      const leaf = orig.split(':').pop();
      if (ignored(leaf)) continue;
      scanValue(leaf, value, low.startsWith('connectionstrings:'), rules, (f) => add({ ...f, file: rel, line: 0, key: orig, keyPath: low }));
    }
    return;
  }
  text.split(/\r?\n/).forEach((line, i) => {
    const all = pairsOf(line, syntax);
    const pairs = all.filter(([key]) => !ignored(key));
    if (pairs.length === 0 && all.length > 0) return;
    const inConn = /connectionstrings(__|:)/i.test(line);
    for (const [key, value] of (pairs.length ? pairs : [['', line]])) {
      scanValue(key, value, inConn, rules, (f) => add({ ...f, file: rel, line: i + 1, key }));
    }
  });
}

function packageText(text) {
  try {
    const json = JSON.parse(text);
    const parts = { ...(json.scripts || {}), ...(typeof json.proxy === 'string' ? { proxy: json.proxy } : {}), ...(json.config || {}) };
    return Object.entries(parts).map(([key, value]) => `"${key}": "${String(value)}"`).join('\n');
  } catch (err) {
    return '';
  }
}

function readLimited(abs, rules) {
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (err) {
    return { missing: true };
  }
  if (!stat.isFile()) return { missing: true };
  if (stat.size > rules.maxFileBytes) return { reason: 'too-large' };
  try {
    return { text: fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '') };
  } catch (err) {
    return { reason: 'unreadable' };
  }
}

function homeOf(env) {
  if (env.HOME || env.USERPROFILE) return env.HOME || env.USERPROFILE;
  return env === process.env ? os.homedir() : null;
}

function secretsPaths(id, env) {
  const out = [];
  if (env.APPDATA) out.push(path.join(env.APPDATA, 'Microsoft', 'UserSecrets', id, 'secrets.json'));
  const home = homeOf(env);
  if (home) out.push(path.join(home, '.microsoft', 'usersecrets', id, 'secrets.json'));
  return out;
}

function userSecrets(top, tracked, env, rules, notRead) {
  const project = rx(rules.secretsProject);
  const texts = [];
  const seen = new Set();
  for (const rel of tracked) {
    if (!project.test(baseOf(rel))) continue;
    const source = readLimited(path.join(top, ...rel.split('/')), rules);
    if (typeof source.text !== 'string') continue;
    for (const m of source.text.matchAll(/<UserSecretsId>\s*([^<\s]+)\s*<\/UserSecretsId>/gi)) {
      const id = m[1];
      if (!/^[A-Za-z0-9_.-]+$/.test(id) || /^\.+$/.test(id) || seen.has(id.toLowerCase())) continue;
      seen.add(id.toLowerCase());
      const label = `user-secrets(${rel})`;
      for (const file of secretsPaths(id, env)) {
        const read = readLimited(file, rules);
        if (read.missing) continue;
        if (read.reason) notRead.push({ file: label, reason: read.reason });
        else texts.push([label + '.json', read.text, label]);
        break;
      }
    }
  }
  return texts;
}

function readConfigs(top, files, rules, notRead) {
  const compose = rx(rules.composeFile);
  const texts = [];
  const services = new Set();
  for (const rel of files.slice(0, rules.maxFiles)) {
    const read = readLimited(path.join(top, ...rel.split('/')), rules);
    if (read.missing) continue;
    if (read.reason) {
      notRead.push({ file: rel, reason: read.reason });
      continue;
    }
    if (compose.test(baseOf(rel))) for (const name of composeServices(read.text)) services.add(name);
    texts.push([rel, baseOf(rel) === 'package.json' ? packageText(read.text) : read.text, rel]);
  }
  if (files.length > rules.maxFiles) notRead.push({ file: `${files.length - rules.maxFiles} more files`, reason: 'limit' });
  return { texts, services };
}

function shadowMap(texts, rules) {
  const shadow = new Map();
  for (const [rel] of texts) {
    if (baseOf(rel) !== 'appsettings.json') continue;
    const dir = path.posix.dirname(rel);
    const siblings = texts.filter(([other]) => path.posix.dirname(other) === dir && settingsEnv(other) && layerOf(other, rules) === 'run');
    if (siblings.length === 0) continue;
    const sets = siblings.map(([, text]) => flatPairs(text));
    if (sets.some((set) => set === null)) continue;
    shadow.set(rel, { has: (key) => sets.every((set) => set.has(key)) });
  }
  return shadow;
}

function scanEnv(env, rules, pins, found) {
  const never = rx(rules.envNever);
  const names = rules.envNames.map((source) => rx(source));
  const deploy = rx(rules.deployValue);
  for (const name of Object.keys(env).sort()) {
    if (never.test(name)) continue;
    const value = String(env[name]);
    if (rules.pinVars.includes(name) && deploy.test(value)) pins.push({ file: 'env', line: 0, name, value: value.toLowerCase() });
    if (!names.some((pattern) => pattern.test(name))) continue;
    scanText(`${name}=${value}`, 'env', rules, (f) => found.push({ ...f, file: 'env', line: 0, key: name, layer: 'run' }));
  }
}

function mergeTargets(found, where) {
  const byId = new Map();
  for (const f of found) {
    const [cls, hint] = f.fileDb ? ['local', 'file'] : classify(f.host, where);
    const name = f.fileDb ? 'file database' : f.host + (f.port ? ':' + f.port : '') + (f.db ? '/' + f.db : '');
    const id = name.toLowerCase();
    let target = byId.get(id);
    if (!target) {
      target = { name, class: cls, hint, kind: f.kind, layer: f.layer, sources: [] };
      byId.set(id, target);
    }
    if (f.layer === 'run') target.layer = 'run';
    else if (f.layer === 'deploy' && target.layer === 'shadowed') target.layer = 'deploy';
    const source = f.file + (f.line ? ':' + f.line : '') + (f.key ? ' ' + f.key : '');
    if (!target.sources.includes(source)) target.sources.push(source);
  }
  return [...byId.values()];
}

function hashOf(targets) {
  const list = targets.map((t) => [t.name, t.class, t.counted]);
  return 'sha256:' + crypto.createHash('sha256').update(JSON.stringify(list)).digest('hex');
}

/** Map of the data targets of a repo: scan(top, env?, { pluginRoot }?) -> { files, mapHash, pins, notRead, targets }. Throws ETARGETS_GIT, ETARGETS_RULES. */
function scan(top, env, options) {
  const environment = env || process.env;
  const rules = loadRules(options && options.pluginRoot);
  const listed = listRepo(top);
  const notRead = [];
  const { texts, services } = readConfigs(top, configFiles(listed.all, rules), rules, notRead);
  const files = texts.length;
  texts.push(...userSecrets(top, listed.tracked, environment, rules, notRead));
  const shadow = shadowMap(texts, rules);
  const pins = [];
  const found = [];
  for (const [rel, text, label] of texts) {
    const layer = label === rel ? layerOf(rel, rules) : 'run';
    if (layer === 'run') pins.push(...findPins(text.split(/\r?\n/), label, rules));
    scanText(text, rel, rules, (f) => {
      const entry = shadow.get(rel);
      const shadowed = Boolean(entry && f.keyPath && entry.has(f.keyPath));
      found.push({ ...f, file: label, layer: shadowed ? 'shadowed' : layer });
    });
  }
  scanEnv(environment, rules, pins, found);
  const pinBroken = pins.length > 0;
  const where = { hostname: os.hostname(), services, cloudSuffix: rules.cloudSuffix };
  const targets = mergeTargets(found, where).map((t) => ({ ...t, counted: t.layer === 'run' || pinBroken }))
    .sort((a, b) => (Number(b.counted) - Number(a.counted)) || (ORDER[a.class] - ORDER[b.class]) || (a.name < b.name ? -1 : 1));
  let n = 0;
  for (const target of targets) {
    if (target.counted && target.class !== 'local') {
      n += 1;
      target.n = n;
    }
  }
  return { files, mapHash: hashOf(targets), pins, notRead, targets };
}

function openOf(map) {
  return map.targets.filter((t) => t.counted && t.class !== 'local');
}

function named(list) {
  return list[0].name + (list.length > 1 ? ` (+${list.length - 1} more)` : '');
}

/** Verdict for one kind of run: verdict(map, null | { accepted: [names] }, kind) -> { ok, reason, open, accepted }. Throws ETARGETS_KIND. */
function verdict(map, confirmed, kind) {
  if (!KINDS.includes(kind)) throw fail('ETARGETS_KIND', `unknown kind "${kind}". Kinds: ${KINDS.join(', ')}`);
  const open = openOf(map);
  const wanted = new Set(((confirmed && confirmed.accepted) || []).map((name) => String(name).toLowerCase()));
  const missing = open.filter((t) => !wanted.has(t.name.toLowerCase()));
  const base = { open: open.map((t) => t.name), accepted: open.filter((t) => wanted.has(t.name.toLowerCase())).map((t) => t.name) };
  const answer = (ok, reason) => ({ ok, reason, ...base });
  if (map.notRead.length > 0) {
    if (confirmed && kind === 'unit') return answer(true, 'unit tests only');
    return answer(false, `targets: scan is not complete: ${map.notRead[0].file} (${map.notRead[0].reason}). Nothing runs.`);
  }
  if (open.length === 0) return answer(true, 'all targets are local');
  if (kind === 'attack') return answer(false, `targets: attack runs need all targets local. Not local: ${named(open)}.`);
  if (!confirmed) return answer(false, `targets: not local: ${named(open)}. The user has not confirmed the map. Run forgectl targets and show it.`);
  if (kind === 'unit') return answer(true, missing.length > 0 ? 'unit tests only' : `${open.length} accepted`);
  if (missing.length > 0) return answer(false, `targets: not accepted: ${named(missing)}. Only unit tests may run.`);
  return answer(true, `${open.length} accepted`);
}

/** Environment every test and app run must set: the Development pin when the repo has a .NET project file, else {}. */
function runEnv(top, options) {
  try {
    const project = rx(loadRules(options && options.pluginRoot).dotnetProject);
    const listed = [...gitList(top, ['-c']), ...gitList(top, ['-o', '--exclude-standard'])];
    return listed.some((rel) => project.test(baseOf(rel))) ? { ...DOTNET_PIN } : {};
  } catch (err) {
    return { ...DOTNET_PIN };
  }
}

/** True when a database name has a part that marks it as a throw-away database (forge, test, tests, e2e, tmp, temp). */
function isDisposableDb(name, options) {
  let parts;
  try {
    parts = loadRules(options && options.pluginRoot).disposableDbParts;
  } catch (err) {
    return false;
  }
  return String(name || '').toLowerCase().split(/[_-]/).some((part) => parts.includes(part));
}

function isQuick(ctx) {
  const control = ctx.feature && ctx.feature.control;
  return Boolean(control && (control.kind === 'quick' || control.tier === 'quick'));
}

/** The last confirmation of the feature: null or { accepted, decision, mapHash }. */
function confirmedOf(ctx) {
  if (!ctx.feature) return null;
  const event = require('./store').lastEvent(ctx, 'targets.confirmed');
  if (!event) return null;
  const data = event.data || {};
  return { accepted: Array.isArray(data.accepted) ? data.accepted : [], decision: data.decision || null, mapHash: data.mapHash || null };
}

/** Scan and judge for a command context: assess(ctx, kind) -> { map, confirmed, result }. Throws. */
function assess(ctx, kind) {
  if (!ctx.repo) throw fail('ETARGETS_GIT', 'not a git repository');
  const map = scan(ctx.repo.top, ctx.env || process.env, { pluginRoot: ctx.pluginRoot });
  const confirmed = confirmedOf(ctx);
  const result = verdict(map, confirmed, kind);
  if (isQuick(ctx) && result.open.length > 0) {
    result.ok = false;
    result.reason = `targets: quick mode runs only when all targets are local. Not local: ${named(openOf(map))}. Use /forge:start.`;
  }
  return { map, confirmed, result };
}

/**
 * The check every test, app start and attack run calls first: guard(ctx, kind) -> { ok, reason, mapHash, open, accepted, runEnv }.
 * @remarks Never throws. Any error gives ok: false.
 */
function guard(ctx, kind) {
  try {
    const { map, result } = assess(ctx, kind);
    return { ...result, mapHash: map.mapHash, runEnv: runEnv(ctx.repo.top, { pluginRoot: ctx.pluginRoot }) };
  } catch (err) {
    const why = String((err && err.message) || err).replace(/\s+/g, ' ').replace(/[.]+$/, '');
    return { ok: false, reason: `targets: the check could not run: ${why}. Nothing runs.`, mapHash: null, open: [], accepted: [], runEnv: {} };
  }
}

function counts(map) {
  const of = (cls) => map.targets.filter((t) => t.counted && t.class === cls).length;
  return { local: of('local'), notLocal: of('not-local'), unknown: of('unknown'), notCounted: map.targets.filter((t) => !t.counted).length };
}

function tagOf(target, accepted) {
  if (!target.counted) return target.layer === 'shadowed' ? 'shadowed' : 'deploy only';
  if (target.class === 'local') return 'local';
  if (accepted.has(target.name.toLowerCase())) return `ACCEPTED #${target.n}`;
  return target.class === 'unknown' ? `UNKNOWN #${target.n}` : `NOT LOCAL #${target.n}`;
}

function rowOf(target, accepted) {
  const shown = target.sources.slice(0, 2).join(', ') + (target.sources.length > 2 ? ` (+${target.sources.length - 2})` : '');
  return `  ${tagOf(target, accepted).padEnd(13)} ${target.name}  [${target.hint}]  ${shown}`;
}

/** The map as text, names only: print(map, acceptedNames?) -> lines (head line, pins, rows, files not read). */
function print(map, acceptedNames) {
  const accepted = new Set((acceptedNames || []).map((name) => String(name).toLowerCase()));
  const c = counts(map);
  const out = [`targets: ${map.files} files read, ${c.local} local, ${c.notLocal} not local, ${c.unknown} unknown, ${c.notCounted} not counted`];
  for (const pin of map.pins) out.push(`  PIN BROKEN    ${pin.file}${pin.line ? ':' + pin.line : ''} sets ${pin.name}=${pin.value}: deploy settings count`);
  for (const target of map.targets) out.push(rowOf(target, accepted));
  for (const item of map.notRead) out.push(`  NOT READ      ${item.file} (${item.reason})`);
  return out;
}

module.exports = {
  KINDS, loadRules, scan, classify, verdict, guard, assess, runEnv, isDisposableDb, print, counts, confirmedOf,
  splitHost, composeServices, layerOf,
};
