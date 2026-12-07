---
description: Check this machine and the plugin.
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.js" entry doctor *), Bash(forgectl *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.js" entry doctor --session "${CLAUDE_SESSION_ID}"`

The block above is the output of forge.
Show it to the user as it is, in a code block. Add nothing before it.
No block, or an error text: show it. Tell the user to read the part "Nothing happens" of the forge README. Stop.
If a line starts with `FAIL`: do nothing else until the user decides.
