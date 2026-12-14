# Plain-language tickets

Status: approved 14 December 2026.

## Intent
A person reading a plan on a phone should understand what each ticket achieves without decoding it.

## Design
- Each planned job gets `outcome`: one or two everyday sentences on what the person gets, with no file or code names.
  Optional, so plans already written still load. Titles and checks are plain too.
- The technical `description` stays for the building agent, folded under "Technical details".
- A ticket is read first: full text, "Starts after" by name, and an Edit button that opens the form (where moving and
  removing also live).
- On approval the outcome is the first paragraph of the job's description, so the job and its pull request lead with it.
- One short set of writing rules, drawn from the humanizer skill (MIT) and plain English, goes into every prompt whose
  output a person reads: planner, new-project chat, building jobs (progress, questions, review notes, decisions,
  outcomes) and conflict jobs.

## Approaches
- Short rules in the prompts (picked): no extra model call.
- A second rewrite pass with the whole humanizer skill: about 5,000 words of instructions, a call and a wait for each
  text, and it could change a technical detail.

Not included: rewriting plans already written.
