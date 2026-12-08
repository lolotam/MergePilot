import type {
  AddLabelsParams,
  CompareCommitsParams,
  CompareCommitsResult,
  CompareCommitsStatus,
  CreateIssueCommentParams,
  CreateReviewParams,
  GetCollaboratorPermissionParams,
  GetFileContentParams,
  GetPullRequestParams,
  GitHubClient,
  GitHubCollaboratorPermission,
  GitHubCreatedReview,
  GitHubDraftReviewComment,
  GitHubIssueComment,
  GitHubPullRequest,
  GitHubPullRequestFile,
  GitHubReview,
  GitHubReviewComment,
  GitHubReviewThread,
  ListFilesPageParams,
  ListIssueCommentsParams,
  ListReviewCommentsParams,
  ListReviewsPageParams,
  ListReviewThreadsParams,
  RemoveLabelParams,
} from '@mergepilot/github';
import { blobFileText, contentsFileText, directoryFilesOf, fetchReviewThreads, isNotFoundError } from '@mergepilot/github';

export interface OctokitLike {
  /** GraphQL, for review thread state (ADR-0030); absent on test fakes. */
  graphql?(query: string, variables: Record<string, unknown>): Promise<unknown>;
  rest: {
    pulls: {
      listFiles(params: {
        owner: string;
        repo: string;
        pull_number: number;
        page?: number;
        per_page?: number;
      }): Promise<{ data: unknown[] }>;
      get(params: {
        owner: string;
        repo: string;
        pull_number: number;
      }): Promise<{ data: unknown }>;
      listReviews(params: {
        owner: string;
        repo: string;
        pull_number: number;
        page?: number;
        per_page?: number;
      }): Promise<{ data: unknown[] }>;
      listReviewComments?(params: {
        owner: string;
        repo: string;
        pull_number: number;
        page?: number;
        per_page?: number;
      }): Promise<{ data: unknown[] }>;
      createReview(params: {
        owner: string;
        repo: string;
        pull_number: number;
        commit_id?: string;
        body?: string;
        event?: string;
        comments?: GitHubDraftReviewComment[];
      }): Promise<{ data: { id: number } }>;
    };
    repos: {
      getContent(params: {
        owner: string;
        repo: string;
        path: string;
        ref?: string;
      }): Promise<{ data: unknown }>;
      compareCommitsWithBasehead?(params: {
        owner: string;
        repo: string;
        basehead: string;
        page?: number;
        per_page?: number;
      }): Promise<{ data: { status: string; total_commits?: number; merge_base_commit?: { sha?: string }; files?: unknown[] } }>;
      getCollaboratorPermissionLevel?(params: {
        owner: string;
        repo: string;
        username: string;
      }): Promise<{ data: { permission?: string } }>;
    };
    issues?: {
      create?(params: {
        owner: string;
        repo: string;
        title: string;
        body?: string;
      }): Promise<{ data: { id: number; number: number; html_url?: string } }>;
      listComments?(params: {
        owner: string;
        repo: string;
        issue_number: number;
        page?: number;
        per_page?: number;
      }): Promise<{ data: unknown[] }>;
      createComment?(params: {
        owner: string;
        repo: string;
        issue_number: number;
        body: string;
      }): Promise<{ data: { id: number; body?: string } }>;
      addLabels?(params: {
        owner: string;
        repo: string;
        issue_number: number;
        labels: string[];
      }): Promise<{ data: unknown }>;
      removeLabel?(params: {
        owner: string;
        repo: string;
        issue_number: number;
        name: string;
      }): Promise<{ data: unknown }>;
    };
    git?: {
      getBlob?(params: { owner: string; repo: string; file_sha: string }): Promise<{
        data: { content?: string; encoding?: string; size?: number };
      }>;
      getTree?(params: {
        owner: string;
        repo: string;
        tree_sha: string;
        recursive?: string;
      }): Promise<{ data: { tree?: Array<{ path?: string; type?: string }>; truncated?: boolean } }>;
    };
  };
}

/**
 * Adapts an Octokit instance (e.g. from App.getInstallationOctokit) to MergePilot's GitHubClient.
 */
