"use client";

import { Sparkles, Target } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useProject } from "../shell/project-context";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogTitle, SheetContent } from "../ui/dialog";
import { goalHref, NewGoalDialog, progressTone, progressWords, useGoals } from "./goal-cards";

/**
 * The assistant: a drawer on every page for talking to the planner. It lists goals still being planned and starts
 * new ones; each goal's page holds its chat.
 */
export function AssistantDrawer() {
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const { enabled, selected } = useProject();
  const router = useRouter();

  return (
    <>
      {/* Stays at the bottom of the screen; the page leaves room under its last item. */}
      <Button
        className="fixed right-4 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-30 shadow-lg"
        onClick={() => setOpen(true)}
        aria-label="Open the assistant"
      >
        <Sparkles />
        Assistant
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <SheetContent className="max-w-md">
          <DialogTitle className="m-0 flex items-center gap-2 font-mono text-lg">
            <Sparkles className="size-5 text-primary" aria-hidden />
            Assistant
          </DialogTitle>
          <DialogDescription className="m-0 text-sm text-muted-foreground">
            Tell the planner what you want. It reads the repository, proposes jobs, and changes the plan when you reply.
            Nothing runs until you approve.
          </DialogDescription>
          <Button onClick={() => setCreating(true)} className="self-start">
            <Target />
            New goal
          </Button>
          <DraftGoals onOpen={() => setOpen(false)} />
        </SheetContent>
      </Dialog>
      <NewGoalDialog
        open={creating}
        onOpenChange={setCreating}
        repositories={enabled}
        defaultRepositoryId={selected?.id ?? (enabled.length === 1 ? enabled[0].id : null)}
        onCreated={(goal) => {
          setOpen(false);
          router.push(goalHref(goal));
        }}
      />
    </>
  );
}

function DraftGoals({ onOpen }: { onOpen: () => void }) {
  const { repoId } = useProject();
  const { goals, loaded, error } = useGoals(repoId);
  const drafts = goals.filter((goal) => goal.state === "draft");

  return (
    <section aria-labelledby="drafts-heading" className="flex flex-col gap-2">
      <h3 id="drafts-heading" className="m-0 font-mono text-sm font-semibold text-muted-foreground">
        Being planned
      </h3>
      {error && (
        <p role="alert" className="m-0 text-sm text-danger">
          {error}
        </p>
      )}
      {loaded && !error && drafts.length === 0 && (
        <p className="m-0 text-sm text-muted-foreground">No goals are being planned.</p>
      )}
      {drafts.map((goal) => (
        <Link
          key={goal.id}
          href={goalHref(goal)}
          onClick={onOpen}
          className="flex items-center justify-between gap-2 rounded-md border border-border p-3 text-sm no-underline hover:bg-muted"
        >
          <span className="truncate">{goal.title}</span>
          <Badge tone={progressTone(goal.progress)}>{progressWords[goal.progress]}</Badge>
        </Link>
      ))}
    </section>
  );
}
