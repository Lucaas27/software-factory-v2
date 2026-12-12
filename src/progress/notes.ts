import { z } from "zod";

const maxNoteLength = 400;
/** The agent's closing message is kept whole, as one note. */
export const maxMessageLength = 4_000;
const maxNotesPerRequest = 10;
export const maxNotesPerJob = 300;

/** One plain-language line about what a job is doing or has done. */
const progressNote = z.string().trim().min(1).max(maxMessageLength);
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
export function readAgentNotes(
  content: string,
  secrets: readonly string[] = [],
): { notes: string[]; consumed: number } {
  const end = content.lastIndexOf("\n");

  if (end < 0) {
    return { notes: [], consumed: 0 };
  }

  const notes = content
    .slice(0, end + 1)
    .split("\n")
    // Masked before the cut, so no half of a value is left at the end.
    .map((line) => maskNote(line.trim(), secrets).slice(0, maxNoteLength))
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
