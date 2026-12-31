# Forge answers for the change request watch

What the runner reads for a `pr.status` command next to the state and the checks. Names, logins and project paths are replaced by placeholders.

| File | Request | Source |
|---|---|---|
| `github-pr-list-failing.json` | `gh pr list --repo --head --state=all --json=url,state,isCrossRepository,headRepositoryOwner,statusCheckRollup,mergedAt,baseRefName --limit=50`, for a closed pull request with a failed check | **Recorded** with gh 2.97.0 on 2026-12-24 from a test repo |
| `github-pull-facts-merged.json` | `gh pr view --repo --json=mergeable,comments,reviews --jq=<the filter of forge.ts> -- <number>`, for a merged pull request with two comments | **Recorded** with gh 2.97.0 on 2026-12-24 from `dcbert/brt-orchestrator`. GitHub says `UNKNOWN` for a pull request that is not open |
| `github-pull-facts-look.handmade.json` | The same: a conflict, two reviewers that ask for changes (one of them commented later), an approval that was taken back and a dismissed review | Made by hand from the recorded one; values of GitHub's GraphQL schema (`MergeableState`, `PullRequestReviewState`), read from the schema on 2026-12-24 |
| `github-pull-facts-well.handmade.json` | The same: no conflict, one reviewer who first asked for changes and then approved | Made by hand, as above |
| `gitlab-reviewers-look.handmade.json`, `gitlab-reviewers-well.handmade.json` | `GET projects/:id/merge_requests/:iid/reviewers?per_page=100` | Made by hand from GitLab's docs, `doc/api/merge_requests.md` |
| `gitlab-pipeline-jobs-failed.handmade.json` | `GET projects/:id/pipelines/:id/jobs?per_page=100`: a failed job, a passed one, and a failed one that may fail | Made by hand from GitLab's docs, `doc/api/jobs.md` |

The GitLab docs were not opened again for these files: the shapes are as the author knew them. No repo that could be read had an open pull request with a conflict or a review that asks for changes, and there was no GitLab login. The merge request itself is `../glab/mr-view-opened.json` (recorded), with changed fields where a test needs another state.
