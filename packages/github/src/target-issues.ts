import {
  GitHubTargetApiError,
  type GitHubTargetApi,
  type GitHubTargetComment,
  type GitHubTargetIssue,
} from './target-types.js';

/** Maximum paginated pages scanned during deterministic marker reconciliation. */
const MAX_RECONCILE_PAGES = 10;

export interface GitHubTargetIssueTransport {
  apiBase: string;
  installationToken: (installationId: number) => Promise<string>;
  request: (options: {
    method: 'GET' | 'POST';
    url: string;
    token: string;
    body?: Record<string, unknown>;
  }) => Promise<{ payload: unknown; nextUrl: string | null }>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function positiveInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

function repoPath(apiBase: string, owner: string, name: string, suffix: string): string {
  return `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}${suffix}`;
}

function parseIssue(payload: unknown): GitHubTargetIssue {
  const record = asRecord(payload);
  if (record === null) throw new GitHubTargetApiError('network');
  if (record['pull_request'] !== undefined) {
    throw new GitHubTargetApiError('not_found');
  }
  const number = positiveInteger(record['number']);
  const state = record['state'];
  const rawBody = record['body'];
  const body = typeof rawBody === 'string' ? rawBody : rawBody === null || rawBody === undefined ? '' : null;
  if (number === null || (state !== 'open' && state !== 'closed') || body === null) {
    throw new GitHubTargetApiError('network');
  }
  return { number, state, body };
}

function parseComment(payload: unknown): GitHubTargetComment {
  const record = asRecord(payload);
  if (record === null) throw new GitHubTargetApiError('network');
  const id = positiveInteger(record['id']);
  const rawBody = record['body'];
  const body = typeof rawBody === 'string' ? rawBody : rawBody === null || rawBody === undefined ? '' : null;
  if (id === null || body === null) {
    throw new GitHubTargetApiError('network');
  }
  return { id, body };
}

function matchesMarker(body: string, marker: string): boolean {
  if (marker === '') return false;
  if (body.includes(`<!-- mergepilot-webscan-alert:${marker} -->`)) return true;
  let index = body.indexOf(marker);
  while (index !== -1) {
    const after = body[index + marker.length];
    if (after === undefined || !/[A-Za-z0-9_-]/.test(after)) return true;
    index = body.indexOf(marker, index + 1);
  }
  return false;
}

type IssueApiMethods = Pick<
  GitHubTargetApi,
  | 'getIssue'
  | 'findIssueByMarker'
  | 'createIssue'
  | 'findIssueCommentByMarker'
  | 'createIssueComment'
>;

/** Builds the issue and comment operations for `createGitHubTargetApi`. */
export function createGitHubTargetIssueMethods(transport: GitHubTargetIssueTransport): IssueApiMethods {
  const { apiBase, installationToken, request } = transport;

  return {
    async getIssue(installationId, owner, name, issueNumber) {
      if (positiveInteger(issueNumber) === null) throw new GitHubTargetApiError('network');
      const token = await installationToken(installationId);
      const { payload } = await request({
        method: 'GET',
        url: repoPath(apiBase, owner, name, `/issues/${issueNumber}`),
        token,
      });
      const issue = parseIssue(payload);
      if (issue.number !== issueNumber) throw new GitHubTargetApiError('network');
      return issue;
    },

    async findIssueByMarker(installationId, owner, name, marker) {
      const token = await installationToken(installationId);
      let nextUrl: string | null = repoPath(
        apiBase,
        owner,
        name,
        '/issues?state=all&sort=updated&direction=desc&per_page=100',
      );
      for (let page = 0; page < MAX_RECONCILE_PAGES && nextUrl !== null; page += 1) {
        const result = await request({ method: 'GET', url: nextUrl, token });
        if (!Array.isArray(result.payload)) throw new GitHubTargetApiError('network');
        for (const item of result.payload) {
          const record = asRecord(item);
          if (record === null) throw new GitHubTargetApiError('network');
          if (record['pull_request'] !== undefined) continue;
          const issue = parseIssue(record);
          if (matchesMarker(issue.body, marker)) return issue;
        }
        nextUrl = result.nextUrl;
      }
      if (nextUrl !== null) {
        throw new GitHubTargetApiError('page_limit');
      }
      return null;
    },

    async createIssue(installationId, owner, name, input) {
      const token = await installationToken(installationId);
      const { payload } = await request({
        method: 'POST',
        url: repoPath(apiBase, owner, name, '/issues'),
        token,
        body: { title: input.title, body: input.body },
      });
      return parseIssue(payload);
    },

    async findIssueCommentByMarker(installationId, owner, name, issueNumber, marker) {
      if (positiveInteger(issueNumber) === null) throw new GitHubTargetApiError('network');
      const token = await installationToken(installationId);
      let nextUrl: string | null = repoPath(
        apiBase,
        owner,
        name,
        `/issues/${issueNumber}/comments?per_page=100`,
      );
      for (let page = 0; page < MAX_RECONCILE_PAGES && nextUrl !== null; page += 1) {
        const result = await request({ method: 'GET', url: nextUrl, token });
        if (!Array.isArray(result.payload)) throw new GitHubTargetApiError('network');
        for (const item of result.payload) {
          const comment = parseComment(item);
          if (matchesMarker(comment.body, marker)) return comment;
        }
        nextUrl = result.nextUrl;
      }
      if (nextUrl !== null) {
        throw new GitHubTargetApiError('page_limit');
      }
      return null;
    },

    async createIssueComment(installationId, owner, name, issueNumber, body) {
      if (positiveInteger(issueNumber) === null) throw new GitHubTargetApiError('network');
      const token = await installationToken(installationId);
      const { payload } = await request({
        method: 'POST',
        url: repoPath(apiBase, owner, name, `/issues/${issueNumber}/comments`),
        token,
        body: { body },
      });
      return parseComment(payload);
    },
  };
}
