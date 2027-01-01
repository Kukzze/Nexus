import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GitHubApiError, GitHubClient } from './github-api.mjs';
import {
  DIFFICULTY_LABELS,
  ISSUE_INSTRUCTIONS_BODY,
  ISSUE_INSTRUCTIONS_MARKER,
  SWOC27_LABEL,
  classifyDifficulty,
  classifyText,
  issueDifficulty,
  mergeLabelsSafely,
} from './utils.mjs';

const LEGACY_DIFFICULTY_LABELS = ['level 1', 'level 2', 'level 3', 'lvl1', 'lvl2', 'lvl3'];
const LEGACY_PROGRAM_LABELS = ['wocs'];
const LABELS_TO_CREATE = [
  [SWOC27_LABEL, '0E8A16', 'Eligible for the SWoC 2027 contribution program.'],
  ['Easy', '2DA44E', 'Documentation, small fixes, or simple UI changes.'],
  ['Medium', 'D4A72C', 'Feature enhancements or moderate bug fixes.'],
  ['Hard', 'CF222E', 'Complex architecture, integrations, or substantial backend work.'],
  ['claimed', '8250DF', 'Claimed through the SWoC27 /claim workflow.'],
  ['needs-maintainer-review', 'FBCA04', 'Difficulty could not be confidently classified.'],
];

async function removeLabelIfPresent(client, issueNumber, label) {
  try {
    await client.removeLabel(issueNumber, label);
  } catch (err) {
    if (!(err instanceof GitHubApiError && err.status === 404)) throw err;
  }
}

/**
 * Labels opened/reopened issues and maintainer-selected migrations.
 * Onboarding is posted only for issue events; ambiguous difficulty is flagged.
 * @param {GitHubClient} client
 * @param {object} event
 * @param {object} [options]
 * @param {boolean} [options.postInstructions]
 * @param {'Easy' | 'Medium' | 'Hard' | 'review'} [options.difficultyOverride]
 */
export async function handleIssueOpened(client, event, { postInstructions = true, difficultyOverride } = {}) {
  const issue = event?.issue;
  if (!issue || issue.pull_request) return { skipped: true, reason: 'not-an-issue' };
  if (
    difficultyOverride !== undefined &&
    difficultyOverride !== 'review' &&
    !DIFFICULTY_LABELS.includes(difficultyOverride)
  ) {
    throw new Error('Difficulty override must be Easy, Medium, Hard, or review.');
  }

  const issueNumber = issue.number;
  const comments = postInstructions ? await client.listIssueComments(issueNumber) : [];
  const alreadyPosted = postInstructions && comments.some(
    (comment) => typeof comment.body === 'string' && comment.body.includes(ISSUE_INSTRUCTIONS_MARKER)
  );
  if (postInstructions && !alreadyPosted) await client.createComment(issueNumber, ISSUE_INSTRUCTIONS_BODY);

  for (const [name, color, description] of LABELS_TO_CREATE) {
    await client.ensureLabel(name, { color, description });
  }

  const existingLabels = (issue.labels || []).map((label) => (typeof label === 'string' ? label : label.name));
  const knownDifficulty = issueDifficulty(existingLabels);
  const hasDifficultyOverride = difficultyOverride !== undefined;
  const selectedDifficulty = hasDifficultyOverride
    ? (difficultyOverride === 'review' ? null : difficultyOverride)
    : knownDifficulty ||
      (existingLabels.some((label) => DIFFICULTY_LABELS.includes(label))
        ? null
        : classifyDifficulty(issue.title, issue.body));
  const needsReview = !selectedDifficulty;
  const automaticCategories = classifyText(issue.title, issue.body);
  const mergedLabels = mergeLabelsSafely(existingLabels, [SWOC27_LABEL], automaticCategories);
  for (const category of automaticCategories) {
    await client.ensureLabel(category);
  }

  if (selectedDifficulty) {
    for (const label of DIFFICULTY_LABELS) {
      if (label !== selectedDifficulty && existingLabels.includes(label)) {
        await removeLabelIfPresent(client, issueNumber, label);
      }
    }
    if (!existingLabels.includes(selectedDifficulty)) mergedLabels.push(selectedDifficulty);
    await removeLabelIfPresent(client, issueNumber, 'needs-maintainer-review');
  } else {
    for (const label of DIFFICULTY_LABELS) {
      if (existingLabels.includes(label)) await removeLabelIfPresent(client, issueNumber, label);
    }
    if (!existingLabels.includes('needs-maintainer-review')) {
      await client.addLabels(issueNumber, ['needs-maintainer-review']);
    }
  }

  for (const label of LEGACY_DIFFICULTY_LABELS) {
    if (existingLabels.includes(label)) await removeLabelIfPresent(client, issueNumber, label);
  }
  for (const label of LEGACY_PROGRAM_LABELS) {
    if (existingLabels.includes(label)) await removeLabelIfPresent(client, issueNumber, label);
  }

  const labelsToAdd = Array.from(new Set(mergedLabels)).filter((label) => !existingLabels.includes(label));
  if (labelsToAdd.length > 0) await client.addLabels(issueNumber, labelsToAdd);

  return {
    commented: postInstructions && !alreadyPosted,
    addedLabels: labelsToAdd,
    difficulty: selectedDifficulty,
    needsMaintainerReview: needsReview,
  };
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const repoFull = process.env.GITHUB_REPOSITORY || '';
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const [owner, repo] = repoFull.split('/');
  if (!token || !owner || !repo || !eventPath) {
    throw new Error('Missing required GitHub Actions environment variables.');
  }

  let event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  const client = new GitHubClient({ token, owner, repo });
  let options;
  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    const issueNumber = Number(process.env.SWOC27_ISSUE_NUMBER);
    if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) {
      throw new Error('A valid issue number is required for label migration.');
    }

    const issue = await client.getIssue(issueNumber);
    if (issue.state !== 'open') {
      throw new Error(`Issue #${issueNumber} must be open before labels can be migrated.`);
    }
    const labels = (issue.labels || []).map((label) => (typeof label === 'string' ? label : label.name));
    if ((issue.assignees || []).length > 0 || labels.includes('claimed')) {
      throw new Error(`Issue #${issueNumber} must be unclaimed before labels can be migrated.`);
    }
    event = { issue };
    options = {
      postInstructions: false,
      difficultyOverride: process.env.SWOC27_DIFFICULTY || 'review',
    };
  }

  const result = await handleIssueOpened(client, event, options);
  console.log('[swoc27-issue-instructions]', JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[swoc27-issue-instructions] Error:', err);
    process.exit(1);
  });
}
