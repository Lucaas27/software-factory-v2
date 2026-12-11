import { z } from "zod";

export const maxNoteLength = 400;
export const maxNotesPerRequest = 10;
export const maxNotesPerJob = 300;

/** One plain-language line about what a job is doing or has done. */
export const progressNote = z.string().trim().min(1).max(maxNoteLength);
export const progressNotes = z.array(progressNote).max(maxNotesPerRequest);

export type StoredNote = {
  id: number;
  generation: number;
  source: "worker" | "agent";
  text: string;
  createdAt: number;
};

/**
 * Turns new text from the agent's progress file into notes. Only complete lines count, so a half-written
 * line waits for the next read. Returns the notes and how many characters were consumed.
 */
export function readAgentNotes(content: string): { notes: string[]; consumed: number } {
  const end = content.lastIndexOf("\n");

  if (end < 0) {
    return { notes: [], consumed: 0 };
  }

  const notes = content
    .slice(0, end + 1)
    .split("\n")
    .map((line) => line.trim().slice(0, maxNoteLength))
    .filter((line) => line.length > 0)
    .slice(0, maxNotesPerRequest);

  return { notes, consumed: end + 1 };
}

/** Replaces secret values with a marker, longest first. Values shorter than four characters are ignored. */
export function maskNote(text: string, secrets: readonly string[]): string {
  let result = text;

  for (const secret of [...secrets].filter((value) => value.length >= 4).sort((a, b) => b.length - a.length)) {
    result = result.split(secret).join("••••");
  }

  return result;
}
