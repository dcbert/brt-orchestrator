# glab outputs for the GitLab forge tests

Recorded with glab 1.139.0 on 2026-12-14, without a login, from the public project `gitlab-org/cli` on gitlab.com:

| File | Command |
|---|---|
| `mr-list-open.json` | `glab mr list --repo=gitlab-org/cli --source-branch=<b> --output=json` (an open merge request of the project itself) |
| `mr-list-fork.json` | the same with `--all`, for a branch of a fork (`source_project_id` is not `target_project_id`) |
| `mr-list-closed.json` | the same with `--all`, for a closed merge request |
| `mr-view-opened.json` | `glab mr view --repo=gitlab-org/cli --output=json -- <iid>` (open, `head_pipeline.status` is `success`) |
| `mr-view-merged.json` | the same for a merged merge request |

User fields (`author`, `assignees`, `reviewers`, `user` and the like) were replaced with one placeholder user, descriptions were emptied, and branch names that held a person's name were renamed. Nothing else was changed.

Recorded with glab 1.139.0 against a small fake GitLab API on 127.0.0.1, not a real GitLab (creating and editing need a login): `mr-create.fake-api.txt` is the standard output of `glab mr create` without a terminal (only the URL line; "Creating merge request for ..." goes to standard error), `mr-update.fake-api.txt` the standard output of `glab mr update`. The runner takes the last merge request URL that `mr create` prints and reads nothing from `mr update`.
