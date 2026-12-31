# Forge answers for the protection reader

Read with `gh api --method GET` (gh 2.97.0) on 2026-12-20 by a login with the scopes `repo`, `read:org`, `workflow`, `gist` that administers both repos. Only GET requests were sent; nothing was changed on the forge.

| File | Request | Recorded or made by hand |
|---|---|---|
| `github-private-repo.json` | `GET repos/{owner}/{repo}` of a private repo on a free plan | Recorded |
| `github-private-branch.json` | `GET repos/{owner}/{repo}/branches/main` of that repo: `protected: false` | Recorded |
| `github-private-rules.403.json`, `.stderr` | `GET repos/{owner}/{repo}/rules/branches/main` of that repo: HTTP 403 "Upgrade to GitHub Pro or make this repository public to enable this feature." The body is gh's standard output, the `.stderr` file its last line | Recorded |
| `github-public-repo.json` | `GET repos/{owner}/{repo}` of a public repo | Recorded |
| `github-public-branch.json` | `GET repos/{owner}/{repo}/branches/main` of that repo: `protected: true` from a ruleset, no required check (`enforcement_level: off`) | Recorded |
| `github-public-rules.json` | `GET repos/{owner}/{repo}/rules/branches/main` of that repo: a ruleset with `deletion` and `non_fast_forward`, no required check | Recorded |
| `github-public-ruleset.json` | `GET repos/{owner}/{repo}/rulesets/{id}` of that ruleset: `current_user_can_bypass: always` | Recorded |
| `github-public-branch-protection.404.json`, `.stderr` | `GET repos/{owner}/{repo}/branches/main/protection` of the public repo: HTTP 404 "Branch not protected". The reader does not use this endpoint; it shows why a 404 there is not read | Recorded |
| `github-classic-required.handmade.json` | The public branch with classic protection (`protection.enabled: true`) and two required checks, enforced for everyone, in the shape of the `branch-with-protection` schema of GitHub's OpenAPI description (`github/rest-api-description`) | By hand |
| `github-rules-required.handmade.json` | Branch rules with a `required_status_checks` rule, in the shape of `repository-rule-required-status-checks` of that description | By hand |
| `github-ruleset-never.handmade.json` | A ruleset with `current_user_can_bypass: never` | By hand |
| `gitlab-project.handmade.json` | `GET projects/:id`, fields from GitLab's docs (`doc/api/projects.md`): `default_branch`, `path_with_namespace`, `only_allow_merge_if_pipeline_succeeds`, `allow_merge_on_skipped_pipeline` | By hand, not measured |
| `gitlab-protected-branch.handmade.json` | `GET projects/:id/protected_branches/:name`, the example answer of GitLab's docs (`doc/api/protected_branches.md`) | By hand, not measured |

Changes to the recorded answers: the owner and the repo names are replaced with `owner`, `private-repo` and `public-repo`; from the repo answers only the fields the reader uses (and `private`, `visibility`, `archived`) are kept; from the branch answers `commit` and `_links` are removed (they hold the author of the last commit); from the ruleset only `id`, `name`, `target`, `source_type`, `source`, `enforcement`, `current_user_can_bypass` and `rules` are kept. Nothing else was changed.

**Not measured yet: a "protected" answer.** No repo read here has a required check. The parser trusts these fields that only the hand-made answers show: `protection.required_status_checks.enforcement_level` with a non-empty check list, `checks[].context`, `rules[].parameters.required_status_checks[].context`, `rules[].ruleset_id`, a ruleset's `enforcement: active` with `current_user_can_bypass: never`. Record the first real protected answer here. The GitLab files are not read by the runner while `GITLAB_READER_VERIFIED` is false.
