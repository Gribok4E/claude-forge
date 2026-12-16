Used by: phase build, after the second failed run of `forgectl task green`
Reads: the failing tests and their messages that `forgectl task green` printed
Exit: forgectl task green <T>

A third failed run stops the task. So find the cause before you run again.

1. Read the failing tests and their messages in the output of `forgectl task green`. Do not open the log: it is in the folder of forge, for the user. Do not run the tests again yet.
2. Write one cause guess in one sentence: `forgectl note "<T> guess: <text>"`.
3. Prove the guess. Read the code path, or add one assertion or one log line. With a running stack, read the trace of the request first: `forgectl signals trace <id>`.
4. Fix the cause, not the symptom.
   - Do not change the test. A test that is wrong goes through `forgectl task reopen-test <file> --reason "<why>"` (10 characters or more).
   - Do not widen the card to get around the failure.
   - Do not add a retry, a sleep or a skip.
5. Run `forgectl task green <T>`.
6. A third red prints `STOP`. Report to the user: the test, your guess and what you ruled out. Ask what to do. After the answer is written as `D-nnn` in `decisions.md` and recorded by the user (`forgectl guide asking`, "Recorded decision"): `forgectl task retry <T> --decision D-nnn`.

Cases:
- The run ended as `error` (the command did not start, a timeout, the stack is down): this is not a failed run. Fix the environment. Two errors in a row: `/forge:doctor`, and tell the user.
- The message says `mixed`: no code changed between a red run and a green run. Run it once more and note the test name. It is listed as flaky at the gate.
- The message says `red tests that do not pass now`: a test that was red is missing or still fails. A renamed test must get its old name back, or go through `forgectl task reopen-test`.

The steps are the same for every tier and depth.
