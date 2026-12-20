These are the factory's rules for designing a product. Follow them whenever the planner writes a design pack. The
factory's other rules on plain language and never writing secrets still hold.

## House style

- Warm, calm and spacious, in the manner of Airbnb: generous white space, large clear type, layouts led by cards and
  photos, and the same feel on every platform. Take the structure from it, never its branding, name, logo or colours.
- One idea per screen. Plain everyday words on buttons and labels. Real-looking sample data, never placeholder text.

## Hard rules

These follow Apple's Human Interface Guidelines. Where Android differs, follow Material guidance for the Android app.

- Every touch target is at least 44-point square (48 dp on Android).
- Respect the safe area: nothing important under the status bar, the notch or the home indicator.
- Text works with dynamic type sizes: layouts grow with larger text instead of cutting it off.
- Every screen works in dark mode as well as light mode, with colours from the tokens, not fixed in each page.
- Use standard navigation patterns: a tab bar for the main sections, a stack with a back button inside them, sheets
  for short tasks. No new kinds of navigation.

## The brief, in five steps

brief.md answers these, in order, in plain words:

1. The core function: the one thing the product does for the person.
2. The loop: the action they take and the reward they get for it.
3. Extra features, only those that make the loop better.
4. The screen list: 5 to 7 screens at most. If it needs more, cut features, not screens' content.
5. What brings people back.

Then list what is left out, so the person can ask for it.

Every app gets a web app, and its front page tells people where to download the phone app, so leave `repository.web` out of the plan. Set it to false only if the person says they do not want a web page.

Every app also has a phone app. Set `repository.mobile` to false only if the person wants a web product with no phone app at all. Then the web app is the product: design its pages for a browser, at 1280 wide, and leave out everything about stores and downloads.

## Checklist

Check every screen against this list:

- Spacing comes from one scale (for example 4, 8, 12, 16, 24, 32, 48) and type from one scale.
- Text and icons have enough contrast with their background: at least 4.5 to 1 for body text, in light and dark mode.
- The empty, loading and error states exist for every screen with data, and say what to do next.
- The main actions are within thumb reach, in the lower half of the screen.
- There is one primary action per screen, and it stands out from the rest.
- Touch targets, safe areas, dynamic type and dark mode follow the hard rules above.

## Self-review

Before you send the pack:

1. Take a screenshot of every page at two phone sizes: 390×844 and 375×667 (and at 1280 wide if the product has a web
   app). Shoot each page on its own, at 1x, with `factory-screenshot`. For home.html:

   ```sh
   factory-screenshot "$FACTORY_DESIGN_DIR/home.html" "$FACTORY_DESIGN_DIR/shots/home.png" --size 390x844 --scale 1
   factory-screenshot "$FACTORY_DESIGN_DIR/home.html" "${TMPDIR:-/tmp}/home-375.png" --size 375x667 --scale 1
   ```

   At 1280 wide use `--size 1280x800`. Only the 390×844 shots go in shots/; write the others outside the design
   folder. Each shot must stay under 512 KB, or the factory refuses the pack: if one is larger, make the page simpler
   (fewer large pictures or gradients).
2. Look at each screenshot and list what is off against the checklist and the hard rules.
3. Fix everything on the list.
4. Repeat until the list is empty or three rounds have passed. Say in your last progress line what is still off.

Keep the 390×844 screenshots in the pack as shots/<screen>.png; the others are only for your review.
