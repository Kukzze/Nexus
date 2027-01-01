/**
 * Lightweight GitHub REST API client with pagination, rate-limit retries,
 * and an atomic repository-wide claim lock.
 */

const DEFAULT_API_BASE = 'https://api.github.com';
export const SWOC27_LOCK_REF = 'refs/swoc27/claim-lock';

export class GitHubApiError extends Error {
  constructor(message, status, data = null) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.data = data;
  }
}

export class GitHubClient {
  /**
   * @param {object} options
   * @param {string} options.token
   * @param {string} options.owner
   * @param {string} options.repo
   * @param {typeof fetch} [options.fetchImpl]
   * @param {string} [options.apiBase]
   */
  constructor({ token, owner, repo, fetchImpl = fetch, apiBase = DEFAULT_API_BASE }) {
    this.token = token;
    this.owner = owner;
    this.repo = repo;
    this.fetchImpl = fetchImpl;
    this.apiBase = apiBase.replace(/\/$/, '');
  }

  async request(method, path, body = undefined, { maxRetries = 3 } = {}) {
    const url = path.startsWith('http') ? path : `${this.apiBase}${path}`;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const headers = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'nexus-swoc27-bot',
      };
      if (this.token) headers.Authorization = `Bearer ${this.token}`;
      if (body !== undefined) headers['Content-Type'] = 'application/json';

      const res = await this.fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

