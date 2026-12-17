# Product brief and goals

## Why

The owner describes what a product should do and look like, and wants the factory to work out the goals for it instead
of writing each goal themselves. What the product is stays their decision, so they approve that once, up front.

## What it does

1. The owner describes the product: **New goal** with *Start with a product brief* ticked, or `product <repository>:
   <description>` in Slack.
2. The planner reads the repository and writes a **brief** (one page: who it is for, what they can do, how it looks,
   what is left out) and the **goals** that build it, in order.
3. The brief waits for the owner, in the dashboard and in Slack with an **Approve** button. A reply changes it: the
   planner writes it again and the new one is sent.
4. Approving turns each goal into a phase, as a split goal does today. The first is planned at once, each later one
   when the one before it is merged. Every phase is given the approved brief.
5. From there nothing is new: the phases' plans and jobs go to the lead agent where it is on, with its usual stops.

## Approaches

- **A flag on a goal (chosen).** Phases already do ordered goals, approval, editing and progress. New: a flag, a `brief`
  field on the plan, prompt rules, and who may approve.
- **A separate "product" object above goals.** A new table, pages and lifecycle for what a split goal already is.
- **The lead agent writes goals by itself from a standing description.** No approval point, and it spends tokens
  deciding what to build, which is the decision the owner asked to keep.

## Rules

- Only the owner approves a brief. The lead agent never does, and it does not answer the brief's planner for them.
- An Approve in Slack is for the plan that message showed. If the planner has written another since, it does nothing.
- For a repository that exists. A new project is still talked through and approved as it is today.

## Left out

- Revising an approved brief. A change of direction is a new product goal, or a normal goal.
- Keeping the brief as a file in the repository.
