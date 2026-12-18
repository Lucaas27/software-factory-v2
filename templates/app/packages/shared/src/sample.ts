import { z } from "zod";

export const SampleItem = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  note: z.string().optional(),
});
export type SampleItem = z.infer<typeof SampleItem>;

// Sample data so the first goal works on the phone without any API call.
export function sampleItems(): SampleItem[] {
  return [
    { id: "sample-1", title: "First sample item", note: "Replace me with real data" },
    { id: "sample-2", title: "Second sample item" },
    { id: "sample-3", title: "Third sample item", note: "Shown until the API is wired in" },
  ];
}
