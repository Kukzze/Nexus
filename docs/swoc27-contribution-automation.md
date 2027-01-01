# SWoC27 Contribution Automation

The GitHub Actions under `.github/workflows/swoc27-*.yml` manage issue onboarding, claims, PR ownership, and label synchronization. They use the repository's built-in `GITHUB_TOKEN` with workflow-specific permissions.

## Issue eligibility and labels

An issue is claimable only while it is open, labeled `SWoC27`, and has exactly one of `Easy`, `Medium`, or `Hard`. The issue-opening automation creates the required labels if they are missing. It applies a difficulty only when the issue text gives one unambiguous scope signal; otherwise it adds `needs-maintainer-review` and leaves the issue unclaimable until a maintainer assigns exactly one difficulty.

`Easy` is for documentation, small fixes, or simple UI changes; `Medium` is for feature enhancements and moderate bug fixes; `Hard` is for complex architecture, integrations, or substantial backend work. Category labels may also be added automatically. The onboarding comment is idempotent.

Existing issues can be migrated without reopening them by first releasing any legacy assignment with `/unclaim`, then running **SWoC27 Issue Onboarding** from the Actions tab with the open issue number. The migration refuses assigned or already-claimed issues so legacy claims are not counted as claims made through the SWoC27 workflow. Choose the maintainer-reviewed difficulty, or choose `review` to keep the issue unclaimable until a difficulty is confirmed. Migration removes legacy program/difficulty labels and does not post another onboarding comment.

## Claims and the five-issue limit

Contributors comment exactly `/claim` on an eligible issue. The automation acquires a repository-wide lock by atomically creating the Git ref `refs/swoc27/claim-lock`, re-fetches the issue while holding the lock, and counts only open issues assigned to the username that carry both `SWoC27` and the `claimed` marker. It rejects duplicate assignments and the sixth active claim. `/unclaim` removes the requester's assignment and removes the `claimed` marker only after the final assignee is released; closing an issue also releases a slot because closed issues are excluded from the count.

Both `/claim` and `/unclaim` use the same lock so an issue's assignment and `claimed` marker cannot be observed in a partially updated state by a concurrent claim. A contributor unclaims only their own assignment; a maintainer may release all assignments.

The lock intentionally has no automatic expiry: deleting a lease based on elapsed time could let a delayed workflow overlap a second claim. Each command releases its owned lock in a final cleanup step. If a runner is forcibly terminated and leaves the lock behind, fail-closed behavior pauses future claims rather than risking a limit violation. A maintainer should confirm no claim job is running before removing a stale ref:

```sh
gh run list --workflow swoc27-issue-claim.yml
gh api --method DELETE repos/shashankkshyp/Nexus/git/refs/swoc27/claim-lock
```

## Pull requests and metadata synchronization

Add a closing reference for each issue resolved by the PR. The automation recognizes `Closes`, `Fixes`, and `Resolves` followed by `#123` or `owner/repo#123`; references are case-insensitive and unrelated mentions such as `Related to #123` are ignored. It reads the PR description, so adding or changing references later is handled by the PR `edited` event.

At least one linked SWoC27 issue must be open, claimed, and have exactly one confirmed difficulty, and the PR author must be assigned to at least one such issue. Every linked SWoC27 issue is checked for eligibility. The author may be one of several assignees. Invalid PRs receive `invalid-contribution`, an explanatory comment, and are closed.

For a valid PR, the automation unions all labels and assignees from every readable linked issue, de-duplicates them, and adds missing values to the PR. It also reconciles later source changes: labels or assignees removed from linked issues are removed from the PR only when the automation previously recorded adding that value. Unrelated/manual PR metadata is kept. The provenance is stored in a bot-authored PR comment using a hidden marker; values already present on the first run are treated as manual and are not later removed. Consequently, legacy labels added before provenance tracking may remain until manually removed.

PR metadata synchronization runs on `opened`, `edited`, `reopened`, `synchronize`, `ready_for_review`, `assigned`, `unassigned`, `labeled`, and `unlabeled`. Issue changes (`assigned`, `unassigned`, `labeled`, and `unlabeled`) inspect the issue timeline for cross-referenced PRs and reconcile their current linked issues. A changed PR label or assignee is treated as manual and is no longer eligible for automatic removal.

### Permissions and scope

Both workflows use the built-in `GITHUB_TOKEN`; no personal access token or repository secret is required. They grant `contents: read` to check out the trusted default branch, plus `issues: write` and `pull-requests: write` for reading/updating issue and PR metadata. The issue workflow uses only the issue timeline to find PRs and updates PRs within its own repository. It intentionally skips cross-repository PRs: the default repository token cannot safely write to another repository. On PR events, public cross-repository issues can be read when GitHub permits it, but private or permission-restricted issues are skipped and logged. At least one readable eligible SWoC27 issue must remain for PR validation.

The PR workflow uses `pull_request_target` to run scripts checked out from the trusted default branch. It never checks out or executes code from a contributor's PR. API updates use `GITHUB_TOKEN`; GitHub does not re-trigger workflows for the bot's own API-generated metadata events, preventing synchronization loops.

### Troubleshooting and limitations

- If a PR is not synchronized after an issue change, confirm the PR description contains a supported closing keyword and inspect the **SWoC27 Linked Issue Metadata Sync** run for timeline/read/write permission errors.
- If labels or assignees cannot be applied, check that repository Actions permissions allow the workflow's declared `issues: write` and `pull-requests: write` scopes. API permission and not-found errors for linked issue, timeline, or PR reads are logged and skipped; other failures fail the workflow.
- Issue timeline events can include ordinary cross-references, so the workflow additionally verifies that the PR description has a supported closing reference to the changed issue before reconciling it.
- Cross-repository PRs are not updated by issue-change events. Cross-repository issue references use the PR workflow token and remain subject to GitHub's visibility and API permissions.
- Because GitHub's default token is repository-scoped, external contributions to private or permission-restricted linked repositories may not be fully readable. Do not replace it with an elevated token without reviewing the fork-safety model.

## Workflow security

The PR workflow uses `pull_request_target` only to run the trusted default-branch automation scripts and GitHub REST API requests. It never checks out or executes pull-request head code. Workflows grant only the needed `contents`, `issues`, or `pull-requests` permissions, pin actions to immutable release commit SHAs, and use API pagination and retry handling for rate limits.
