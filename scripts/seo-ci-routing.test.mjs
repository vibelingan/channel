import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';
const workflow = (name) =>
  parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
test('SEO integration runs the same-SHA reusable CI and full business browsers without deployment secrets', () => {
  const seo = workflow('seo-module-1');
  assert.ok(seo.on.push.branches.includes('feat/seo-foundation'));
  assert.equal(seo.jobs.ci.uses, './.github/workflows/ci.yml');
  assert.equal(seo.jobs.catalog.uses, './.github/workflows/browser-regression.yml');
  assert.ok(Object.hasOwn(workflow('browser-regression').on, 'workflow_call'));
  for (const job of [seo.jobs.ci, seo.jobs.catalog]) {
    assert.equal(job.if, undefined);
    assert.equal(job.secrets, undefined);
    assert.equal(job['continue-on-error'], undefined);
  }
  const suites = workflow('ci').jobs.unit.strategy.matrix.include.map((item) => item.suite);
  assert.deepEqual([...new Set(suites)], ['scripts', 'packages', 'services', 'site']);
  assert.ok(!JSON.stringify(seo.jobs).includes('secrets.'));
});
test('Blog regression exercises real local editor and published HTML without cloud writes', () => {
  const job = workflow('seo-module-1').jobs.blog;
  assert.equal(job.environment, undefined);
  assert.equal(job.if, undefined);
  const commands = job.steps.map((step) => step.run ?? '').join('\n');
  assert.match(commands, /run-catalog-admin-local-e2e.mjs --articles-only/);
  assert.match(commands, /run-blog-public-local-e2e.mjs/);
  assert.doesNotMatch(commands, /--build-only|workflow run|deploy:cloudbase|continue-on-error/);
  assert.ok(job.steps.every((step) => step['continue-on-error'] === undefined));
});
test('rebuilt public pages install their acceptance browser before any cloud write, including program restore', () => {
  const job = workflow('seo-site-delivery').jobs.site;
  const browserIndex = job.steps.findIndex((step) => step.run?.includes('playwright install'));
  const writerIndex = job.steps.findIndex((step) =>
    step.with?.script?.includes('run-site-delivery.ts'),
  );
  assert(browserIndex >= 0 && browserIndex < writerIndex);
  const expression = job.steps[browserIndex].if.slice(3, -2);
  for (const [action, renderer_sha, expected] of [
    ['publish', '', true],
    ['publish', 'a'.repeat(40), true],
    ['restore', 'a'.repeat(40), true],
    ['restore', '', false],
    ['initialize', '', false],
  ]) {
    // These string comparisons and booleans have the same meaning in Actions and JS.
    assert.equal(
      runInNewContext(expression, { inputs: { action, renderer_sha } }, { timeout: 100 }),
      expected,
      `${action} with ${renderer_sha ? 'an archived program' : 'no program'}`,
    );
  }
  assert(job.steps.every((step) => step['continue-on-error'] === undefined));
});
test('manual test site publication preserves only its own checked program before delivery', () => {
  const job = workflow('seo-site-delivery').jobs.site;
  const command = './apps/site/node_modules/.bin/tsx scripts/archive-catalog-renderer.ts';
  const matches = job.steps.filter((step) => step.run === command);
  assert.equal(matches.length, 1);
  const archive = matches[0];
  const before = job.steps.findIndex((step) => step.run?.includes('playwright install'));
  const after = job.steps.findIndex((step) =>
    step.with?.script?.includes('scripts/run-site-delivery.ts'),
  );
  assert(before >= 0 && before < job.steps.indexOf(archive) && job.steps.indexOf(archive) < after);
  assert.equal(archive['continue-on-error'], undefined);
  assert.equal(job.env.SITE_RENDERER_SHA, '${{ inputs.renderer_sha }}');
  assert.deepEqual(Object.keys(archive.env).sort(), [
    'GITHUB_TOKEN',
    'TENCENTCLOUD_SECRETID',
    'TENCENTCLOUD_SECRETKEY',
  ]);
  const sha = 'a'.repeat(40);
  const selected = (inputs = {}, github = {}, recording = '1') =>
    runInNewContext(
      archive.if.slice(3, -2),
      {
        github: { ref: 'refs/heads/test', sha, event_name: 'workflow_dispatch', ...github },
        vars: { CATALOG_SEO_RECORDING: recording },
        inputs: {
          renderer_sha: sha,
          action: 'publish',
          product_source: 'fresh',
          catalog_bootstrap: false,
          article_task_id: '',
          restore_run_id: '',
          fault: 'none',
          ...inputs,
        },
      },
      { timeout: 100 },
    );
  assert.equal(selected(), true);
  for (const other of [
    { renderer_sha: '' },
    { renderer_sha: 'b'.repeat(40) },
    { action: 'restore' },
    { action: 'initialize' },
    { catalog_bootstrap: true },
    { product_source: 'refresh' },
    { product_source: 'accepted' },
    { article_task_id: 'auto' },
    { restore_run_id: 'prior' },
    { fault: 'after-upload' },
  ])
    assert.equal(selected(other), false);
  for (const ref of [
    'refs/heads/feat/seo-foundation',
    'refs/heads/main',
    'refs/heads/feat/example',
  ])
    assert.equal(selected({}, { ref }), false);
  assert.equal(selected({}, { event_name: 'push' }), false);
  assert.equal(selected({}, {}, '0'), false);
});
