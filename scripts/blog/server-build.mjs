// Only the program already serving production at the migration may use a legacy build.
// It supplies old browser assets during the transition, never the candidate program.
export const BLOG_BUILD_REF = 'refs/heads/test';
const migrationSha = '86b14ecd3d4c4c8257bafb81f5adb2cab43cecc3';
const repository = 'vibelingan/channel';

export async function selectBlogBuild({ sha, running = false, list }) {
  if (!/^[a-f0-9]{40}$/.test(sha ?? '')) throw Error('Exact Blog commit required');
  const legacy = running && sha === migrationSha;
  const workflow = legacy ? 'seo-blog-server.yml' : 'seo-module-1.yml';
  const runs = await list(workflow);
  const run = runs.find(
    (r) =>
      r.head_sha === sha &&
      r.head_branch === (legacy ? 'feat/seo-foundation' : BLOG_BUILD_REF.slice(11)) &&
      r.path === `.github/workflows/${workflow}` &&
      r.event === (legacy ? 'push' : 'workflow_dispatch') &&
      r.status === 'completed' &&
      r.conclusion === 'success' &&
      r.repository?.full_name === repository &&
      r.head_repository?.full_name === repository,
  );
  if (!run || !Number.isSafeInteger(run.id) || run.id < 1)
    throw Error(`No verified Blog HTTP package for ${sha}. Run seo-module-1 on test first.`);
  return String(run.id);
}
