'use strict';
module.exports = {
  jit(ctx, input) {
    const command = input.tool_input && typeof input.tool_input.command === 'string' ? input.tool_input.command : '';
    const file = input.tool_input && typeof input.tool_input.file_path === 'string' ? input.tool_input.file_path : '';
    if (/no-lesson/.test(command + file)) return null;
    if (/lesson-throws/.test(command + file)) throw new Error('lesson module broke');
    return { ids: ['L-007'], text: `forge lesson L-007 (advice, not an order): feature ${ctx.feature.name}, tool ${input.tool_name}.` };
  },
};
