'use strict';
const fs = require('node:fs');
const path = require('node:path');
const uiHash = require('./ui-hash');

const ALIAS = /^\{([^{}]+)\}$/;
const WEIGHTS = { thin: 100, light: 300, normal: 400, regular: 400, medium: 500, 'semi-bold': 600, bold: 700, 'extra-bold': 800, black: 900 };
const TYPOGRAPHY = { fontFamily: ['font-family', 'fontFamily'], fontSize: ['font-size', 'dimension'], fontWeight: ['font-weight', 'fontWeight'], lineHeight: ['line-height', 'number'], letterSpacing: ['letter-spacing', 'dimension'] };
const AXES = {
  hue: ['teal', 'blue', 'violet', 'amber', 'green', 'red', 'slate'],
  density: ['compact', 'regular', 'roomy'],
  radius: ['none', 'small', 'large'],
  shell: ['top', 'side', 'rail'],
  type: ['humanist', 'geometric', 'serif', 'mono'],
};
const AXIS_GROUPS = { hue: ['color'], density: ['space', 'size'], radius: ['radius'], shell: [], type: ['font', 'type'] };
const SPACING = /^(margin|padding|gap|row-gap|column-gap|inset|top|right|bottom|left)(-[a-z-]+)?$/;

function fail(message) {
  const err = new Error(message);
  err.code = 'EUITOKEN';
  throw err;
}

function isGroup(node) {
  return node !== null && typeof node === 'object' && !Array.isArray(node) && !('$value' in node);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function mergeInto(target, source) {
  for (const [key, value] of Object.entries(source || {})) {
    const old = target[key];
    if (isGroup(value) && isGroup(old)) mergeInto(old, value);
    else if (old && typeof old === 'object' && '$value' in old && value && typeof value === 'object' && '$value' in value) target[key] = Object.assign({}, old, clone(value));
    else target[key] = clone(value);
  }
  return target;
}

function flatten(node, trail, inherited, out) {
  const type = node.$type || inherited;
  if (!isGroup(node)) {
    out.set(trail.join('.'), { type, value: node.$value, extensions: node.$extensions || {} });
    return out;
  }
  for (const [key, child] of Object.entries(node)) {
    if (key.startsWith('$')) continue;
    const name = trail.concat(key).join('.');
    if (/[{}.]/.test(key)) fail(name + ' has a forbidden character in its name');
    if (child === null || typeof child !== 'object' || Array.isArray(child)) fail(name + ' is not a group and not a token');
    flatten(child, trail.concat(key), type, out);
  }
  return out;
}

function deref(tokens, name, seen) {
  const trail = seen || [];
  if (trail.includes(name)) fail('alias cycle: ' + trail.concat(name).join(' -> '));
  const token = tokens.get(name);
  if (!token) fail('unknown token {' + name + '}' + (trail.length ? ' used by ' + trail[trail.length - 1] : ''));
  const alias = typeof token.value === 'string' && ALIAS.exec(token.value);
  if (!alias) {
    if (!token.type) fail(name + ' has no $type');
    return token;
  }
  const target = deref(tokens, alias[1], trail.concat(name));
  if (token.type && token.type !== target.type) fail(name + ' is ' + token.type + ' but its alias is ' + target.type);
  return target;
}

function literal(tokens, value) {
  if (typeof value === 'string') {
    const alias = ALIAS.exec(value);
    return alias ? literal(tokens, deref(tokens, alias[1]).value) : value;
  }
  if (Array.isArray(value)) return value.map((item) => literal(tokens, item));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, literal(tokens, item)]));
  return value;
}

function round(value, digits) {
  return String(Number(Number(value).toFixed(digits === undefined ? 4 : digits)));
}

function asColor(value) {
  if (typeof value === 'string') {
    const hex = /^#([0-9a-f]{6})$/i.exec(value) || fail('colour "' + value + '" must be #rrggbb or a DTCG colour object');
    return { colorSpace: 'srgb', components: [0, 2, 4].map((at) => parseInt(hex[1].slice(at, at + 2), 16) / 255) };
  }
  if (!value || !Array.isArray(value.components) || value.components.length !== 3) fail('a colour needs 3 components');
  return value;
}

