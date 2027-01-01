import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GitHubApiError, GitHubClient } from './github-api.mjs';
import {
  resolveLinkedIssues,
  synchronizePullRequestMetadata,
} from './pr-automation.mjs';
import { extractLinkedIssueReferences } from './utils.mjs';

function getPullRequestCoordinates(sourceIssue) {
  const pullRequestUrl = sourceIssue?.pull_request?.url;
  if (typeof pullRequestUrl !== 'string') return null;

  let parsed;
  try {
    parsed = new URL(pullRequestUrl);
  } catch {
    return null;
  }

  const match = parsed.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/);
  if (!match) return null;
  const number = Number.parseInt(match[3], 10);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return { owner: match[1], repo: match[2], number };
}

/**
 * Reconciles metadata on open PRs that GitHub's issue timeline cross-references.
 * Only PRs in this repository are modified; cross-repository PRs require a
 * workflow token with write access in their own repository.
 * @param {GitHubClient} client
 * @param {object} event
 */
export async function handleIssueLabelSync(client, event) {
  const issue = event?.issue;
  if (!issue || issue.pull_request) return { skipped: true, reason: 'not-an-issue' };

  let freshIssue;
  try {
    freshIssue = await client.getIssue(issue.number);
  } catch (error) {
    if (error instanceof GitHubApiError && error.status === 404) {
      console.warn(`[swoc27-label-sync] Issue #${issue.number} no longer exists.`);
      return { skipped: true, reason: 'issue-not-found' };
    }
    throw error;
  }

  let timeline;
  try {
    timeline = await client.listIssueTimeline(issue.number);
  } catch (error) {
    if (error instanceof GitHubApiError && [403, 404].includes(error.status)) {
      console.error(`[swoc27-label-sync] Cannot read timeline for issue #${issue.number}: ${error.message}`);
      return { skipped: true, reason: `timeline-unavailable:${error.status}` };
    }
    throw error;
  }

  const { owner, repo } = client;
  const issueKey = `${owner.toLowerCase()}/${repo.toLowerCase()}#${issue.number}`;
  const pullRequests = new Map();
  for (const item of timeline) {
    if (item.event !== 'cross-referenced') continue;
    const coordinates = getPullRequestCoordinates(item.source?.issue);
    if (!coordinates) continue;
    const key = `${coordinates.owner.toLowerCase()}/${coordinates.repo.toLowerCase()}#${coordinates.number}`;
    if (
      coordinates.owner.toLowerCase() !== owner.toLowerCase() ||
      coordinates.repo.toLowerCase() !== repo.toLowerCase()
    ) {
      console.warn(
        `[swoc27-label-sync] Skipping cross-repository PR ${coordinates.owner}/${coordinates.repo}#${coordinates.number}; this workflow token is scoped to ${owner}/${repo}.`
      );
      continue;
    }
    pullRequests.set(key, coordinates);
  }

  const results = [];
  for (const coordinates of pullRequests.values()) {
    let pr;
    try {
      pr = await client.getPullRequest(coordinates.number);
    } catch (error) {
      if (error instanceof GitHubApiError && [403, 404].includes(error.status)) {
        console.warn(
          `[swoc27-label-sync] Cannot read PR #${coordinates.number}: ${error.message}`
        );
        continue;
      }
      throw error;
    }
    if (pr.state !== 'open') continue;

    const references = extractLinkedIssueReferences(pr.body || '', owner, repo);
    if (
      !references.some(
        (reference) =>
          `${reference.owner.toLowerCase()}/${reference.repo.toLowerCase()}#${reference.number}` === issueKey
      )
    ) {
      continue;
    }

    const linkedIssues = await resolveLinkedIssues(
      client,
      references,
      freshIssue
    );
    const result = await synchronizePullRequestMetadata(
      client,
      pr,
      linkedIssues
    );
    results.push(result);
  }

  return {
    issueNumber: issue.number,
    action: event.action || 'unknown',
    updatedPrs: results,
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

  const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  const client = new GitHubClient({ token, owner, repo });
  const result = await handleIssueLabelSync(client, event);
  console.log('[swoc27-label-sync]', JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error('[swoc27-label-sync] Error:', error);
    process.exit(1);
  });
}
