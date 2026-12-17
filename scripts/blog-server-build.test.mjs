import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { selectBlogBuild } from './blog/server-build.mjs';

const sha = 'a'.repeat(40);
const old = '86b14ecd3d4c4c8257bafb81f5adb2cab43cecc3';
const repo = { full_name: 'vibelingan/channel' };
const accepted = {
  id: 42,
  head_sha: sha,
  head_branch: 'test',
  path: '.github/workflows/seo-module-1.yml',
  event: 'workflow_dispatch',
  status: 'completed',
  conclusion: 'success',
  repository: repo,
  head_repository: repo,
};
test('a page build must come from an exact, successful manual test build in the same repository', async () => {
  const select = (run) =>
    selectBlogBuild({
      sha,
      list: async (file) => {
        assert.equal(file, 'seo-module-1.yml');
        return [run];
      },
    });
  assert.equal(await select(accepted), '42');
  for (const wrong of [
    { head_sha: old },
    { head_branch: 'feat/seo-foundation' },
    { event: 'pull_request' },
    { path: '.github/workflows/deploy-test.yml' },
    { conclusion: 'failure' },
    { head_repository: { full_name: 'someone/channel' } },
    { repository: undefined },
    { status: 'in_progress' },
    { event: 'push' },
  ])
    await assert.rejects(select({ ...accepted, ...wrong }), /No verified/);
});

test('only the known running v2 program can contribute assets from the old branch', async () => {
  const select = (commit, running) =>
    selectBlogBuild({
      sha: commit,
      running,
      list: async () => [
        {
          ...accepted,
          head_sha: commit,
          head_branch: 'feat/seo-foundation',
          path: '.github/workflows/seo-blog-server.yml',
          event: 'push',
        },
      ],
    });
  assert.equal(await select(old, true), '42');
  await assert.rejects(select(old, false), /No verified/);
  await assert.rejects(select(sha, true), /No verified/);
});
test('service creation and update are manual test operations. A standalone check builds without cloud secrets', () => {
  const jobs = (name) => parse(readFileSync(`.github/workflows/${name}.yml`, 'utf8')).jobs;
  const entry = jobs('seo-static-canary');
  for (const mode of ['stage', 'update']) {
    const job = entry[`blog_server_${mode}`];
    assert.equal(
      job.if,
      `\${{ github.ref == 'refs/heads/test' && inputs.mode == 'blog-server-${mode}' }}`,
    );
    assert.equal(job.uses, './.github/workflows/seo-blog-server-stage.yml');
  }
  const stage = jobs('seo-blog-server-stage').stage;
  assert.equal(
    stage.if,
    "${{ github.ref == 'refs/heads/test' && github.event_name == 'workflow_dispatch' }}",
  );
  assert.match(
    stage.steps.find((s) => s.id === 'source').with.script,
    /head.data.object.sha !== context.sha/,
  );
  const build = jobs('seo-module-1')['blog-package'];
  assert.equal(build.uses, './.github/workflows/seo-blog-server.yml');
  assert.equal(build.secrets, undefined);
  assert.match(build.if, /workflow_dispatch.*seo-module-1.yml@refs\/heads\/test/);
});
