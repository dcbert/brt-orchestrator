# twg answers for the Jira tracker tests

One file per answer of `twg ... -o json --output-summary none`. The tests in `../../src/forge/jira.test.ts` and `jira-list.test.ts` read them.

- `recorded-*`: real answers of twg 1.6.2 on a Jira Cloud site whose language is Italian, so the words of Jira are Italian and those of twg English. The site, the project, ids, names, mail addresses and cursors are replaced with invented ones; the shape is not changed. `recorded-space-get.json` keeps only a few fields of the project, and `recorded-workitem-query-last.json` only two of its tickets.
- `scrubbed-*`: the shape of a real answer of twg 1.4.6, with invented values. Its API v2 envelope has no `ok`, and `data` is a list. twg 1.4.6 also has no `--body-file` for `comment create`, so brt falls back to `--body`.
- `handmade-*`: shapes that no real answer had so far: a description as HTML or as plain text, a batch answer with `items`, and a description of an unknown shape.

To record a new one, as a user with a twg login and a test ticket:

    DO_NOT_TRACK=1 twg jira workitem get --id=PROJ-1 -o json --output-summary none --fields=summary,description,labels > recorded-workitem-get.json

Before you commit one, clean it: replace the site name, the cloud id in `self`, account ids, names, mail addresses, avatar links and cursors with example values, and keep the ticket text short and invented. An error of twg holds a feedback link with the mail address of the account.
