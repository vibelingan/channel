import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { draftInput } from './input.mjs';
for (const role of ['content', 'publisher']) {
  test(`standalone ${role} MCP bundle runs without source dependencies or website credentials`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'relay-standalone-'));
    const program = join(root, 'relay.mjs');
    const binding = join(root, 'binding.json');
    await copyFile(resolve('output/hermes-blog-bundle/channel-blog-relay.mjs'), program);
    await writeFile(
      binding,
      JSON.stringify({ role, siteId: 'supplychainsai.com', workspaceId: 2 }),
      { mode: 0o600 },
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [program],
      cwd: root,
      stderr: 'pipe',
      env: { CHANNEL_BLOG_RELAY_FILE: binding },
    });
    transport.stderr?.resume();
    const client = new Client({ name: 'relay-bundle-acceptance', version: '1' });
    t.after(async () => {
      await client.close();
      await rm(root, { recursive: true });
    });
    await client.connect(transport, { timeout: 10000 });
    const { tools } = await client.listTools();
    if (role === 'content') {
      const save = tools.find((tool) => tool.name === 'channel_blog_save_draft');
      const article = save.inputSchema.properties.article;
      assert.deepEqual(article.properties.intent.enum, draftInput.shape.intent.unwrap().options);
      assert.match(article.properties.intent.description, /验厂与品质/);
      assert(!article.required.includes('intent'));
      assert.match(article.properties.intent.description, /新文章必须选一个/);
    }
    const submit = tools.find(
      (tool) =>
        tool.name ===
        (role === 'content' ? 'channel_blog_submit_document' : 'channel_blog_create_draft'),
    );
    assert.deepEqual(
      submit.inputSchema.properties.intent.enum,
      draftInput.shape.intent.unwrap().options,
    );
    assert.deepEqual(submit.inputSchema.required, ['documentId']);
    assert.deepEqual(Object.keys(submit.inputSchema.properties).sort(), ['documentId', 'intent']);
    const category = tools.find((tool) => tool.name === 'channel_blog_set_category');
    assert.deepEqual(
      category.inputSchema.properties.category.enum,
      draftInput.shape.intent.unwrap().options,
    );
    for (const name of [
      'OEM／一站式开发',
      '贴牌与定制',
      '成本与报价',
      '验厂与品质',
      '供应链观点',
      '批发与选品',
      '规格与认证',
    ])
      assert(category.description.includes(name), name);
    const names = tools.map((x) => x.name).sort();
    assert.deepEqual(
      names,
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
  });
}
