import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GitHubApiError, GitHubClient, SWOC27_LOCK_REF } from './github-api.mjs';
import {
  DIFFICULTY_LABELS,
  MAX_OPEN_CLAIMED_ISSUES,
  SWOC27_LABEL,
  issueDifficulty,
  isValidGitHubUsername,
  parseSlashCommand,
} from './utils.mjs';

const MAINTAINER_PERMISSIONS = new Set(['admin', 'maintain', 'write']);

async function rejectIfClaimLimitReached(client, issueNumber, username, activeClaims) {
  if (activeClaims.length < MAX_OPEN_CLAIMED_ISSUES) return null;

  await client.createComment(
    issueNumber,
    `🚫 @${username} You currently have **${activeClaims.length}** active SWoC27 claims (maximum allowed: **${MAX_OPEN_CLAIMED_ISSUES}**).\n\nPlease complete, close, or \`/unclaim\` an existing issue before claiming another.`
  );
  return { action: 'claim', status: 'rejected-limit-reached', openCount: activeClaims.length };
}

/**
 * Handles `/claim` and `/unclaim` commands on `issue_comment.created`.
 * Uses a repository-wide atomic lock to serialize claims and releases.
 * @param {GitHubClient} client
 * @param {object} event
 * @param {object} [options]
 * @param {string} [options.baseSha]
 */
export async function handleIssueComment(client, event, { baseSha } = {}) {
  const issue = event?.issue;
  const comment = event?.comment;

  if (!issue || !comment || issue.pull_request) {
    return { skipped: true, reason: 'not-an-issue-comment' };
  }

  if (comment.user?.type === 'Bot') {
    return { skipped: true, reason: 'bot-comment' };
  }

  const command = parseSlashCommand(comment.body);
  if (!command) {
    return { skipped: true, reason: 'no-command' };
  }

  const username = comment.user?.login;
  if (!isValidGitHubUsername(username)) {
    return { skipped: true, reason: 'invalid-username' };
  }

  if (command === 'claim') {
    return handleClaim(client, issue.number, username, baseSha);
  }

  return handleUnclaim(client, issue.number, username, baseSha);
}

async function withClaimLock(client, baseSha, operation) {
  const lockSha = baseSha || process.env.GITHUB_SHA;
  if (!lockSha) {
    throw new Error('Missing baseSha for atomic claim lock.');
  }

  const ownerId =
    process.env.SWOC27_LOCK_OWNER ||
    `${process.env.GITHUB_RUN_ID || 'local'}-${process.env.GITHUB_RUN_ATTEMPT || '1'}`;
  const lock = await client.acquireRepoLock(lockSha, { ownerId });
  const lockRef = typeof lock === 'string' ? lock : lock.lockRef;

  try {
    return await operation();
  } finally {
    await client.releaseRepoLock(lockRef, { ownerId });
  }
}

async function handleClaim(client, issueNumber, username, baseSha) {
  return withClaimLock(client, baseSha, () => claimIssue(client, issueNumber, username));
}

async function claimIssue(client, issueNumber, username) {
  const freshIssue = await client.getIssue(issueNumber);

  if (freshIssue.state !== 'open') {
    await client.createComment(
      issueNumber,
      `❌ @${username} This issue is currently **closed** and cannot be claimed.`
    );
    return { action: 'claim', status: 'rejected-closed' };
  }

  const labels = (freshIssue.labels || []).map((label) => (typeof label === 'string' ? label : label.name));
  const difficulty = issueDifficulty(labels);
  if (!labels.includes(SWOC27_LABEL) || !difficulty || labels.includes('needs-maintainer-review')) {
    await client.createComment(
      issueNumber,
      `❌ @${username} This issue is not ready to claim. It must have the \`${SWOC27_LABEL}\` label and exactly one of ${DIFFICULTY_LABELS.map((label) => `\`${label}\``).join(', ')}. A maintainer will review unclear difficulty.`
    );
    return { action: 'claim', status: 'rejected-ineligible' };
  }

  const currentAssignees = (freshIssue.assignees || []).map((a) => a.login);
  if (currentAssignees.length > 0) {
    if (currentAssignees.includes(username)) {
      if (labels.includes('claimed')) {
        await client.createComment(
          issueNumber,
          `ℹ️ @${username} You have already claimed this issue.`
        );
        return { action: 'claim', status: 'already-claimed-by-self' };
      }

      const activeClaims = await client.listOpenClaimedIssues(username);
      const limitRejection = await rejectIfClaimLimitReached(
        client,
        issueNumber,
        username,
        activeClaims
      );
      if (limitRejection) return limitRejection;

      await client.addLabels(issueNumber, ['claimed']);
      await client.createComment(
        issueNumber,
        `✅ @${username} has claimed this issue! (${activeClaims.length + 1}/${MAX_OPEN_CLAIMED_ISSUES} active claims)\n\nRemember to link your PR with \`Closes #${issueNumber}\`.`
      );
      return { action: 'claim', status: 'claimed', username, openCount: activeClaims.length + 1 };
    }
    await client.createComment(
      issueNumber,
      `❌ @${username} This issue is already claimed by @${currentAssignees[0]}.`
    );
    return { action: 'claim', status: 'rejected-already-assigned' };
  }

  const activeClaims = await client.listOpenClaimedIssues(username);
  const limitRejection = await rejectIfClaimLimitReached(
    client,
    issueNumber,
    username,
    activeClaims
  );
  if (limitRejection) return limitRejection;

  if (!labels.includes('claimed')) await client.addLabels(issueNumber, ['claimed']);
  await client.addAssignees(issueNumber, [username]);

  await client.createComment(
    issueNumber,
    `✅ @${username} has claimed this issue! (${activeClaims.length + 1}/${MAX_OPEN_CLAIMED_ISSUES} active claims)\n\nRemember to link your PR with \`Closes #${issueNumber}\`.`
  );

  return { action: 'claim', status: 'claimed', username, openCount: activeClaims.length + 1 };
}

