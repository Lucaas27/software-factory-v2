# Plain-language tickets Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Test first in every task.

**Goal:** tickets a person can understand at a glance.

**Spec:** docs/superpowers/specs/2026-12-14-plain-language-tickets-design.md

## Task 1: outcome and writing rules (test/goal-plan.test.ts, test/goals.test.ts)
- `outcome: string` (max 500, default "") on a planned job in `src/goals/plan.ts`; the planner is asked for it.
- `plainWriting: string` in `src/agents/plain-writing.ts`, included by `plannerPrompt`, `discussionPrompt`,
  `taskPrompt` and `conflictPrompt`.
- An approved job's description starts with the outcome (`src/storage/goals.ts`).

## Task 2: the ticket (test/goal-issues.test.tsx)
- `PlannedJobCard` in `src/components/goals/plan-editor.tsx` takes `editing: boolean` and `onEdit(open)`.
- Read view: title, outcome, "Done when" list, "Starts after: N · title", folded "Technical details" (open when there
  is no outcome), Edit button when the plan can change. Edit view: today's form plus "What you get", and Done.

## Verify
`npm run lint`, `npm run typecheck`, `npm test`, `npm run build`; screenshot the ticket at phone width.
