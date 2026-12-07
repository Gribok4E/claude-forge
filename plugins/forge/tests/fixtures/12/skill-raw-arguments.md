---
description: Start a feature from an idea, or resume it.
argument-hint: "[idea or ticket key]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.js" entry start *), Bash(forgectl *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.js" entry start --session "${CLAUDE_SESSION_ID}" $ARGUMENTS`

The block above is the output of forge.