async function handleUnclaim(client, issueNumber, username, baseSha) {
  return withClaimLock(client, baseSha, () => unclaimIssue(client, issueNumber, username));
}

async function unclaimIssue(client, issueNumber, username) {
  const freshIssue = await client.getIssue(issueNumber);
  const currentAssignees = (freshIssue.assignees || []).map((a) => a.login);

  if (currentAssignees.length === 0) {
    await client.createComment(
      issueNumber,
      `ℹ️ @${username} This issue is not currently assigned to anyone.`
    );
    return { action: 'unclaim', status: 'not-assigned' };
  }

  const isSelfAssigned = currentAssignees.includes(username);
  let isMaintainer = false;

  if (!isSelfAssigned) {
    try {
      const perm = await client.getCollaboratorPermission(username);
      isMaintainer = MAINTAINER_PERMISSIONS.has(perm?.permission);
    } catch (err) {
      if (!(err instanceof GitHubApiError && (err.status === 404 || err.status === 403))) {
        throw err;
      }
    }
  }

  if (!isSelfAssigned && !isMaintainer) {
    await client.createComment(
      issueNumber,
      `🚫 @${username} Only the assigned contributor (${currentAssignees.map((u) => `@${u}`).join(', ')}) or a maintainer can unclaim this issue.`
    );
    return { action: 'unclaim', status: 'rejected-unauthorized' };
  }

  const assigneesToRemove = isSelfAssigned ? [username] : currentAssignees;
  await client.removeAssignees(issueNumber, assigneesToRemove);
  const remainingAssignees = currentAssignees.filter(
    (assignee) => !assigneesToRemove.includes(assignee)
  );

  const existingLabels = (freshIssue.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
  if (remainingAssignees.length === 0 && existingLabels.includes('claimed')) {
    try {
      await client.removeLabel(issueNumber, 'claimed');
    } catch (err) {
      if (!(err instanceof GitHubApiError && err.status === 404)) {
        throw err;
      }
    }
  }

  const comment = remainingAssignees.length === 0
    ? `🔓 Issue unclaimed by @${username}. It is now open for other contributors to \`/claim\`.`
    : `🔓 @${username} released their assignment. Other assigned contributors remain: ${remainingAssignees.map((assignee) => `@${assignee}`).join(', ')}.`;
  await client.createComment(issueNumber, comment);

  return { action: 'unclaim', status: 'unclaimed', removedAssignees: assigneesToRemove };
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const repoFull = process.env.GITHUB_REPOSITORY || '';
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const baseSha = process.env.GITHUB_SHA;
  const [owner, repo] = repoFull.split('/');

  if (!token || !owner || !repo || !eventPath) {
    throw new Error('Missing required GitHub Actions environment variables.');
  }

  const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  const client = new GitHubClient({ token, owner, repo });

  if (process.argv.includes('--cleanup-lock')) {
    const ownerId =
      process.env.SWOC27_LOCK_OWNER ||
      `${process.env.GITHUB_RUN_ID || 'local'}-${process.env.GITHUB_RUN_ATTEMPT || '1'}`;
    await client.releaseRepoLock(SWOC27_LOCK_REF, { ownerId });
    console.log('[swoc27-issue-claim] Cleanup lock completed for owner:', ownerId);
    return;
  }

  const result = await handleIssueComment(client, event, { baseSha });
  console.log('[swoc27-issue-claim]', JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[swoc27-issue-claim] Error:', err);
    process.exit(1);
  });
}