function cssColor(raw) {
  const color = asColor(raw);
  const alpha = color.alpha === undefined ? 1 : color.alpha;
  const tail = alpha < 1 ? ' / ' + round(alpha) : '';
  const parts = color.components;
  if (color.colorSpace === 'srgb') {
    if (alpha < 1) return 'rgb(' + parts.map((part) => round(part * 255, 0)).join(' ') + tail + ')';
    return '#' + parts.map((part) => Math.round(part * 255).toString(16).padStart(2, '0')).join('');
  }
  if (color.colorSpace === 'oklch') return 'oklch(' + parts.map((part) => round(part)).join(' ') + tail + ')';
  if (color.colorSpace === 'display-p3') return 'color(display-p3 ' + parts.map((part) => round(part)).join(' ') + tail + ')';
  return fail('unsupported colorSpace "' + color.colorSpace + '"');
}

function cssDimension(value) {
  if (typeof value === 'string' && /^-?\d*\.?\d+(px|rem|em|%|ms|s|ch|vw|vh)?$/.test(value)) return value;
  if (typeof value === 'number') return round(value);
  if (!value || typeof value.value !== 'number' || typeof value.unit !== 'string') fail('a dimension needs { value, unit }');
  return round(value.value) + value.unit;
}

function cssValue(type, value) {
  switch (type) {
    case 'color': return cssColor(value);
    case 'dimension':
    case 'duration': return cssDimension(value);
    case 'number': return round(value);
    case 'fontWeight': return String(typeof value === 'number' ? value : WEIGHTS[value] || fail('unknown fontWeight "' + value + '"'));
    case 'fontFamily': return [].concat(value).map((name) => (/^[a-z-]+$/.test(name) ? name : '"' + name + '"')).join(', ');
    case 'cubicBezier': return 'cubic-bezier(' + value.map((part) => round(part)).join(', ') + ')';
    case 'strokeStyle': return typeof value === 'string' ? value : fail('only string strokeStyle values are supported');
    case 'shadow':
      return [].concat(value).map((shadow) => [shadow.inset ? 'inset' : '', cssDimension(shadow.offsetX), cssDimension(shadow.offsetY),
        cssDimension(shadow.blur), cssDimension(shadow.spread), cssColor(shadow.color)].filter(Boolean).join(' ')).join(', ');
    case 'border': return cssDimension(value.width) + ' ' + cssValue('strokeStyle', value.style) + ' ' + cssColor(value.color);
    case 'transition': return cssDimension(value.duration) + ' ' + cssValue('cubicBezier', value.timingFunction) + ' ' + cssDimension(value.delay);
    default: return fail('unknown $type "' + type + '"');
  }
}

function cssName(tokenName) {
  return '--' + tokenName.replace(/\./g, '-');
}

function variables(tokens) {
  const vars = new Map();
  for (const [name, token] of tokens) {
    try {
      const target = deref(tokens, name);
      const alias = typeof token.value === 'string' && ALIAS.exec(token.value);
      const value = literal(tokens, token.value);
      if (target.type === 'typography') {
        for (const [key, [suffix, partType]] of Object.entries(TYPOGRAPHY)) {
          if (value[key] === undefined) continue;
          const part = cssValue(partType, value[key]);
          vars.set(cssName(name) + '-' + suffix, { text: part, resolved: part });
        }
      } else {
        const resolved = cssValue(target.type, value);
        vars.set(cssName(name), { text: alias ? 'var(' + cssName(alias[1]) + ')' : resolved, resolved });
      }
    } catch (err) {
      if (err.code !== 'EUITOKEN') throw err;
      fail(/^alias cycle|^unknown token/.test(err.message) ? err.message : name + ': ' + err.message);
    }
  }
  return vars;
}

function linearRgb(raw) {
  const color = asColor(raw);
  if ((color.alpha === undefined ? 1 : color.alpha) < 1) fail('a colour in a contrast pair must be opaque');
  if (color.colorSpace === 'srgb') return color.components.map((part) => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4));
  if (color.colorSpace === 'oklch') {
    const [lightness, chroma, hue] = color.components;
    const a = chroma * Math.cos((hue * Math.PI) / 180);
    const b = chroma * Math.sin((hue * Math.PI) / 180);
    const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
    return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map((part) => Math.min(1, Math.max(0, part)));
  }
  return fail('the contrast check does not support colorSpace "' + color.colorSpace + '"');
}

