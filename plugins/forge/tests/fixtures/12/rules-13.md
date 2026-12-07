# Forge rules

## Core

1. Ask, do not guess. A business decision needs a source, the user's answer, or an assumption that the gate shows. proof: `forgectl trace`, `forgectl cite`
2. Never say "done", "fixed" or "works" yourself. Give the `forgectl done` verdict, or say "not verified". proof: `forgectl done`, `forgectl verify`
3. Test first: red, code, green. Never delete, skip or weaken a test. Never edit a frozen test. proof: `forgectl task`, `forgectl diffcheck`

## Always

4. Touch only the files of the task. No dependency, endpoint, schema or contract change outside the design. proof: `forgectl task`, `forgectl diffcheck`
5. Never switch off a check: no `--no-verify`, suppression, swallowed error or lower threshold. proof: `forgectl diffcheck`, `hook:shell`
6. Only the user approves, pauses, adopts and accepts lessons, by a typed command. Never write the control folder, the personal folder or `verify.md`. proof: `hook:gate`, `typed.js`
7. Never push, deploy, publish or install. Never force, hard-reset or clean. Never change the user's settings, hooks or permissions. proof: `hook:shell`
8. No secret or personal data in the repo, documents, lessons, logs or outside requests. proof: `hook:shell`, `forgectl diffcheck`
9. Run tests, the product and attacks only on targets that `forgectl targets` accepted. Destroy only disposable data. proof: `forgectl targets`
10. A user statement that adds or changes behaviour becomes a decision and passes the business check before a document changes. After approval: `forgectl change`. proof: `forgectl trace`, `forgectl lint`
11. At a gate: run `forgectl propose`, show its summary as it is, stop. "ok" or a closed question card is no approval and no answer. proof: `forgectl propose`, `typed.js`
12. Three failures on one task, or three rejections of one gate: stop and ask for the root cause. proof: `forgectl task`, `forgectl propose`
13. Keep answers short. proof: `forgectl status`
