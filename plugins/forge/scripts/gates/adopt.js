'use strict';
const adopt = require('../lib/adopt');
const gitlib = require('../lib/git');
const live = require('../lib/live');
const store = require('../lib/store');

const NOTHING = 'nothing was proposed for gate adopt. Claude runs: forgectl propose adopt';

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/** The plan for the arguments of this call: { plan } or { usage } for a bad argument. */
function planOf(ctx) {
  let args;
  try {
    args = adopt.parseArgs(ctx.gateArgs || []);
  } catch (err) {
    if (err.code !== 'EUSAGE') throw err;
    return { plan: null, usage: err.message };
  }
  if (!args.feature && ctx.gate && typeof ctx.gate.feature === 'string') args.feature = ctx.gate.feature;
  return { plan: adopt.plan(ctx, args), usage: null };
}

function pathOfKey(key) {
  const at = key.lastIndexOf('#');
  return at === -1 ? key : key.slice(0, at);
}

function docOf(key) {
  if (key.endsWith('#contract')) return { path: pathOfKey(key), part: 'contract' };
  return key.includes('#') ? { path: pathOfKey(key), key } : { path: key };
}

function approvalLine(row) {
  const when = row.date ? `approved ${row.date}` : 'approved';
  return row.match
    ? `${row.gate}: ${when}, the documents match: the approval is taken over`
    : `${row.gate}: ${when}, ${Object.keys(row.hashes).length === 0 ? 'no full hash in verify.md' : 'a document changed'}: needs a new typed approval`;
}

function featureOf(ctx) {
  if (ctx.gate && typeof ctx.gate.feature === 'string' && ctx.gate.feature !== '') return ctx.gate.feature;
  const found = planOf(ctx);
  return found.plan ? found.plan.feature : null;
}

/** Gate "adopt": take over a feature whose documents are on the branch and whose record is not on this machine. */
module.exports = {
  /**
   * Every gate document found in the docs folder of the feature.
   * <remarks>Throws the refusal text with exit 1 (a bad argument: exit 2), so that "forgectl propose adopt" prints it.</remarks>
   */
  documents(ctx) {
    const found = planOf(ctx);
    if (found.usage) throw Object.assign(fail('EUSAGE', found.usage), { exit: 2 });
    if (found.plan.problems.length > 0) throw Object.assign(fail('EADOPT', found.plan.problems[0]), { exit: 1 });
    return Object.keys(found.plan.docs).map(docOf);
  },

  lints(ctx) {
    return [{
      name: 'adopt',
      run() {
        const found = planOf(ctx);
        const lines = found.usage ? [found.usage] : found.plan.problems;
        return { ok: lines.length === 0, lines };
      },
    }];
  },

  /** Builds the adopt plan and saves it as proposal.json. */
  summary(ctx) {
    const found = planOf(ctx);
    const plan = found.plan;
    if (!plan || plan.problems.length > 0) {
      return { what: [found.usage || (plan && plan.problems[0]) || 'adopt: no plan'], extra: [], sourcesNotChecked: [], weakened: [], notVerified: [], veto: [] };
    }
    adopt.writeProposal(ctx, plan);
    const taken = plan.approvals.filter((row) => row.match).length;
    return {
      what: [
        `adopt ${plan.feature}: tier ${plan.tier}, depth ${plan.depth}, base ${plan.base.ref}, documents ${plan.docsRel}/`,
        `${taken} of ${plan.approvals.length} approvals of verify.md are taken over`,
      ],
      extra: plan.approvals.length > 0 ? plan.approvals.map(approvalLine).slice(0, 20) : ['verify.md names no approval: every gate needs a new typed approval'],
      sourcesNotChecked: [],
      weakened: [],
      notVerified: ['No evidence is taken over: verify runs again before any gate.', 'The data targets are not confirmed on this machine (forgectl targets).'],
      veto: [`tier ${plan.tier}, depth ${plan.depth}, base ${plan.base.ref} (undo: forgectl propose adopt ${plan.feature} --base <branch> --tier <S|M|L> --depth <standard|deep>)`],
    };
  },

  canApprove(ctx) {
    const feature = featureOf(ctx);
    const proposal = feature ? adopt.readProposal(ctx, feature) : null;
    if (!proposal) return { ok: false, reason: NOTHING };
    if (proposal.branch !== ctx.branch) return { ok: false, reason: `the adopt proposal was made on branch ${proposal.branch}. Claude runs: forgectl propose adopt` };
    for (const key of Object.keys(proposal.docs || {})) {
      if (live.hashKey(ctx.repo.top, key) !== proposal.docs[key]) {
        return { ok: false, reason: `${pathOfKey(key)} changed after it was shown to you. Claude runs: forgectl propose adopt again.` };
      }
    }
    return { ok: true, reason: '' };
  },

  /** Arms the feature with the matching approvals only, then deletes the proposal. No evidence is taken over. */
  onApproved(ctx, approval) {
    const feature = (approval && approval.feature) || featureOf(ctx);
    const proposal = feature ? adopt.readProposal(ctx, feature) : null;
    if (!proposal) throw fail('ENOPROPOSAL', NOTHING);
    const approvals = proposal.approvals.filter((row) => row.match === true).map((row) => {
      const item = { gate: row.gate, hashes: row.hashes };
      if (row.gate === 'spec' && typeof proposal.ui === 'boolean') item.ui = proposal.ui;
      if (row.gate === 'plan' && Number.isInteger(proposal.milestones)) item.milestones = proposal.milestones;
      return item;
    });
    const result = store.adopt(ctx, {
      feature: proposal.feature, branch: ctx.branch, kind: 'feature', program: null, tier: proposal.tier, depth: proposal.depth,
      repoType: 'existing', docsPath: proposal.docsRel, domainPath: `${adopt.DOCS_ROOT}/domain.md`, base: proposal.base,
      dirtyAtIntake: gitlib.statusPorcelain(ctx.repo.top).map((entry) => entry.path), idea: `adopted from ${proposal.docsRel}/`, ticket: null,
      extra: { adopted: true }, approvals,
    });
    adopt.removeProposal(ctx, proposal.feature);
    return result;
  },
};
