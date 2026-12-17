# Design stage

Project 1 of the [new app workflow](2026-12-17-app-workflow-overview.md).

## Intent

The owner describes a product in Slack and, before anything is built, sees and shapes exactly what will be built: the
screens, how they connect, and how it looks. Agreeing on a design up front is the owner's way to make sure the finished
app is the one they meant. Today's product brief (`2026-12-17-product-brief-design.md`) is text only and works only for a
repository that exists.

## Goals

- From one Slack message to a design the owner can tap through on their phone, with no dashboard needed.
- The design is one strong proposal in the house style (Airbnb, on Apple's guidelines), with the product's own colours.
- The owner changes it by replying in the Slack thread. Each reply gives a new version at a link; old versions stay.
- Only the owner approves. After approval the design is in the new repository and gone from the factory.
- After approval the goals run in order, goal 1 always being the real app with sample data, and each goal's screens are
  checked against the approved ones.
- Slack says what is happening and when: asking, designing, ready, revised, approved, repository created, goal started.

## Non-goals

- Two or three alternative looks. One design, shaped by the owner.
- Illustrations or generated images. Mockups use icons, shapes and type.
- Building the app. That is goal 1, in the template from project 2.
- Changing an approved design. A change of direction is a new product or a normal goal, as today.

## What would make it a failure

- The approved mockups and the built app differ and nobody notices until the owner opens the app.
- The owner cannot tell whether the factory is working on the design, waiting for them, or stuck.
- Designs look generic or dated: a quality bar below the apps the owner uses every day.
- Approved mockups stay reachable on the factory after approval.

## How it works

### 1. Starting

- `product new: <description>` in Slack starts a product with no repository. This is the path the rest of this document
  describes.
- `product <repository>: <description>` keeps working for an existing repository. It gets a design only when the
  repository has screens (an app or a website); otherwise it stays today's text brief. The goal 1 rule and the
  **Looks right** wait apply only to new products.
- The lead's planner reads the description. If something it needs is missing, it asks **at most three** questions in the
  thread, in one message (for example: who it is for, an app whose feel the owner likes or dislikes, anything it must or
  must not have). If nothing is missing it does not ask.
- Slack says: "Designing <name>. I'll message you when it's ready, usually in about N minutes."

### 2. The design pack

One design job produces a folder, version N:

- `brief.md`: the five steps (core function, the loop of action and reward, extra features, the screen list with 5 to 7
  screens at most, what brings people back) and what is left out.
- `flow.md`: every screen and how the user moves between them (a Mermaid diagram).
- `index.html` and one page per screen: phone-size mockups with realistic sample data, tappable from screen to screen,
  with empty, loading and error states reachable from a small state switcher. Plain HTML and CSS only: links move
  between screens and states, no scripts. For a product with a web app, the same pages also lay out at desktop width,
  and the self-review checks both.
- `style.md` and `tokens.json`: colours, fonts, spacing, corner radius, icons. `tokens.json` becomes `packages/ui` in the
  template.
- The ordered goals, as today's product plan already has them (`brief` and `phases` on the plan). For a new product the
  plan also names the repository, as a new-project plan does today.

### 3. Showing it

- The factory serves version N at `/design/<goal id>/v<N>/` on its own domain, behind the sign-in the owner already uses.
  Nothing else is needed to host it.
- An agent wrote these pages, and they open in the owner's signed-in browser, so they must not be able to act as the
  owner. The factory refuses a pack with scripts, event attributes, forms or outside addresses, and serves the pages
  with a content security policy that sandboxes them (no scripts, their own origin), so even a missed script could not
  call the dashboard.
- Slack: "Design v1 for <name> is ready: brief, 5 screens, 4 goals. Open on your phone → <link>" with an **Approve**
  button. The brief's first lines are in the message.

### 4. Shaping it

- A reply in the thread goes to the planner with the current version. It produces version N+1, and Slack posts the new
  link. The Approve button moves to the newest version; an Approve on an older message does nothing (as today).
- A reply can name an old version ("go back to v2 and make the timer bigger"). All versions of an unapproved design stay
  available until approval or cancellation.

### 5. Approving

- Only the owner. The lead never approves a design and never answers the design's questions for the owner.
- On approval, for a new product: the repository is created (from the template once project 2 exists), the approved
  version is committed to `design/` in it, and every version is deleted from the factory's storage. For an existing
  repository: the approved version is committed to `design/` by the first goal's first job, then deleted from the
  factory.
- Goal 1 is always "the real app with sample data, from the approved design". The planner puts it first; the plan is
  rejected without it. The next goal does not start until the owner has said goal 1 is right (a Slack message with a
  **Looks right** button and the TestFlight or preview link). This is the one extra wait in the flow, and it is the
  owner's check that the real app matches.
- If goal 1 is not right, the owner replies to that message with what is wrong. The reply goes to the lead as feedback
  on goal 1, which gets more jobs to fix it; goal 2 keeps waiting until the owner taps **Looks right**.
- Until project 2 exists, a new product's repository is created bare, as new-project goals do today, and goal 1 sets up
  the agreed stack itself following the app playbook. The **Looks right** message then links to goal 1's pull request
  screenshots and web preview instead of TestFlight.
- A new product's repository is created public, with the lead switched on and delivery set to `auto_merge` (owner,
  2026-12-17). The lead's stops still hold. Public means the approved `design/` is public too.
