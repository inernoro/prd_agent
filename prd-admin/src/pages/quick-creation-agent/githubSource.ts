import type { GitHubDocument } from './types';

export function sameGitHubFile(a: GitHubDocument | undefined, b: GitHubDocument | undefined) {
  return !!a && !!b && a.owner === b.owner && a.repo === b.repo && a.branch === b.branch && a.path === b.path;
}
