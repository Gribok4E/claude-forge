Used by: every phase guide that starts an agent (all tiers and depths)
Reads: the output of `forgectl brief <role>`, the output rows of the agent
Exit: forgectl status

1. Run `forgectl brief <role>` with the option the phase guide names. Never write a brief by hand and never paste document text into a prompt.
2. Start the agent named in the output with exactly the printed prompt. Agents that the phase guide lists together start in one message (parallel).
3. Isolated roles (`forge:test-author`, `forge:builder`): the prompt has `base:`. The first step of the agent is `forgectl wt sync <sha>`.
4. Read only the output rows. Give them to the script the phase guide names (`forgectl review-check` and so on). Rows that do not fit the format: start the same agent once more with the fault. A second miss is a problem record: `forgectl incident`.
5. `Questions:` rows go to the user in the next round (guide `asking`, step 10). Never answer them yourself.
6. `NEEDS_CONTEXT` or `BLOCKED`: record it with `forgectl incident`, fix the card or the brief, start again. Two per milestone: stop and tell the user.
7. Do not start an agent that the phase guide does not name. `forgectl status` shows the starts used against the table.

Tier S: at most one `forge:scout`, one `forge:spec-checker`, one `forge:reviewer`.
Depth standard: single agents.
Depth deep: the guide `deep` replaces steps 1 and 2 by a workflow script. Steps 4 to 6 stay.
