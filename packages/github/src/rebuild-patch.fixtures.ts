import type { CompareCommitsParams, GitHubClient, GetFileContentParams } from './client.js';

export const OPTS = { owner: 'o', repo: 'r', baseSha: 'base-sha', headSha: 'head-sha' };

/** What the fake comparison answers: a merge base, a null/empty result, a failure, or absent method. */
export type FakeCompare = { mergeBaseSha?: string } | 'fail' | 'null' | 'absent';

/** A client whose contents API answers from a map of `ref:path` to content. */
export function fakeClient(
  contents: Record<string, string>,
  listings: Record<string, string[]> = {},
  compare: FakeCompare = { mergeBaseSha: OPTS.baseSha },
): { client: GitHubClient; reads: string[]; lists: string[]; compares: string[] } {
  const reads: string[] = [];
  const lists: string[] = [];
  const compares: string[] = [];
  const client = {
    async getFileContent({ path, ref }: GetFileContentParams) {
      reads.push(`${ref}:${path}`);
      return contents[`${ref}:${path}`] ?? null;
    },
    async listDirectoryFiles({ path, ref }: GetFileContentParams) {
      lists.push(`${ref}:${path}`);
      return listings[`${ref}:${path}`] ?? null;
    },
    ...(compare !== 'absent'
      ? {
          async compareCommits({ base, head }: CompareCommitsParams) {
            compares.push(`${base}...${head}`);
            if (compare === 'fail') throw new Error('the comparison failed');
            if (compare === 'null') return null;
            return {
              status: 'ahead' as const,
              files: [],
              ...(compare.mergeBaseSha ? { mergeBaseSha: compare.mergeBaseSha } : {}),
            };
          },
        }
      : {}),
  } as unknown as GitHubClient;
  return { client, reads, lists, compares };
}
