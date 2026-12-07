'use strict';
const proc = require('./proc');

const TIMEOUT_MS = 10000;
const NOT_STARTED = 127;
const PROJECT_LABEL = 'com.docker.compose.project';
const SERVICE_LABEL = 'com.docker.compose.service';
const INSTANCE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const ARCHES = { aarch64: 'arm64', arm64: 'arm64', x86_64: 'amd64', amd64: 'amd64', x64: 'amd64' };
const UNITS = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4 };
const memo = new WeakMap();

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function docker(args, env, timeoutMs) {
  try {
    return proc.run('docker', args, { env, timeoutMs: timeoutMs || TIMEOUT_MS });
  } catch (err) {
    return { code: NOT_STARTED, stdout: '', stderr: String((err && err.message) || err), timedOut: false };
  }
}

function lines(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function cleanVersion(value) {
  const found = /^v?(\d+(?:\.\d+)*[0-9A-Za-z.+~-]*)$/.exec(String(value === undefined || value === null ? '' : value).trim());
  return found ? found[1].slice(0, 40) : null;
}

/** Docker name of a CPU architecture: normArch('aarch64') -> 'arm64'. Unknown names are kept in lower case; no value gives null. */
function normArch(value) {
  const text = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  if (text === '') return null;
  return ARCHES[text] || (/^[a-z0-9_]{1,20}$/.test(text) ? text : null);
}

function parseJson(text) {
  try {
    const value = JSON.parse(String(text || '').trim());
    return value && typeof value === 'object' ? value : null;
  } catch (err) {
    return null;
  }
}

function pluginVersion(info, name) {
  const plugins = info && info.ClientInfo && Array.isArray(info.ClientInfo.Plugins) ? info.ClientInfo.Plugins : [];
  const found = plugins.find((plugin) => plugin && plugin.Name === name);
  return found ? cleanVersion(found.Version) : null;
}

/** Pure reader of one `docker info --format {{json .}}` result: parseInfo({ code, stdout, timedOut }) -> the dockerInfo shape. */
function parseInfo(result) {
  const out = { available: false, running: false, version: null, arch: null, memTotalBytes: null, composeVersion: null };
  if (!result || result.code === NOT_STARTED) return out;
  out.available = true;
  const info = parseJson(result.stdout);
  if (!info) return out;
  const client = info.ClientInfo && typeof info.ClientInfo === 'object' ? info.ClientInfo : {};
  const server = cleanVersion(info.ServerVersion);
  const errors = Array.isArray(info.ServerErrors) ? info.ServerErrors.length : 0;
  out.running = result.code === 0 && !result.timedOut && server !== null && errors === 0;
  out.version = out.running ? server : cleanVersion(client.Version);
  out.arch = (out.running && normArch(info.Architecture)) || normArch(client.Arch);
  out.memTotalBytes = out.running && Number.isFinite(info.MemTotal) && info.MemTotal > 0 ? info.MemTotal : null;
  out.composeVersion = pluginVersion(info, 'compose');
  return out;
}

/**
 * Facts about the local Docker: { available, running, version, arch, memTotalBytes, composeVersion }. Missing values are null.
 * options: { timeoutMs } for each docker call (default 10 s). Read-only; never throws.
 */
function dockerInfo(env, options) {
  const timeoutMs = (options && options.timeoutMs) || TIMEOUT_MS;
  const result = docker(['info', '--format', '{{json .}}'], env, timeoutMs);
  const out = parseInfo(result);
  if (out.available && !result.timedOut && out.composeVersion === null) {
    const compose = docker(['compose', 'version', '--short'], env, timeoutMs);
    if (compose.code === 0) out.composeVersion = cleanVersion(lines(compose.stdout)[0]);
  }
  return out;
}

/** dockerInfo for a ctx, asked once per ctx object (the doctor checks `docker` and `compose` share it). */
function infoFor(ctx, options) {
  if (!ctx || typeof ctx !== 'object') return dockerInfo(undefined, options);
  if (!memo.has(ctx)) memo.set(ctx, dockerInfo(ctx.env, options));
  return memo.get(ctx);
}

function projectFilter(instance) {
  if (typeof instance !== 'string' || !INSTANCE.test(instance)) {
    throw fail('EARG', 'dockerq: the instance name must be letters, digits, ".", "_" or "-"');
  }
  return `label=${PROJECT_LABEL}=${instance}`;
}

function listNames(args, env, errors) {
  const result = docker(args, env);
  if (result.code !== 0) {
    errors.push(`docker ${args[0]}: exit ${result.code}`);
    return [];
  }
  return lines(result.stdout);
}

/**
 * Docker objects of one Compose project: { containers, volumes, networks, error }.
 * error is null, or a short text when a query failed (the lists are then not complete). Throws EARG for a bad instance name.
 */
function projectObjects(instance, env) {
  const filter = projectFilter(instance);
  const errors = [];
  const containers = listNames(['ps', '-a', '--filter', filter, '--format', '{{.Names}}'], env, errors);
  const volumes = listNames(['volume', 'ls', '--filter', filter, '--format', '{{.Name}}'], env, errors);
  const networks = listNames(['network', 'ls', '--filter', filter, '--format', '{{.Name}}'], env, errors);
  return { containers, volumes, networks, error: errors.length ? errors.join('; ') : null };
}

function imageArch(image, env) {
  if (!image || image.startsWith('-')) return null;
  const result = docker(['image', 'inspect', '--format', '{{.Architecture}}', image], env);
  return result.code === 0 ? normArch(lines(result.stdout)[0]) : null;
}

/** Images of one Compose project: [{ service, image, arch }]. arch is null when the image is not readable. Throws EARG for a bad instance name. */
function projectImages(instance, env) {
  const filter = projectFilter(instance);
  const format = `{{.Label "${SERVICE_LABEL}"}}\t{{.Image}}`;
  const result = docker(['ps', '-a', '--filter', filter, '--format', format], env);
  if (result.code !== 0) return [];
  const seen = new Set();
  const arches = new Map();
  const out = [];
  for (const line of lines(result.stdout)) {
    const [service, image] = line.split('\t').map((part) => (part || '').trim());
    if (!service || !image || seen.has(service + '\t' + image)) continue;
    seen.add(service + '\t' + image);
    if (!arches.has(image)) arches.set(image, imageArch(image, env));
    out.push({ service, image, arch: arches.get(image) });
  }
  return out.sort((a, b) => (a.service < b.service ? -1 : a.service > b.service ? 1 : 0));
}

/** Bytes of a Docker size text: parseBytes('1.5GiB') -> 1610612736. No number or unknown unit gives null. */
function parseBytes(text) {
  const found = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]+)\s*$/.exec(String(text || ''));
  if (!found) return null;
  const unit = UNITS[found[2].toLowerCase()];
  return unit ? Math.round(Number(found[1]) * unit) : null;
}

/** Memory that the running containers use now, in bytes; 0 with no container; null when Docker does not answer. */
function memoryInUse(env) {
  const result = docker(['stats', '--no-stream', '--format', '{{.MemUsage}}'], env);
  if (result.code !== 0) return null;
  let total = 0;
  for (const line of lines(result.stdout)) {
    const used = parseBytes(line.split('/')[0]);
    if (used === null) return null;
    total += used;
  }
  return total;
}

/** True when the image is in the local image store. Never pulls. */
function imagePresent(ref, env) {
  if (typeof ref !== 'string' || ref.trim() === '' || ref.startsWith('-') || /\s/.test(ref)) return false;
  return docker(['image', 'inspect', '--format', '{{.Id}}', ref], env).code === 0;
}

module.exports = { dockerInfo, infoFor, projectObjects, projectImages, memoryInUse, imagePresent, parseInfo, parseBytes, normArch, TIMEOUT_MS };
