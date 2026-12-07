Used by: intake, design, build, milestone and finish, when a tool outside forge can help (all tiers and depths)
Reads: the output of `forgectl companions`, your own tool list
Exit: forgectl companions

1. At intake run `forgectl companions`.
2. Look at your own tool list and record what you see, once per session: `forgectl companions set atlassian=yes browser-pane=no rider=no playwright-mcp=no frontend-design=yes`.
3. Use a tool only as its row says.
4. A missing tool is never an error and forge never installs one. Follow the row "Without it". The gate summary shows what was not checked.

| Key | Tool | Forge uses it for | Without it |
|---|---|---|---|
| `frontend-design` | plugin `frontend-design` | Visual quality in `forge:designer`, through the Skill tool. | The designer works from the UI brief and the taste lessons alone. |
| `own-agents` | the user's agents, by the role map | A mapped agent takes a read-only role (`scout`, `spec-checker`, `reviewer`, `ui-reviewer`). The brief carries the role rules. | Bundled agents. |
| `review-skills` | built-in `/code-review`, `/security-review`, `/simplify` | A second opinion at finish, started by the user. The finish summary prints one line: `Optional second opinion: /code-review high`. Findings come back through `/forge:fix`. Forge never calls them itself. | The forge review loop is complete without them. |
| `atlassian` | Jira and Confluence connector | Main thread only: read the ticket, its comments and linked pages as business sources. | The sources `Jira` and `Confluence` are listed under `Sources not checked`. Ask the user for the rule text. |
| `playwright` | Playwright in the product repo | End to end tests and screenshots (`forgectl ui shots`) when the repo has it. | UI checks are static (`forgectl ui check`). End to end rows are `not verified`. The list "Tools and downloads" at the design gate proposes it. |
| `playwright-mcp`, `browser-pane` | Playwright MCP, the desktop browser pane | Show a design or a running screen to the user. Compare side by side at a milestone. | Forge prints the file path or the local address. The user opens it. |
| `postman` | Postman CLI | Runs a collection that the repo already has, as one verify command proposed in the plan. | `.http` files in the `http` folder of the feature documents, and `curl` lines in the test guide. |
| `rider` | Rider and its MCP tools | The user runs `.http` files and the test guide in Rider. Main thread: inspections of changed files before the review, when the tools are connected. | Build with warnings as errors through `./dev check`. |

Skills of the user:
- `grilling` is not called. This is covered by the guide `asking`: the whole set per round, a recommended answer each.
- `fix-review-comments` is not called on a forge branch. `/forge:fix` does that job with evidence.
- A code change by any other skill makes the evidence out of date. Run the verify step again after it.
