---
description: Approve the gate you name.
argument-hint: "<gate>"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.js" entry approve *), Bash(forgectl *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.js" entry approve --session "${CLAUDE_SESSION_ID}" $ARGUMENTS`

The block above is the output of forge.