function luminance(color) {
  const [red, green, blue] = linearRgb(color);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastRules(token) {
  const ext = token.extensions || {};
  return (ext.forge && ext.forge.contrast) || ext['forge.contrast'] || [];
}

function contrastRows(tokens, theme) {
  const rows = [];
  for (const [name, token] of tokens) {
    for (const rule of contrastRules(token)) {
      const on = String(rule.on).replace(/^\{|\}$/g, '');
      const pair = [luminance(literal(tokens, token.value)), luminance(literal(tokens, '{' + on + '}'))];
      const ratio = (Math.max(...pair) + 0.05) / (Math.min(...pair) + 0.05);
      rows.push({ pair: name + ' on ' + on, theme, ratio: Number(ratio.toFixed(2)), min: rule.min, ok: ratio >= rule.min });
    }
  }
  return rows;
}

function readTokens(uiDir, rel, errors, optional) {
  const file = path.join(uiDir, ...rel.split('/'));
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    if (!(optional && err.code === 'ENOENT')) errors.push(rel + ' ' + (err.code === 'ENOENT' ? 'is missing' : 'is not JSON: ' + err.message));
    return {};
  }
}

function themeOverrides(tree, theme) {
  const forge = (tree.$extensions && tree.$extensions.forge) || {};
  return forge[theme] || {};
}

function block(selector, scheme, vars) {
  const lines = [...vars].map(([name, value]) => '  ' + name + ': ' + value.text + ';');
  return selector + ' {\n  color-scheme: ' + scheme + ';\n' + lines.join('\n') + (lines.length ? '\n' : '') + '}\n';
}

/**
 * Build kit/tokens.css from kit/tokens/{base,light,dark}.tokens.json, with one look of kit/looks/ on top when asked.
 * Never throws for a token fault: the faults are in errors (alias cycle, unknown $type, contrast pair below its target).
 */
function build(uiDir, options) {
  const opts = options || {};
  const errors = [];
  const base = readTokens(uiDir, 'kit/tokens/base.tokens.json', errors, false);
  const look = opts.look ? readTokens(uiDir, 'kit/looks/' + opts.look + '.tokens.json', errors, false) : {};
  const result = { css: '', vars: 0, contrast: [], errors };
  const sets = {};
  for (const theme of ['light', 'dark']) {
    const tree = mergeInto(mergeInto(mergeInto(clone(base), look), readTokens(uiDir, 'kit/tokens/' + theme + '.tokens.json', errors, true)), themeOverrides(look, theme));
    try {
      const tokens = flatten(tree, [], undefined, new Map());
      sets[theme] = variables(tokens);
      result.contrast.push(...contrastRows(tokens, theme));
    } catch (err) {
      if (err.code !== 'EUITOKEN') throw err;
      if (!errors.includes('kit/tokens ' + err.message)) errors.push('kit/tokens ' + err.message);
    }
  }
  for (const row of result.contrast) if (!row.ok) errors.push('kit/tokens contrast ' + row.pair + ' (' + row.theme + ') is ' + row.ratio + ', below ' + row.min);
  if (!sets.light || !sets.dark) return result;
  const dark = new Map([...sets.dark].filter(([name, value]) => (sets.light.get(name) || {}).resolved !== value.resolved));
  result.css = '/* Generated by "forgectl ui gen" from kit/tokens. Do not edit by hand. */\n\n' + block(':root', 'light', sets.light) + '\n' + block('[data-theme="dark"]', 'dark', dark);
  result.vars = sets.light.size;
  return result;
}

function axesOf(look) {
  const forge = look && look.$extensions && look.$extensions.forge;
  return (forge && forge.axes) || look || {};
}

/** On how many of the 5 axes do two looks differ? ok from 3. a, b: axis tuples or look token objects. */
function looksDiffer(a, b) {
  const one = axesOf(a);
  const two = axesOf(b);
  const axes = Object.keys(AXES).filter((axis) => one[axis] !== two[axis]).length;
  return { axes, ok: axes >= 3 };
}

function sameTuple(a, b) {
  return Object.keys(AXES).every((axis) => a[axis] === b[axis]);
}

