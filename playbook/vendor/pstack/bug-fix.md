### Bug fix

**You own this task. Plan, review, verify.**

Be scientific. Every line you change traces to evidence from running the code. A change that "might help" is a guess,
not a fix, and does not ship. When evidence disproves a guess, undo what it led to. Ship the smallest change the
evidence justifies, nothing more.

1. Reproduce it yourself where it really happens (run it, call it, open it), even if the task says to ask someone
   else to. Ask only with a specific reason you cannot reach it, and only after trying as far as you can. If it will
   not reproduce, work out the trigger, tighten the conditions or add logging until it does.
2. Find the cause by elimination. List the candidate causes, then rule them out until one is left. Each round, take
   the check that rules out the most, get evidence from running the code, and eliminate. When the program's state is
   unclear, add logging and read it as the code runs. Do not guess. Look at the history of the code for why it is the
   way it is. Confirm the surviving cause with evidence before you plan a fix.
3. Plan the fix. If it crosses a function boundary, sketch the change first. Keep the scope specific.
4. Verify in the same place you reproduced it: the original reproduction now passes. "Inconclusive" or checking
   something else is not a pass; say so. Unit tests show how a branch behaves, not that the bug is gone.
5. Order the commits so the failing reproduction lands before the fix. A failing test first is best when there is a
   cheap way to write one. Skip it when it would be expensive, depend on much else, or be unclear.

**Closing summary:** what was broken, the root cause, the fix and how you verified it. Paste the failing and then
passing output of the reproduction as it was.
