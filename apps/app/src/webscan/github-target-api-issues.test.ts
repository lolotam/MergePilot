import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createGitHubTargetApi } from '@mergepilot/github';
import { GitHubTargetApiError } from './github-target.js';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const INSTALLATION_TOKEN_URL = 'https://api.github.com/app/installations/101/access_tokens';
const MARKER = 'mp-webscan-0123456789abcdef0123456789abcdef';
const INSTALLATION_TOKEN = ['gh', 's', '_', 'installation', 'token', 'value'].join('');

function jsonReply(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('the GitHub alert issue and comment boundary', () => {
  it('reads open and closed issues, refuses pull requests, and maps 410/403/timeout safely', async () => {
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === INSTALLATION_TOKEN_URL) return jsonReply({ token: INSTALLATION_TOKEN });
      if (url.endsWith('/issues/5')) {
        return jsonReply({ number: 5, state: 'closed', body: `<!-- mergepilot-webscan-alert:${MARKER} -->` });
      }
      if (url.endsWith('/issues/6')) {
        return jsonReply({ number: 6, state: 'open', body: 'pr', pull_request: {} });
      }
      if (url.endsWith('/issues/7')) return new Response('gone', { status: 410 });
      if (url.endsWith('/issues/8')) return new Response(`forbidden: ${INSTALLATION_TOKEN}`, { status: 403 });
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init?.signal?.reason));
      });
    });

    const api = createGitHubTargetApi({
      appId: '12345',
      privateKey,
      fetchFn: fetchFn as unknown as typeof fetch,
      timeoutMs: 25,
    });

    await expect(api.getIssue(101, 'acme', 'priv', 5)).resolves.toEqual({
      number: 5,
      state: 'closed',
      body: `<!-- mergepilot-webscan-alert:${MARKER} -->`,
    });
    await expect(api.getIssue(101, 'acme', 'priv', 6)).rejects.toMatchObject({ status: 'not_found' });
    await expect(api.getIssue(101, 'acme', 'priv', 7)).rejects.toMatchObject({ status: 'not_found' });

    let forbiddenErr: unknown;
    try {
      await api.getIssue(101, 'acme', 'priv', 8);
    } catch (error) {
      forbiddenErr = error;
    }
    expect(forbiddenErr).toBeInstanceOf(GitHubTargetApiError);
    expect((forbiddenErr as GitHubTargetApiError).status).toBe('forbidden');
    expect(String(forbiddenErr)).not.toContain(INSTALLATION_TOKEN);

    await expect(api.getIssue(101, 'acme', 'priv', 9)).rejects.toMatchObject({ status: 'timeout' });
  });

  it('reconciles issues and comments across paginated results and refuses off-origin Link headers', async () => {
    const page2Issues = 'https://api.github.com/repos/acme/priv/issues?state=all&page=2';
    const page2Comments = 'https://api.github.com/repos/acme/priv/issues/12/comments?page=2';

    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === INSTALLATION_TOKEN_URL) return jsonReply({ token: INSTALLATION_TOKEN });
      if (url.includes('/issues/12/comments?per_page=100')) {
        return jsonReply([{ id: 1, body: 'unrelated' }], 200, { Link: `<${page2Comments}>; rel="next"` });
      }
      if (url === page2Comments) {
        return jsonReply([{ id: 44, body: `<!-- mergepilot-webscan-alert:${MARKER} -->` }]);
      }
      if (url === page2Issues) {
        return jsonReply([
          { number: 99, state: 'open', body: `unrelated ${MARKER}-other` },
          { number: 12, state: 'open', body: `Alert\n<!-- mergepilot-webscan-alert:${MARKER} -->` },
        ]);
      }
      if (url.includes('/issues?state=all')) {
        return jsonReply(
          [{ number: 11, state: 'open', body: `${MARKER}-prefix`, pull_request: {} }],
          200,
          { Link: `<${page2Issues}>; rel="next"` },
        );
      }
      return jsonReply({}, 404);
    });

    const api = createGitHubTargetApi({
      appId: '12345',
      privateKey,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(api.findIssueByMarker(101, 'acme', 'priv', MARKER)).resolves.toMatchObject({
      number: 12,
      state: 'open',
    });
    await expect(api.findIssueCommentByMarker(101, 'acme', 'priv', 12, MARKER)).resolves.toMatchObject({
      id: 44,
    });

    const hostileFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === INSTALLATION_TOKEN_URL) return jsonReply({ token: INSTALLATION_TOKEN });
      if (url.includes('evil.example')) throw new Error('must never reach evil host');
      return jsonReply([], 200, { Link: '<https://evil.example/issues?page=2>; rel="next"' });
    });
    const guardedApi = createGitHubTargetApi({
      appId: '12345',
      privateKey,
      fetchFn: hostileFetch as unknown as typeof fetch,
    });
    await expect(guardedApi.findIssueByMarker(101, 'acme', 'priv', MARKER)).rejects.toMatchObject({
      status: 'network',
    });
    expect(hostileFetch).toHaveBeenCalledTimes(2);
  });

  it('creates issues and comments with installation tokens', async () => {
    const bodies: unknown[] = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === INSTALLATION_TOKEN_URL) return jsonReply({ token: INSTALLATION_TOKEN });
      bodies.push(init?.body === undefined ? null : JSON.parse(String(init.body)));
      if (url.endsWith('/issues')) {
        return jsonReply({ number: 21, state: 'open', body: 'issue body' }, 201);
      }
      if (url.endsWith('/issues/21/comments')) {
        return jsonReply({ id: 55, body: 'comment body' }, 201);
      }
      return jsonReply({}, 404);
    });

    const api = createGitHubTargetApi({
      appId: '12345',
      privateKey,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(
      api.createIssue(101, 'acme', 'priv', { title: 'Scan summary', body: 'issue body' }),
    ).resolves.toEqual({ number: 21, state: 'open', body: 'issue body' });
    await expect(api.createIssueComment(101, 'acme', 'priv', 21, 'comment body')).resolves.toEqual({
      id: 55,
      body: 'comment body',
    });
    expect(bodies).toEqual([
      { title: 'Scan summary', body: 'issue body' },
      { body: 'comment body' },
    ]);
  });

  it('rejects with page_limit when pagination hits the 10-page cap with remaining next links', async () => {
    const pagedFetch = (hasFinalNext: boolean) =>
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === INSTALLATION_TOKEN_URL) return jsonReply({ token: INSTALLATION_TOKEN });
        const parsed = new URL(url);
        const page = Number(parsed.searchParams.get('page') ?? '1');
        const kind = parsed.pathname.endsWith('/comments') ? 'comments' : 'issues';
        const hasMore = page < 10 || (page === 10 && hasFinalNext);
        const nextUrl =
          kind === 'issues'
            ? `https://api.github.com/repos/acme/priv/issues?state=all&page=${page + 1}`
            : `https://api.github.com/repos/acme/priv/issues/12/comments?page=${page + 1}`;
        return jsonReply(
          kind === 'issues'
            ? [{ number: page, state: 'open', body: 'unrelated' }]
            : [{ id: page, body: 'unrelated' }],
          200,
          hasMore ? { Link: `<${nextUrl}>; rel="next"` } : {},
        );
      });

    const boundedApi = createGitHubTargetApi({
      appId: '12345',
      privateKey,
      fetchFn: pagedFetch(false) as unknown as typeof fetch,
    });
    await expect(boundedApi.findIssueByMarker(101, 'acme', 'priv', MARKER)).resolves.toBeNull();
    await expect(boundedApi.findIssueCommentByMarker(101, 'acme', 'priv', 12, MARKER)).resolves.toBeNull();

    const truncatedApi = createGitHubTargetApi({
      appId: '12345',
      privateKey,
      fetchFn: pagedFetch(true) as unknown as typeof fetch,
    });
    await expect(truncatedApi.findIssueByMarker(101, 'acme', 'priv', MARKER)).rejects.toMatchObject({
      status: 'page_limit',
    });
    await expect(truncatedApi.findIssueCommentByMarker(101, 'acme', 'priv', 12, MARKER)).rejects.toMatchObject({
      status: 'page_limit',
    });
  });
});