      const text = await res.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }

      if (res.ok) return data;

      const retryAfterHeader = Number(res.headers?.get?.('retry-after'));
      const isSecondaryRateLimit =
        res.status === 403 &&
        (retryAfterHeader > 0 || /rate limit|abuse detection/i.test(data?.message || ''));
      const isRateLimit =
        res.status === 429 ||
        (res.status === 403 && res.headers?.get?.('x-ratelimit-remaining') === '0') ||
        isSecondaryRateLimit;
      const isTransient = res.status >= 500 || isRateLimit;
      if (isTransient && attempt < maxRetries) {
        const resetAt = Number(res.headers?.get?.('x-ratelimit-reset'));
        const resetDelay = Number.isFinite(resetAt) ? Math.max(0, resetAt * 1000 - Date.now()) : 0;
        const delayMs = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
          ? retryAfterHeader * 1000
          : Math.max(resetDelay, 500 * Math.pow(2, attempt));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }

      throw new GitHubApiError(
        `GitHub API ${method} ${path} failed with ${res.status}: ${data?.message || text || 'Unknown error'}`,
        res.status,
        data
      );
    }
    throw new Error(`GitHub API ${method} ${path} exhausted its retry attempts.`);
  }

  async paginate(path) {
    const results = [];
    let page = 1;
    const sep = path.includes('?') ? '&' : '?';
    while (true) {
      const items = await this.request('GET', `${path}${sep}per_page=100&page=${page}`);
      if (!Array.isArray(items) || items.length === 0) break;
      results.push(...items);
      if (items.length < 100) break;
      page += 1;
    }
    return results;
  }

  getIssue(issueNumber) {
    return this.request('GET', `/repos/${this.owner}/${this.repo}/issues/${issueNumber}`);
  }

  getIssueInRepository(owner, repo, issueNumber) {
    if (
      !/^[a-zA-Z0-9_.-]+$/.test(owner) ||
      !/^[a-zA-Z0-9_.-]+$/.test(repo) ||
      !Number.isSafeInteger(issueNumber) ||
      issueNumber < 1
    ) {
      throw new Error('Invalid repository or issue reference.');
    }
    return this.request('GET', `/repos/${owner}/${repo}/issues/${issueNumber}`);
  }

  listIssueTimeline(issueNumber) {
    return this.paginate(`/repos/${this.owner}/${this.repo}/issues/${issueNumber}/timeline`);
  }

  async listOpenAssignedIssues(username) {
    const items = await this.paginate(
      `/repos/${this.owner}/${this.repo}/issues?state=open&assignee=${encodeURIComponent(username)}`
    );
    return items.filter((item) => !item.pull_request && item.state === 'open');
  }

  async listOpenClaimedIssues(username) {
    const items = await this.listOpenAssignedIssues(username);
    return items.filter((item) => {
      const labels = (item.labels || []).map((label) => (typeof label === 'string' ? label : label.name));
      return labels.includes('SWoC27') && labels.includes('claimed');
    });
  }

  addAssignees(issueNumber, assignees) {
    return this.request('POST', `/repos/${this.owner}/${this.repo}/issues/${issueNumber}/assignees`, { assignees });
  }

  removeAssignees(issueNumber, assignees) {
    return this.request('DELETE', `/repos/${this.owner}/${this.repo}/issues/${issueNumber}/assignees`, { assignees });
  }

  listIssueComments(issueNumber) {
    return this.paginate(`/repos/${this.owner}/${this.repo}/issues/${issueNumber}/comments`);
  }

  createComment(issueNumber, body) {
    return this.request('POST', `/repos/${this.owner}/${this.repo}/issues/${issueNumber}/comments`, { body });
  }

  updateIssueComment(commentId, body) {
    return this.request('PATCH', `/repos/${this.owner}/${this.repo}/issues/comments/${commentId}`, { body });
  }

  addLabels(issueNumber, labels) {
    return this.request('POST', `/repos/${this.owner}/${this.repo}/issues/${issueNumber}/labels`, { labels });
  }

  removeLabel(issueNumber, label) {
    return this.request(
      'DELETE',
      `/repos/${this.owner}/${this.repo}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`
    );
  }

  async ensureLabel(name, { color = 'ededed', description = '' } = {}) {
    try {
      return await this.request('GET', `/repos/${this.owner}/${this.repo}/labels/${encodeURIComponent(name)}`);
    } catch (err) {
      if (!(err instanceof GitHubApiError && err.status === 404)) throw err;
    }

    try {
      return await this.request('POST', `/repos/${this.owner}/${this.repo}/labels`, {
        name,
        color,
        description,
      });
    } catch (err) {
      if (!(err instanceof GitHubApiError && err.status === 422)) throw err;
      return this.request('GET', `/repos/${this.owner}/${this.repo}/labels/${encodeURIComponent(name)}`);
    }
  }

  getPullRequest(prNumber) {
    return this.request('GET', `/repos/${this.owner}/${this.repo}/pulls/${prNumber}`);
  }

  updatePullRequest(prNumber, body) {
    return this.request('PATCH', `/repos/${this.owner}/${this.repo}/pulls/${prNumber}`, body);
  }

  listOpenPullRequests() {
    return this.paginate(`/repos/${this.owner}/${this.repo}/pulls?state=open`);
  }

  requestReviewers(prNumber, reviewers) {
    return this.request('POST', `/repos/${this.owner}/${this.repo}/pulls/${prNumber}/requested_reviewers`, {
      reviewers,
    });
  }

  getCollaboratorPermission(username) {
    return this.request(
      'GET',
      `/repos/${this.owner}/${this.repo}/collaborators/${encodeURIComponent(username)}/permission`
    );
  }

  getRef(refPath) {
    return this.request('GET', `/repos/${this.owner}/${this.repo}/git/ref/${refPath.replace(/^refs\//, '')}`);
  }

  getCommit(commitSha) {
    return this.request('GET', `/repos/${this.owner}/${this.repo}/git/commits/${commitSha}`);
  }

  createCommit({ message, tree, parents }) {
    return this.request('POST', `/repos/${this.owner}/${this.repo}/git/commits`, {
      message,
      tree,
      parents,
    });
  }

  async readLockMetadata(lockRef = SWOC27_LOCK_REF) {
    let refData;
    try {
      refData = await this.getRef(lockRef);
    } catch (err) {
      if (err instanceof GitHubApiError && err.status === 404) return null;
      throw err;
    }
    const sha = refData?.object?.sha;
    if (!sha) throw new Error('Claim lock ref exists without a commit SHA; refusing to bypass it.');

    const commit = await this.getCommit(sha);
    try {
      const metadata = JSON.parse(commit?.message || '');
      if (typeof metadata.ownerId !== 'string' || !metadata.ownerId) throw new Error('missing lock owner');
      return { sha, ownerId: metadata.ownerId };
    } catch {
      throw new Error('Claim lock metadata is invalid; refusing to bypass or release the lock.');
    }
  }

  /**
   * Acquires a repository-wide lock using GitHub's atomic create-ref API.
   * Lock acquisition fails closed; stale locks require maintainer recovery.
   * @param {string} baseSha
   * @param {object} [options]
   * @param {string} [options.lockRef]
   * @param {string} [options.ownerId]
   * @param {number} [options.maxWaitAttempts]
   * @param {number} [options.baseDelayMs]
   */
  async acquireRepoLock(
    baseSha,
    {
      lockRef = SWOC27_LOCK_REF,
      ownerId = `${process.env.GITHUB_RUN_ID || 'local'}-${process.env.GITHUB_RUN_ATTEMPT || '1'}`,
      maxWaitAttempts = 20,
      baseDelayMs = 500,
    } = {}
  ) {
    if (!baseSha || !ownerId) throw new Error('A base commit SHA and lock owner are required.');

    const baseCommit = await this.getCommit(baseSha);
    if (!baseCommit?.tree?.sha) throw new Error('Could not read the base commit tree for claim locking.');
    const lockCommit = await this.createCommit({
      message: JSON.stringify({ ownerId, acquiredAt: new Date().toISOString() }),
      tree: baseCommit.tree.sha,
      parents: [baseSha],
    });
    if (!lockCommit?.sha) throw new Error('Could not create claim lock metadata commit.');

    for (let attempt = 0; attempt < maxWaitAttempts; attempt++) {
      try {
        await this.request('POST', `/repos/${this.owner}/${this.repo}/git/refs`, {
          ref: lockRef,
          sha: lockCommit.sha,
        });
        return { lockRef, ownerId };
      } catch (err) {
        if (!(err instanceof GitHubApiError && err.status === 422)) throw err;
        await this.readLockMetadata(lockRef);
        const jitter = Math.floor(Math.random() * 200);
        await new Promise((resolve) => setTimeout(resolve, baseDelayMs * (attempt + 1) + jitter));
      }
    }
    throw new Error('Could not acquire the SWoC27 claim lock after maximum retries.');
  }

  async releaseRepoLock(lockRef = SWOC27_LOCK_REF, { ownerId } = {}) {
    if (!ownerId) throw new Error('A lock owner is required to release the claim lock.');
    const metadata = await this.readLockMetadata(lockRef);
    if (!metadata || metadata.ownerId !== ownerId) return false;
    try {
      await this.request('DELETE', `/repos/${this.owner}/${this.repo}/git/refs/${lockRef.replace(/^refs\//, '')}`);
      return true;
    } catch (err) {
      if (err instanceof GitHubApiError && err.status === 404) return false;
      throw err;
    }
  }
}
