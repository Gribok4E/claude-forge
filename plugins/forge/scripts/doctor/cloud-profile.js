'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_NAME = 60;

function homeOf(env) {
  return (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
}

function nameOf(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[^\w.+\- ]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\ufeff/, '');
  } catch (err) {
    return null;
  }
}

function awsProfile(env, home) {
  const named = nameOf(env.AWS_PROFILE);
  if (named !== '') return named;
  return fs.existsSync(path.join(home, '.aws', 'credentials')) ? 'default' : '';
}

function azureSubscription(home) {
  const text = readText(path.join(home, '.azure', 'azureProfile.json'));
  if (text === null) return '';
  try {
    const list = JSON.parse(text).subscriptions;
    const active = Array.isArray(list) ? list.find((item) => item && item.isDefault === true) : null;
    return active ? nameOf(active.name) : '';
  } catch (err) {
    return '';
  }
}

function gcloudConfig(env, home, platform) {
  const dir = platform === 'win32' && env.APPDATA ? path.join(env.APPDATA, 'gcloud') : path.join(home, '.config', 'gcloud');
  const text = readText(path.join(dir, 'active_config'));
  return text === null ? '' : nameOf(text.split(/\r?\n/)[0]);
}

/** Verdict. options: { env, home, platform }. Names only; it calls no program. */
function inspect(options) {
  const opts = options || {};
  const env = opts.env || {};
  const home = opts.home || homeOf(env);
  const found = [
    ['aws profile', awsProfile(env, home)],
    ['azure subscription', azureSubscription(home)],
    ['gcloud config', gcloudConfig(env, home, opts.platform || process.platform)],
  ].filter((item) => item[1] !== '');
  if (found.length === 0) return { status: 'ok', line: 'cloud logins: none found', fix: '' };
  return {
    status: 'warn',
    line: `cloud logins: ${found.map((item) => `${item[0]} ${item[1]}`).join(', ')}. The shell guard asks before aws, az, gcloud, terraform.`,
    fix: 'nothing to do when you want these logins. Forge calls no cloud command by itself',
  };
}

function run(ctx) {
  return inspect({ env: ctx.env || process.env });
}

module.exports = { name: 'cloud-profile', run, inspect };
