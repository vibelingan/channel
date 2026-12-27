import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRelayServer } from './relay-launch.mjs';

for (const role of ['content', 'publisher']) {
  test(`real MCP ${role} tools expose only the fixed role and keep role-specific publication and reject arbitrary workspace or draft publication`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'channel-relay-protocol-'));
    const config = join(root, 'binding.json');
    await writeFile(
      config,
      JSON.stringify({ role, siteId: 'supplychainsai.com', workspaceId: 2 }),
      { mode: 0o600 },
    );
    const server = await createRelayServer(config);
    const client = new Client({ name: 'relay-protocol-acceptance', version: '1' });
    const [one, two] = InMemoryTransport.createLinkedPair();
    await server.connect(one);
    await client.connect(two);
    t.after(async () => {
      await client.close();
      await server.close();
      await rm(root, { recursive: true });
    });
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((x) => x.name).sort(),
      role === 'content'
        ? [
            'channel_blog_attach_images',
            'channel_blog_request_publication',
            'channel_blog_save_draft',
            'channel_blog_set_category',
            'channel_blog_submit_document',
          ]
        : [
            'channel_blog_create_draft',
            'channel_blog_get_import',
            'channel_blog_get_publication',
            'channel_blog_publish_document',
            'channel_blog_set_category',
            'channel_blog_withdraw_document',
          ],
    );
    const name = role === 'content' ? 'channel_blog_submit_document' : 'channel_blog_create_draft';
    for (const arguments_ of [
      { documentId: 201, workspaceId: 1 },
      { documentId: 201, publish: true },
      { documentId: 201, checkImportOnly: true },
      { documentId: 201, intent: 'unknown' },
      { documentId: '201' },
    ]) {
      const result = await client.callTool({ name, arguments: arguments_ });
      assert.equal(result.isError, true);
    }
  });
}

test('combined save returns the real document identity when file handoff fails, so retry only attaches images', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'relay-image-partial-'));
  t.after(() => rm(root, { recursive: true }));
  const binding = join(root, 'binding.json');
  await writeFile(
    binding,
    JSON.stringify({ role: 'content', siteId: 'supplychainsai.com', workspaceId: 2 }),
    { mode: 0o600 },
  );
  await writeFile(
    join(root, 'relay.py'),
    `import pathlib,json
p=pathlib.Path(__file__).with_name('saves');p.write_text(str(int(p.read_text())+1) if p.exists() else '1');print(json.dumps({'ok':True,'documentId':203,'articleId':'article-'+'a'*64,'state':'ready','editUrl':'https://supplychainsai.com/admin/?section=articles&article=article-'+'a'*64}))`,
  );
  await writeFile(join(root, 'image_relay.py'), 'raise SystemExit(1)');
  const server = await createRelayServer(binding);
  const client = new Client({ name: 'partial-image-acceptance', version: '1' });
  const [one, two] = InMemoryTransport.createLinkedPair();
  await server.connect(one);
  await client.connect(two);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const images = [
    {
      filePath: '/registered/image.png',
      alt: 'Existing generated headphones',
      placement: { type: 'start' },
    },
  ];
  const result = await client.callTool({
    name: 'channel_blog_save_draft',
    arguments: {
      article: {
        title: 'Original article',
        slug: 'original-article',
        format: 'markdown',
        body: '## Prepare\n\nExisting text.',
        authorName: 'SupplyChainsAI',
      },
      images,
    },
  });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.documentId, 203);
  assert.equal(result.structuredContent.state, 'images-incomplete');
  assert.match(result.structuredContent.editUrl, /article-/);
  await client.callTool({
    name: 'channel_blog_attach_images',
    arguments: { documentId: 203, images },
  });
  assert.equal(await readFile(join(root, 'saves'), 'utf8'), '1');
});

