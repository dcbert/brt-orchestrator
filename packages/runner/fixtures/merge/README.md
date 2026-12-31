# Forge answers for the merge step

All made by hand, except `github-check-suites-empty.json`, which was recorded. For the others no change request was read or merged on a real forge for these files. The shapes follow the API description named below as the author knew it: those docs were not opened again for these files, and only the gh field list was read on this machine. The commit ids are placeholders: `1111…` the base commit, `2222…` the delivered commit, `3333…` the merge commit, `4444…` its tree. Tests replace `owner/repo` or `group/repo` with their own project.

| File | Request | Shape after |
|---|---|---|
| `github-pr-list.handmade.json` | `gh pr list --repo --head --state=all --json=number,url,state,isDraft,headRefName,headRefOid,headRepositoryOwner,isCrossRepository,baseRefName,mergeable,mergeStateStatus,reviewDecision,mergeCommit,autoMergeRequest` | The field names that gh 2.97.0 lists for `gh pr list --json` (read locally, no request); the values from GitHub's GraphQL schema (`MergeableState`, `MergeStateStatus`, `PullRequestReviewDecision`) |
| `github-pr-list-merged.handmade.json` | The same after the merge: `state: MERGED`, `mergeCommit.oid` | As above |
| `github-repo.handmade.json` | `GET repos/{owner}/{repo}` | As `../forge-protection/github-public-repo.json` (recorded) |
| `github-branch-main.handmade.json` | `GET repos/{owner}/{repo}/branches/main`: the base commit (`commit.sha`) and classic protection with the required check `check`, enforced for everyone | `../forge-protection/github-classic-required.handmade.json` with `commit` (the recorded branch answers had it, removed there) |
| `github-check-runs.handmade.json` | `GET repos/{owner}/{repo}/commits/{sha}/check-runs?filter=latest&per_page=100` | GitHub's REST docs, "List check runs for a Git reference" |
| `github-check-suites.handmade.json` | `GET repos/{owner}/{repo}/commits/{sha}/check-suites?per_page=100`: one completed suite of GitHub Actions | GitHub's REST docs, "List check suites for a Git reference" |
| `github-check-suites-empty.json` | The same, **recorded** on 2026-12-21 from a commit in a test repo, cut to the fields the runner reads and `updated_at`: three installed apps that never report, and GitHub Actions | GitHub's answer |
| `github-status.handmade.json` | `GET repos/{owner}/{repo}/commits/{sha}/status?per_page=100`: no commit status (`state: pending` with an empty list is GitHub's answer for none) | GitHub's REST docs, "Get the combined status for a specific reference" |
| `github-compare.handmade.json` | `GET repos/{owner}/{repo}/compare/{base}...{head}` | GitHub's REST docs, "Compare two commits" |
| `github-merge-commit.handmade.json` | `GET repos/{owner}/{repo}/commits/{sha}` of the merge commit | GitHub's REST docs, "Get a commit" |
| `gitlab-mr-list.handmade.json` | `glab mr list --repo --source-branch --all --output=json` | As `../glab/mr-list-open.json` |
| `gitlab-mr.handmade.json`, `gitlab-mr-merged.handmade.json` | `GET projects/:id/merge_requests/:iid`, before and after the merge | GitLab's docs, `doc/api/merge_requests.md` (`detailed_merge_status`, `has_conflicts`, `merge_when_pipeline_succeeds`, `merge_commit_sha`) |
| `gitlab-branch-main.handmade.json` | `GET projects/:id/repository/branches/main` | GitLab's docs, `doc/api/branches.md` |
| `gitlab-statuses.handmade.json` | `GET projects/:id/repository/commits/:sha/statuses?per_page=100` | GitLab's docs, `doc/api/commits.md` |
| `gitlab-compare.handmade.json` | `GET projects/:id/repository/compare?from=:base&to=:sha&straight=true` | GitLab's docs, `doc/api/repositories.md` |
| `gitlab-project.handmade.json` | `GET projects/:id`: `merge_method`, `squash_option`, `merge_trains_enabled` | GitLab's docs, `doc/api/projects.md` |
| `gitlab-merge-commit.handmade.json` | `GET projects/:id/repository/commits/:sha`: `parent_ids` (GitLab gives no tree id) | GitLab's docs, `doc/api/commits.md` |

**Not measured.** The GitHub answers follow GitHub's documentation and the field list of the installed gh; a real merge commit and a real squash were made on 2026-12-21 in a test repo and the runner read both as `merged`, but their answers are not stored here. The GitLab answers are not read by the runner while `GITLAB_MERGE_VERIFIED` is false.
