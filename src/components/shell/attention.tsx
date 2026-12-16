import { MessageCircleQuestion } from "lucide-react";

// How often the counts are read again, so a question shows up without a reload.
const freshEveryMs = 30_000;

type Waits = { state: string; parked?: boolean; withLead?: boolean };

/** Whether this job's agent asked something that is not answered yet. */
export function asks(job: Waits): boolean {
  return job.state === "waiting" || job.parked === true;
}

/** How many jobs need you, and how many of those are an agent waiting for an answer. Not those the lead deals with. */
export function attention(jobs: readonly Waits[]): { count: number; asking: number } {
  const yours = jobs.filter((job) => !job.withLead);
  const asking = yours.filter(asks).length;

  return { count: asking + yours.filter((job) => job.state === "ready").length, asking };
}

type Page = {
  visibilityState: DocumentVisibilityState;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
};

/** Calls `refresh` on a timer while the tab is in view, and when it comes back into view. Returns how to stop. */
export function keepFresh(refresh: () => void, page: Page = document): () => void {
  const whenInView = () => {
    if (page.visibilityState === "visible") {
      refresh();
    }
  };
  const timer = setInterval(whenInView, freshEveryMs);
  page.addEventListener("visibilitychange", whenInView);

  return () => {
    clearInterval(timer);
    page.removeEventListener("visibilitychange", whenInView);
  };
}

export function QuestionNotice({ asking, onShow }: { asking: number; onShow: () => void }) {
  if (asking === 0) {
    return null;
  }

  return (
    <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
      <MessageCircleQuestion className="size-4 text-warning" aria-hidden />
      <span className="flex-1">
        {asking === 1
          ? "An agent is waiting for your answer. Its job is paused until you give it."
          : `${asking} agents are waiting for your answers. Their jobs are paused until you give them.`}
      </span>
      <button type="button" className="cursor-pointer font-medium underline" onClick={onShow}>
        Show {asking === 1 ? "question" : "questions"}
      </button>
    </div>
  );
}
