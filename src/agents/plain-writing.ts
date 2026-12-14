// How agents write anything a person reads. Drawn from the humanizer skill (MIT) and plain English. Loaded by the
// worker, so keep it type-strip safe.

export const plainWriting = [
  "Write anything a person reads for someone on a phone who did not write the code:",
  "- Use everyday words and short sentences. Say what changes for them before how it works.",
  "- Explain a technical term or leave it out. Name files, classes and commands only where they need them.",
  '- Say each thing once. No sales words or filler (robust, seamless, leverage), no "not this but that", no ' +
    "closing line that repeats the point, and few dashes.",
  "Text written for another agent, such as a job's technical description, stays exact.",
].join("\n");
