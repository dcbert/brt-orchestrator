# Accessibility

We want everybody to be able to use BRT Orchestrator. BRT is a beta, and it is not finished here either.

**We do not claim that BRT conforms to a standard such as WCAG.** Nobody outside the project has tested it for that. This page says what we do and what we know is missing.

## What we do in the web app

- **Keyboard:** every page is made to work without a mouse. There is a link to skip to the page, one visible mark for the focus, and Escape closes one layer at a time.
- **Screen readers:** controls have names and roles. A short sentence is spoken when a run needs you or has ended.
- **Contrast:** automatic tests check that the text colours reach at least 4.5 to 1 in the light and in the dark theme.
- **Not only colour:** each state also has its own shape or word.
- **Motion:** BRT follows the setting for reduced motion of your system. **Settings** also has a calm mode, which gives the same facts without the motion.

The rules for every page are in [the design of the web UI](docs/development/ui-design.md). Tests check a part of them.

## What we know is missing

- No independent test, and no regular test with people who use assistive technology.
- The 3D scenes and the graph of a run are mostly visual. Use the run page: it has the course and the results as text.
- The app is in English only. Where you read the evidence and decide, the browser cannot translate the page. This is on purpose, so that a translation cannot change the meaning of a decision.

## Tell us about a barrier

Open an issue with the form [A bug](https://github.com/dcbert/brt-orchestrator/issues/new/choose). Useful are: the page, what you wanted to do, your browser, and the assistive technology that you use. You do not have to explain why you need it.

One person maintains BRT, so there is no promise about the time of a fix.