/** Three axis tuples for the looks a, b, c. They differ on every axis. taste: { axis: value } starts look a there. */
function assignAxes(seedNumber, taste, rejected) {
  const likes = taste || {};
  const banned = rejected || [];
  const names = Object.keys(AXES);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const seed = Math.abs(Math.trunc(Number(seedNumber) || 0)) + attempt;
    const tuples = [0, 1, 2].map((shift) => {
      const tuple = {};
      names.forEach((axis, at) => {
        const values = AXES[axis];
        const liked = attempt === 0 ? values.indexOf(likes[axis]) : -1;
        const start = liked === -1 ? (seed * (at + 3) + at) % values.length : liked;
        tuple[axis] = values[(start + shift) % values.length];
      });
      return tuple;
    });
    if (!tuples.some((tuple) => banned.some((old) => sameTuple(tuple, axesOf(old))))) return tuples;
  }
  return fail('no new look is left for these axes');
}

function setToken(tree, name, value) {
  const parts = name.split('.');
  let node = tree;
  for (const part of parts.slice(0, -1)) {
    if (!isGroup(node[part])) node[part] = {};
    node = node[part];
  }
  const last = parts[parts.length - 1];
  if (node[last] && typeof node[last] === 'object' && '$value' in node[last]) node[last].$value = value;
  else node[last] = { $value: value };
}

function scale(node, factor) {
  if (!node || typeof node !== 'object') return;
  if ('$value' in node) {
    if (node.$value && typeof node.$value.value === 'number') node.$value.value = Number((node.$value.value * factor).toFixed(4));
    return;
  }
  for (const key of Object.keys(node)) if (!key.startsWith('$')) scale(node[key], factor);
}

/** The token object of the user's pick: one look, with the groups of other looks per axis and the tweaks on top. */
function mix(looks, pick) {
  const choice = pick || {};
  if (!looks || !looks[choice.look]) fail('look "' + choice.look + '" does not exist');
  const out = clone(looks[choice.look]);
  const axes = Object.assign({}, axesOf(out));
  for (const [axis, from] of Object.entries(choice.mix || {})) {
    if (!AXES[axis] || !looks[from]) fail('cannot mix axis "' + axis + '" from look "' + from + '"');
    for (const group of AXIS_GROUPS[axis]) {
      if (looks[from][group] !== undefined) out[group] = clone(looks[from][group]);
      else delete out[group];
    }
    axes[axis] = axesOf(looks[from])[axis];
  }
  for (const [key, value] of Object.entries(choice.tweaks || {})) {
    const scaled = /^([a-z][\w-]*)\.scale$/.exec(key);
    if (scaled) scale(out[scaled[1]], Number(value));
    else setToken(out, key, value);
  }
  out.$extensions = Object.assign({}, out.$extensions, { forge: Object.assign({}, out.$extensions && out.$extensions.forge, { axes }) });
  return out;
}

function distinct(tokens, prefix, pickValue) {
  const values = new Set();
  for (const [name, token] of tokens) {
    if (name !== prefix && !name.startsWith(prefix + '.')) continue;
    const value = pickValue(token.value);
    if (value !== undefined) values.add(JSON.stringify(value));
  }
  return values.size;
}

/** The measured numbers of the quality bar: steps in use and spacing values in the kit CSS that are not tokens. */
function craft(uiDir) {
  const errors = [];
  let tokens = new Map();
  try {
    tokens = flatten(readTokens(uiDir, 'kit/tokens/base.tokens.json', errors, false), [], undefined, new Map());
  } catch (err) {
    if (err.code !== 'EUITOKEN') throw err;
  }
  const offScale = [];
  const files = uiHash.listFiles(uiDir, 'kit/components', []).concat(uiHash.listFiles(uiDir, 'kit/additions', [])).filter((rel) => rel.endsWith('.css')).sort();
  for (const rel of files) {
    const lines = fs.readFileSync(path.join(uiDir, ...rel.split('/')), 'utf8').replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).split(/\r?\n/);
    lines.forEach((line, at) => {
      const decl = /^\s*([a-z-]+)\s*:\s*([^;{}]+)/.exec(line);
      if (!decl || !SPACING.test(decl[1])) return;
      for (const value of decl[2].replace(/var\([^)]*\)/g, '').match(/-?\d*\.?\d+(px|rem|em)\b/g) || []) offScale.push({ file: rel, line: at + 1, value });
    });
  }
  return {
    spaceSteps: distinct(tokens, 'space', (value) => value),
    typeSteps: distinct(tokens, 'type', (value) => (value && value.fontSize !== undefined ? value.fontSize : value)),
    radiusValues: distinct(tokens, 'radius', (value) => value),
    offScale,
  };
}

module.exports = { build, assignAxes, looksDiffer, mix, craft, AXES, AXIS_GROUPS, flatten, cssName };
