'use strict';
const state = require('./state');

const TAGS = ['money', 'permissions', 'state', 'personal-data'];
const ENUMS = {
  data: ['none', 'additive', 'migrate'],
  contract: ['none', 'add', 'break'],
  component: ['no', 'yes'],
  ui: ['none', 'existing', 'new'],
  routes: ['no', 'yes'],
};
const COUNTS = ['features', 'req', 'areas'];
const SIZES = ['files', 'lines'];
const ORDER = ['features', 'req', 'areas', 'data', 'contract', 'component', 'ui', 'routes', 'tags', 'files', 'lines'];
const OPTIONAL = new Set(['routes', 'tags', 'files', 'lines']);
const TIERS = ['S', 'M', 'L'];
const WHOLE = /^\d{1,6}$/;

function readValue(key, value, shape, errors) {
  if (COUNTS.includes(key) || SIZES.includes(key)) {
    const min = COUNTS.includes(key) ? 1 : 0;
    if (!WHOLE.test(value) || Number(value) < min) errors.push(`${key} must be a whole number >= ${min}`);
    else shape[key] = Number(value);
  } else if (key === 'tags') {
    shape.tags = value === '' || value === 'none' ? [] : value.split('+').map((tag) => tag.trim());
    for (const tag of shape.tags) if (!TAGS.includes(tag)) errors.push(`unknown tag: ${tag || '(empty)'} (tags: ${TAGS.join(', ')})`);
  } else if (ENUMS[key]) {
    if (!ENUMS[key].includes(value)) errors.push(`${key} must be one of: ${ENUMS[key].join(', ')}`);
    else shape[key] = value;
  } else {
    errors.push(`unknown key: ${key} (keys: ${ORDER.join(', ')})`);
  }
}

/** Read "features=1,req=2,areas=1,data=none,..." into a shape, or { error: [lines] }. */
function parseShape(str) {
  const shape = { tags: [] };
  const errors = [];
  const seen = new Set();
  if (typeof str !== 'string' || str.trim() === '') return { error: ['the shape is empty: use ' + ORDER.slice(0, 7).map((key) => key + '=...').join(',')] };
  for (const pair of str.split(/[,;]/).map((part) => part.trim()).filter(Boolean)) {
    const at = pair.indexOf('=');
    const key = at === -1 ? pair : pair.slice(0, at).trim();
    if (at === -1) errors.push(`"${pair.slice(0, 40)}" must have the form key=value`);
    else if (seen.has(key)) errors.push(`${key} is given twice`);
    else readValue(key, pair.slice(at + 1).trim(), shape, errors);
    seen.add(key);
  }
  for (const key of ORDER) {
    if (!OPTIONAL.has(key) && !seen.has(key)) errors.push(COUNTS.includes(key) ? `${key} must be a whole number >= 1` : `${key} must be one of: ${ENUMS[key].join(', ')}`);
  }
  return errors.length > 0 ? { error: errors } : shape;
}

/** The shape as one string in the form that parseShape reads. */
function formatShape(shape) {
  const parts = [];
  for (const key of ORDER) {
    const value = shape[key];
    if (key === 'tags') {
      if (Array.isArray(value) && value.length > 0) parts.push('tags=' + value.join('+'));
    } else if (value !== undefined && value !== null) {
      parts.push(`${key}=${value}`);
    }
  }
  return parts.join(',');
}

function blockersOfS(shape, isNew) {
  const out = [];
  if (isNew) out.push('new product (milestone 1 builds the platform)');
  if (shape.features === 2) out.push('2 features: one forge run per feature is smaller (recommended), or one size M run for both');
  if (shape.req > 3) out.push(`${shape.req} requirements (S: at most 3)`);
  if (shape.areas > 1) out.push(`${shape.areas} areas (S: 1)`);
  if (shape.data !== 'none') out.push(`data change: ${shape.data}`);
  if (shape.contract === 'break') out.push('breaking contract change');
  if (shape.component === 'yes') out.push('new component or integration');
  if (shape.ui === 'new') out.push('new screens');
  return out;
}

function depthPoints(shape, tier) {
  const tags = shape.tags || [];
  const points = [];
  if (tags.includes('money')) points.push('money rule');
  if (tags.includes('permissions') || tags.includes('personal-data')) points.push('permissions or personal data');
  if (shape.data === 'migrate') points.push('existing data is migrated');
  if (shape.contract === 'break') points.push('breaking contract change');
  if (tier === 'L') points.push('size L');
  return points;
}

function known(value, max) {
  return Number.isInteger(value) && value <= max;
}

/** The tier and depth rule: { tier, why, split, depth, depthWhy, quickHint, attackerAtS }. First match wins. */
function proposeTier(shape, repoKind) {
  const isNew = repoKind === 'new';
  const tags = shape.tags || [];
  const why = [];
  let tier;
  let split = false;
  if (shape.features >= 3 || (shape.features >= 2 && isNew)) {
    tier = 'L';
    why.push(`${shape.features} features that can ship alone`);
  } else if (shape.req > 12) {
    tier = 'L';
    why.push(`${shape.req} requirements (more than 12 do not fit one spec)`);
  } else {
    const blockers = blockersOfS(shape, isNew);
    split = shape.features === 2;
    tier = blockers.length > 0 ? 'M' : 'S';
    if (blockers.length > 0) why.push(...blockers);
    else why.push('1 feature, at most 3 requirements, 1 area, no data change, no new component, no new screens');
  }
  const depthWhy = depthPoints(shape, tier);
  return {
    tier,
    why,
    split,
    depth: tier !== 'S' && depthWhy.length >= 2 ? 'deep' : 'standard',
    depthWhy,
    quickHint: tier === 'S' && shape.req <= 1 && known(shape.files, 5) && known(shape.lines, 150)
      && shape.contract === 'none' && shape.ui === 'none' && tags.length === 0,
    attackerAtS: tier === 'S' && (tags.length > 0 || shape.contract === 'add' || shape.routes === 'yes'),
  };
}

/** 0, 1 or 2 for S, M or L; -1 for another value. */
function tierRank(tier) {
  return TIERS.indexOf(tier);
}

/** The gate names of a tier without UI gates and milestones, in order. */
function baseGates(tier) {
  if (tier === 'L') return state.gatesFor({ kind: 'program', tier, ui: false });
  return [...state.gatesFor({ kind: 'feature', tier, ui: false }), 'finish'];
}

module.exports = { parseShape, formatShape, proposeTier, tierRank, baseGates, TAGS, ENUMS, TIERS };