- The other goals run as phases do today, each planned when the one before is merged.

### 6. Keeping the build on the design

- Jobs get `design/` as part of the repository, and the design playbook tells agents to build to it.
- Each pull request's phone-size screenshots (existing `src/delivery/screenshots.ts`) are given to the lead's review with
  the matching approved mockup. A visible difference the goal did not ask for is a reason to send the job back.
- The lead does not see images today (`src/server/lead-material.ts` replaces them with a note). Giving the lead's review
  the screenshots and mockups as images is new work in this project.

## The design playbook

A new playbook for the planner when it designs, kept with the factory's other playbooks. It holds:

- The house style: Airbnb's warmth, space, large type, card- and photo-led layouts, consistent across platforms. Structure
  is taken from it, never branding.
- Apple's Human Interface Guidelines as hard rules: 44-point touch targets, safe areas, dynamic type sizes, dark mode,
  standard navigation patterns. Material guidance for Android where it differs.
- The five-step brief and the 5 to 7 screen limit.
- A checklist: spacing scale, type scale, contrast, empty, loading and error states, main actions within thumb reach,
  one primary action per screen.
- A self-review loop: before the pack is sent, the job screenshots every mockup at two phone sizes, lists what is off
  against the checklist, fixes it, and repeats until the list is empty or three rounds have passed.

## Approaches

- **Throwaway web mockups, then the real app as goal 1 (chosen).** Revisions are cheapest while the design changes most,
  and the owner still checks the real app on the phone before any back-end work.
- **Web mockups only.** Agents rebuild the screens in the app afterwards and details drift without a check.
- **The real Expo app from the first look.** Nothing is rebuilt, but every revision is a full agent job and the repository
  exists before anything is agreed.

## Constraints

- Builds on the product brief, new-project goals, phases, Slack chat and the lead as they are. No new kind of goal.
- Mockups contain no secrets and no real user data, and are only reachable behind the factory's sign-in.
- The design job has no network access beyond what planner jobs have today (it does not fetch reference apps' pages).
- A design pack is at most a few megabytes; the factory refuses larger.

## Left to the builder

- How the design job's folder is collected and stored, and the exact version and storage layout.
- The state switcher's look, and how the mockup pages share their CSS.
- How the planner's prompt and the playbook are split.
- How screenshots are paired with mockups for the review (by screen name is the obvious way).
