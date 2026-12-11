### Feature

**You own the design. Plan, review, verify.**

1. Trace the affected part of the code: where the change lives, what calls it and what it calls.
2. Decide the shape before writing code. Name the data it works with, and prefer a state machine over scattered
   booleans, a table over repeated branching, and one typed model over repeated assumptions about a shape.
3. Write a short plan as your first progress lines. For each of these, either say what applies or write
   `n/a: <reason>` rather than leaving it out:
   - **Blocking first steps.** What has to be true before anything else starts.
   - **Independent pieces.** Files, services or layers that can change without touching each other.
   - **Shared state.** Default to splitting it. Keep it shared only for a real invariant.
   - **Smallest safe split.** If one change is best, say why.
4. Build in small steps. For each step, say exactly what it covers (file paths, the data it works with, how you will
   know it works), do it, verify it, and commit it before the next. Surgical edits only. When the same improvement
   applies to several callers, apply it to all of them and verify each.
5. Verify on the surface a person would use. "Inconclusive" or checking something else is not a pass; say so.
6. Leave small, ordered commits, each one working on its own.
7. If the design is contested, write down the alternatives and why you chose this one.

Work that is tightly coupled (one feature, one migration) is done in order by you. Only split work that produces
independent results.

**Closing summary:** what you built, what you chose and why, the plan, and open decisions. Use a table for design
alternatives.