export function wrapOctokit(octokit: OctokitLike): GitHubClient {
  return {
    async listPullRequestFilesPage(params: ListFilesPageParams): Promise<GitHubPullRequestFile[]> {
      const response = await octokit.rest.pulls.listFiles({
        owner: params.owner,
        repo: params.repo,
        pull_number: params.pull_number,
        page: params.page,
        per_page: params.per_page,
      });
      return response.data as GitHubPullRequestFile[];
    },

    async getPullRequest(params: GetPullRequestParams): Promise<GitHubPullRequest> {
      const response = await octokit.rest.pulls.get({
        owner: params.owner,
        repo: params.repo,
        pull_number: params.pull_number,
      });
      return response.data as GitHubPullRequest;
    },

    async listReviewsPage(params: ListReviewsPageParams): Promise<GitHubReview[]> {
      const response = await octokit.rest.pulls.listReviews({
        owner: params.owner,
        repo: params.repo,
        pull_number: params.pull_number,
        ...(params.page !== undefined ? { page: params.page } : {}),
        ...(params.per_page !== undefined ? { per_page: params.per_page } : {}),
      });
      return response.data as GitHubReview[];
    },

    async createReview(params: CreateReviewParams): Promise<GitHubCreatedReview> {
      const response = await octokit.rest.pulls.createReview({
        owner: params.owner,
        repo: params.repo,
        pull_number: params.pull_number,
        commit_id: params.commit_id,
        body: params.body,
        event: params.event,
        ...(params.comments ? { comments: params.comments } : {}),
      });
      return { id: response.data.id };
    },

    async getFileContent(params: GetFileContentParams): Promise<string | null> {
      try {
        const response = await octokit.rest.repos.getContent({
          owner: params.owner,
          repo: params.repo,
          path: params.path,
          ref: params.ref,
        });
        return await contentsFileText(response.data, {
          maxBytes: params.maxBytes,
          readBlob: async (sha) => {
            const blob = await octokit.rest.git?.getBlob?.({ owner: params.owner, repo: params.repo, file_sha: sha });
            return blob ? blobFileText(blob.data) : null;
          },
        });
      } catch (error: unknown) {
        if (isNotFoundError(error)) return null;
        throw error;
      }
    },

    async listDirectoryFiles(params: GetFileContentParams): Promise<string[] | null> {
      try {
        const response = await octokit.rest.repos.getContent({
          owner: params.owner,
          repo: params.repo,
          path: params.path,
          ref: params.ref,
        });
        return directoryFilesOf(response.data);
      } catch (error: unknown) {
        if (isNotFoundError(error)) return null;
        throw error;
      }
    },

    async listTreePaths(params: {
      owner: string;
      repo: string;
      ref: string;
    }): Promise<{ paths: string[]; truncated: boolean } | null> {
      const git = octokit.rest.git;
      if (!git?.getTree) return null;
      try {
        const response = await git.getTree({
          owner: params.owner,
          repo: params.repo,
          tree_sha: params.ref,
          recursive: 'true',
        });
        const tree = Array.isArray(response.data.tree) ? response.data.tree : [];
        // A truncated tree still holds what the API returned; the rest is simply not listed, and
        // the caller says so.
        return {
          paths: tree.flatMap((entry) =>
            entry.type === 'blob' && typeof entry.path === 'string' ? [entry.path] : [],
          ),
          truncated: response.data.truncated === true,
        };
      } catch (error: unknown) {
        if (isNotFoundError(error)) return null;
        throw error;
      }
    },

    async compareCommits(params: CompareCommitsParams): Promise<CompareCommitsResult | null> {
      if (!octokit.rest.repos.compareCommitsWithBasehead) {
        return null;
      }
      try {
        const PAGE_SIZE = 100;
        let page = 1;
        let status: CompareCommitsStatus = 'identical';
        let totalCommits: number | undefined;
        let mergeBaseSha: string | undefined;
        const allFiles: GitHubPullRequestFile[] = [];

        while (true) {
          const response = await octokit.rest.repos.compareCommitsWithBasehead({
            owner: params.owner,
            repo: params.repo,
            basehead: `${params.base}...${params.head}`,
            page,
            per_page: PAGE_SIZE,
          });

          status = response.data.status as CompareCommitsStatus;
          if (response.data.total_commits !== undefined) {
            totalCommits = response.data.total_commits;
          }
          if (page === 1) mergeBaseSha = response.data.merge_base_commit?.sha;
          const pageFiles = (response.data.files ?? []) as GitHubPullRequestFile[];
          allFiles.push(...pageFiles);

          if (pageFiles.length < PAGE_SIZE) {
            break;
          }
          page++;
        }

        return {
          status,
          files: allFiles,
          ...(totalCommits !== undefined ? { totalCommits } : {}),
          ...(mergeBaseSha !== undefined ? { mergeBaseSha } : {}),
        };
      } catch (error: unknown) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'status' in error &&
          (error as { status: unknown }).status === 404
        ) {
          return null;
        }
        throw error;
      }
    },

    async listReviewCommentsPage(params: ListReviewCommentsParams): Promise<GitHubReviewComment[]> {
      if (!octokit.rest.pulls.listReviewComments) return [];
      const response = await octokit.rest.pulls.listReviewComments({
        owner: params.owner,
        repo: params.repo,
        pull_number: params.pull_number,
        ...(params.page !== undefined ? { page: params.page } : {}),
        ...(params.per_page !== undefined ? { per_page: params.per_page } : {}),
      });
      return response.data as GitHubReviewComment[];
    },

    async listReviewThreads(params: ListReviewThreadsParams): Promise<GitHubReviewThread[]> {
      if (!octokit.graphql) throw new Error('graphql is not supported by this Octokit instance');
      return fetchReviewThreads((query, variables) => octokit.graphql!(query, variables), params);
    },

    async listIssueCommentsPage(params: ListIssueCommentsParams): Promise<GitHubIssueComment[]> {
      if (!octokit.rest.issues?.listComments) return [];
      const response = await octokit.rest.issues.listComments({
        owner: params.owner,
        repo: params.repo,
        issue_number: params.issue_number,
        ...(params.page !== undefined ? { page: params.page } : {}),
        ...(params.per_page !== undefined ? { per_page: params.per_page } : {}),
      });
      return response.data as GitHubIssueComment[];
    },

    async createIssueComment(params: CreateIssueCommentParams) {
      if (!octokit.rest.issues?.createComment) {
        throw new Error('issues.createComment is not supported');
      }
      const response = await octokit.rest.issues.createComment({
        owner: params.owner,
        repo: params.repo,
        issue_number: params.issue_number,
        body: params.body,
      });
      return {
        id: response.data.id,
        ...(response.data.body ? { body: response.data.body } : {}),
      };
    },

    async addLabels(params: AddLabelsParams): Promise<void> {
      if (!octokit.rest.issues?.addLabels) return;
      await octokit.rest.issues.addLabels({
        owner: params.owner,
        repo: params.repo,
        issue_number: params.issue_number,
        labels: params.labels,
      });
    },

    async removeLabel(params: RemoveLabelParams): Promise<void> {
      if (!octokit.rest.issues?.removeLabel) return;
      await octokit.rest.issues.removeLabel({
        owner: params.owner,
        repo: params.repo,
        issue_number: params.issue_number,
        name: params.name,
      });
    },

    async getCollaboratorPermission(
      params: GetCollaboratorPermissionParams,
    ): Promise<GitHubCollaboratorPermission> {
      if (!octokit.rest.repos.getCollaboratorPermissionLevel) return { permission: 'none' };
      try {
        const response = await octokit.rest.repos.getCollaboratorPermissionLevel({
          owner: params.owner,
          repo: params.repo,
          username: params.username,
        });
        return { permission: response.data.permission ?? 'none' };
      } catch {
        return { permission: 'none' };
      }
    },

    async createIssue(params: { owner: string; repo: string; title: string; body?: string }) {
      if (!octokit.rest.issues?.create) {
        throw new Error('issues.create is not supported by this Octokit instance');
      }
      const response = await octokit.rest.issues.create({
        owner: params.owner,
        repo: params.repo,
        title: params.title,
        ...(params.body ? { body: params.body } : {}),
      });
      return {
        id: response.data.id,
        number: response.data.number,
        ...(response.data.html_url ? { html_url: response.data.html_url } : {}),
      };
    },
  };
}