test('the category tool lists the seven with Chinese names, takes one target and sends only the fixed payload', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'relay-category-'));
  t.after(() => rm(root, { recursive: true }));
  const binding = join(root, 'binding.json');
  await writeFile(
    binding,
    JSON.stringify({ role: 'content', siteId: 'supplychainsai.com', workspaceId: 2 }),
    { mode: 0o600 },
  );
  await writeFile(
    join(root, 'relay.py'),
    `import pathlib,json,sys
p=pathlib.Path(__file__).with_name('calls');data=json.loads(sys.stdin.read())
p.write_text((p.read_text() if p.exists() else '')+json.dumps([sys.argv[1:],data])+'\\n')
print(json.dumps({'articleId':'article-'+'a'*64,'intent':data['intent'],'outcome':'published','message':'ok'}))`,
  );
  const server = await createRelayServer(binding);
  const client = new Client({ name: 'category-acceptance', version: '1' });
  const [one, two] = InMemoryTransport.createLinkedPair();
  await server.connect(one);
  await client.connect(two);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const tool = (await client.listTools()).tools.find((x) => x.name === 'channel_blog_set_category');
  assert.deepEqual(tool.inputSchema.properties.category.enum, [
    'oem-development',
    'private-label',
    'costs-quotes',
    'quality',
    'supply-chain',
    'wholesale',
    'specs-certifications',
  ]);
  for (const name of [
    'oem-development（OEM／一站式开发）',
    'private-label（贴牌与定制）',
    'costs-quotes（成本与报价）',
    'quality（验厂与品质）',
    'supply-chain（供应链观点）',
    'wholesale（批发与选品）',
    'specs-certifications（规格与认证）',
  ])
    assert(tool.description.includes(name), name);
  const instruction = '把这篇归到供应链观点';
  for (const arguments_ of [
    { documentId: 201, articleUrl: 'one-month', category: 'quality', instruction },
    { category: 'quality', instruction },
    { articleUrl: 'https://example.com/blog/a/', category: 'quality', instruction },
    { articleUrl: 'https://supplychainsai.com/blog/Bad Slug/', category: 'quality', instruction },
    { documentId: 201, category: 'unclassified', instruction },
    { documentId: 201, category: 'quality' },
  ]) {
    const result = await client.callTool({
      name: 'channel_blog_set_category',
      arguments: arguments_,
    });
    assert.equal(result.isError, true, JSON.stringify(arguments_));
  }
  const byUrl = {
    articleUrl: 'https://supplychainsai.com/blog/one-month-from-invisible-to-google-one/',
    category: 'supply-chain',
    instruction,
  };
  for (const arguments_ of [
    byUrl,
    byUrl,
    { documentId: 201, category: 'quality', instruction, requestRef: 'wecom:9' },
  ]) {
    const result = await client.callTool({
      name: 'channel_blog_set_category',
      arguments: arguments_,
    });
    assert.equal(result.isError, undefined);
  }
  const calls = (await readFile(join(root, 'calls'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(calls[0][0], ['--config', binding, '--operation', 'category']);
  assert.deepEqual(calls[0][1].slug, 'one-month-from-invisible-to-google-one');
  assert.equal(calls[0][1].intent, 'supply-chain');
  assert.equal(calls[0][1].approval.instruction, instruction);
  assert.match(calls[0][1].approval.messageRef, /^task:[a-f0-9]{64}$/);
  // A retry of the same instruction carries the same request reference.
  assert.deepEqual(calls[1], calls[0]);
  assert.deepEqual(calls[2][1], {
    documentId: 201,
    intent: 'quality',
    approval: { instruction, messageRef: 'wecom:9' },
  });
});

test('channel_blog_save_draft accepts any non-empty authorName and rejects blank', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'channel-relay-author-'));
  const config = join(root, 'binding.json');
  await writeFile(
    config,
    JSON.stringify({ role: 'content', siteId: 'supplychainsai.com', workspaceId: 2 }),
    { mode: 0o600 },
  );
  await writeFile(
    join(root, 'relay.py'),
    `import json; print(json.dumps({'ok':True,'documentId':99,'articleId':'article-'+'a'*64,'state':'ready','editUrl':'https://supplychainsai.com/admin/?section=articles&article=article-'+'a'*64}))`,
  );
  const server = await createRelayServer(config);
  const client = new Client({ name: 'relay-author-acceptance', version: '1' });
  const [one, two] = InMemoryTransport.createLinkedPair();
  await server.connect(one);
  await client.connect(two);
  t.after(async () => {
    await client.close();
    await server.close();
    await rm(root, { recursive: true });
  });
  for (const authorName of ['Diversity Innovations Limited', 'Editorial Team']) {
    const ok = await client.callTool({
      name: 'channel_blog_save_draft',
      arguments: {
        article: {
          title: 'Author test',
          slug: 'author-test',
          format: 'markdown',
          body: '## Body\n\nText.',
          authorName,
        },
      },
    });
    assert.equal(ok.isError, undefined, authorName);
  }
  const blank = await client.callTool({
    name: 'channel_blog_save_draft',
    arguments: {
      article: {
        title: 'Author test',
        slug: 'author-test',
        format: 'markdown',
        body: '## Body\n\nText.',
        authorName: '   ',
      },
    },
  });
  assert.equal(blank.isError, true);
});
