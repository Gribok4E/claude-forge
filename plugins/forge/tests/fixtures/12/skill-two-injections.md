---
description: Show where the feature stands.
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.js" entry status *), Bash(forgectl *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.js" entry status --session "${CLAUDE_SESSION_ID}"`

!`forgectl next`

The block above is the output of forge.
