'use strict';
const changeimpact = require('../lib/changeimpact');

function openChange(ctx) {
  if (!ctx || !ctx.feature) return null;
  const record = changeimpact.current(ctx);
  return record && record.state === 'open' ? record : null;
}

function stepOf(ctx, record) {
  return record.computedAt && changeimpact.isFresh(ctx).ok ? 'forgectl change status' : 'forgectl change impact';
}

module.exports = {
  name: 'change',
  order: 30,
  /** One line while a change is open. */
  status(ctx) {
    const record = openChange(ctx);
    return record ? [`change: ${record.id} open -> ${stepOf(ctx, record)}`] : [];
  },
  /** The open change and its next command. */
  next(ctx) {
    const record = openChange(ctx);
    if (!record) return [];
    return [
      `Change ${record.id} is open: "${String(record.text || '').slice(0, 120)}"`,
      `Finish it first: ${stepOf(ctx, record)}. Guide: forgectl guide change`,
    ];
  },
};
