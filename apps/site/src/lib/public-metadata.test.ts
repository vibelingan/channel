import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from '@astrojs/compiler';
import type { Node as AstroNode, ComponentNode } from '@astrojs/compiler/types';
import ts from 'typescript';
import { parseDocument } from 'yaml';
import { includeInSitemap, isSitemapPathIncluded } from '../../astro.config.ts';
import type { CatalogFamilyContent } from '../i18n/catalog.ts';
import { categoryPageIdentity } from './seo/category-page-metadata.ts';
import { publicWatchVideos, watchPageDescriptor, watchVideoPath } from './seo/video-record.ts';

const read = (relativePath: string) =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');

const noindexTopLevelPages = new Set([
  '404.astro',
  'account.astro',
  'admin.astro',
  'login.astro',
  'oem_submit_result.astro',
  'register.astro',
  'reset.astro',
]);

const parseFrontmatter = (relativePath: string) => {
  const source = read(relativePath);
  const frontmatterSource = source.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(frontmatterSource, `${relativePath} has YAML frontmatter`);
  const document = parseDocument(frontmatterSource[1], { uniqueKeys: true });
  assert.deepEqual(document.errors, []);
  return document.toJS() as {
    brand?: { name: string };
    meta?: { title: string; description: string };
    hub?: { seoTitle: string; seoDescription: string };
    families?: CatalogFamilyContent[];
  };
};

const evaluateMetadataValue = (
  initializer: ts.Expression,
  brandName: string,
  variableName: string,
) => {
  if (ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer)) {
    return initializer.text;
  }
  assert.ok(ts.isTemplateExpression(initializer), `${variableName} must be a string literal`);

  let value = initializer.head.text;
  for (const span of initializer.templateSpans) {
    assert.ok(
      ts.isPropertyAccessExpression(span.expression) &&
        ts.isIdentifier(span.expression.expression) &&
        span.expression.expression.text === 'brand' &&
        span.expression.name.text === 'name',
      `${variableName} only supports the brand.name interpolation`,
    );
    value += brandName + span.literal.text;
  }
  return value;
};

const extractPageMetadata = (relativePath: string, brandName: string) => {
  const source = read(relativePath);
  const scriptSource = source.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
  assert.ok(scriptSource, `${relativePath} has an Astro frontmatter script`);
  const script = ts.createSourceFile(relativePath, scriptSource, ts.ScriptTarget.Latest, true);
  const values = new Map<string, string>();

  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      (node.name.text === 'seoTitle' || node.name.text === 'seoDescription') &&
      node.initializer
    ) {
      values.set(
        node.name.text,
        evaluateMetadataValue(node.initializer, brandName, node.name.text),
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(script);

  const title = values.get('seoTitle');
  const description = values.get('seoDescription');
  assert.ok(title, `${relativePath} defines seoTitle`);
  assert.ok(description, `${relativePath} defines seoDescription`);
  return { title, description };
};

const assertLayoutBindings = async (
  relativePath: string,
  expected: { title: string; description: string },
  layout = 'BaseLayout',
) => {
  const { ast, diagnostics } = await parse(read(relativePath));
  assert.deepEqual(diagnostics, []);
  const layouts: ComponentNode[] = [];
  const visit = (node: AstroNode) => {
    if (node.type === 'component' && node.name === layout) layouts.push(node);
    if ('children' in node) {
      for (const child of node.children) visit(child);
    }
  };
  visit(ast);
  assert.equal(layouts.length, 1, `${relativePath} renders one ${layout}`);
  assert.ok(
    layouts[0].attributes.every((attribute) => attribute.kind !== 'spread'),
    `${relativePath} ${layout} does not allow attribute spreads`,
  );
  const attributes = new Map(
    layouts[0].attributes.map((attribute) => [
      attribute.name,
      { kind: attribute.kind, value: attribute.value },
    ]),
  );
  assert.deepEqual(attributes.get('title'), { kind: 'expression', value: expected.title });
  assert.deepEqual(attributes.get('description'), {
    kind: 'expression',
    value: expected.description,
  });
};

const routablePageFiles = (relativeDirectory = '../pages', prefix = ''): string[] => {
  const directory = fileURLToPath(new URL(relativeDirectory, import.meta.url));
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const relativePath = `${prefix}${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name.startsWith('_')) return [];
      return routablePageFiles(`${relativeDirectory}/${entry.name}`, `${relativePath}/`);
    }
    return entry.name.endsWith('.astro') && !entry.name.startsWith('_') ? [relativePath] : [];
  });
};

test('public pages keep dedicated SEO metadata within review limits', async () => {
  const routablePublicPages = routablePageFiles()
    .filter((fileName) => !noindexTopLevelPages.has(fileName))
    .sort();

  const site = parseFrontmatter('../i18n/content/en-US.md');
  const oem = parseFrontmatter('../i18n/content/oem/en-US.md');
  const portfolio = parseFrontmatter('../i18n/content/portfolio/en-US.md');
  const catalog = parseFrontmatter('../i18n/content/catalog/en-US.md');
  assert.ok(site.brand);
  assert.ok(oem.meta);
  assert.ok(portfolio.meta);
  assert.ok(catalog.hub);
  assert.ok(catalog.families);
  assert.ok(oem.meta.title.trim());
  assert.ok(oem.meta.description.trim());
  assert.ok(portfolio.meta.title.trim());
  assert.ok(portfolio.meta.description.trim());
  const brandName = site.brand.name;
  const familyMetadata = new Map(catalog.families.map((family) => [family.key, family]));
  const headphones = familyMetadata.get('headphones');
  const aiGadgets = familyMetadata.get('ai-gadgets');
  const toys = familyMetadata.get('toys');
  const misc = familyMetadata.get('misc');
  assert.ok(headphones);
  assert.ok(aiGadgets);
  assert.ok(toys);
  assert.ok(misc);

  const metadata = [
    {
      name: 'home',
      ...extractPageMetadata('../pages/index.astro', brandName),
    },
    {
      name: 'oem',
      title: `${oem.meta.title} — ${brandName}`,
      description: oem.meta.description,
    },
    {
      name: 'portfolio',
      title: `${portfolio.meta.title} — ${brandName}`,
      description: portfolio.meta.description,
    },
    {
      name: 'headphones',
      title: `${headphones.seoTitle} | ${brandName}`,
      description: headphones.seoDescription,
    },
    {
      name: 'electronics-toys',
      title: `${catalog.hub.seoTitle} | ${brandName}`,
      description: catalog.hub.seoDescription,
    },
    {
      name: 'ai-gadgets',
      title: `${aiGadgets.seoTitle} | ${brandName}`,
      description: aiGadgets.seoDescription,
    },
    {
      name: 'toys',
      title: `${toys.seoTitle} | ${brandName}`,
      description: toys.seoDescription,
    },
    {
      name: 'misc',
      title: `${misc.seoTitle} | ${brandName}`,
      description: misc.seoDescription,
    },
    {
      name: 'products/item',
      ...extractPageMetadata('../pages/products/item.astro', brandName),
    },
    {
      name: 'privacy',
      ...extractPageMetadata('../pages/privacy.astro', brandName),
    },
  ];

  assert.deepEqual(
    [
      ...metadata.map(({ name }) => `${name === 'home' ? 'index' : name}.astro`),
      'products/[publicKey].astro',
      'blog/[...slug].astro',
      '[family]/page/[page].astro',
      'videos/[slug].astro',
    ].sort(),
    routablePublicPages,
    'every discovered public route has audited metadata',
  );

  for (const { name, title, description } of metadata) {
    assert.ok(title.length <= 60, `${name} title is ${title.length} characters`);
    assert.ok(description.length <= 160, `${name} description is ${description.length} characters`);
  }

  assert.equal(new Set(metadata.map(({ title }) => title)).size, metadata.length);
  assert.equal(new Set(metadata.map(({ description }) => description)).size, metadata.length);

  await Promise.all([
    assertLayoutBindings('../pages/index.astro', {
      title: 'seoTitle',
      description: 'seoDescription',
    }),
    assertLayoutBindings(
      '../pages/headphones.astro',
      { title: 'seoTitle', description: 'seoDescription' },
      'DocumentLayout',
    ),
    assertLayoutBindings('../pages/electronics-toys.astro', {
      title: 'seoTitle',
      description: 'seoDescription',
    }),
    assertLayoutBindings(
      '../pages/ai-gadgets.astro',
      { title: 'seoTitle', description: 'seoDescription' },
      'DocumentLayout',
    ),
    assertLayoutBindings('../pages/toys.astro', {
      title: 'seoTitle',
      description: 'seoDescription',
    }),
    assertLayoutBindings('../pages/misc.astro', {
      title: 'seoTitle',
      description: 'seoDescription',
    }),
    assertLayoutBindings('../pages/products/item.astro', {
      title: 'seoTitle',
      description: 'seoDescription',
    }),
    assertLayoutBindings('../pages/privacy.astro', {
      title: 'seoTitle',
      description: 'seoDescription',
    }),
    assertLayoutBindings(
      '../pages/oem.astro',
      { title: '`${meta.title} — ${brand.name}`', description: 'meta.description' },
      'DocumentLayout',
    ),
    assertLayoutBindings(
      '../pages/portfolio.astro',
      { title: '`${meta.title} — ${brand.name}`', description: 'meta.description' },
      'DocumentLayout',
    ),
  ]);
});

test('category pagination binds its audited descriptor and keeps unique concise metadata', async () => {
  const { ast, diagnostics } = await parse(read('../pages/[family]/page/[page].astro'));
  assert.deepEqual(diagnostics, []);
  const layouts: ComponentNode[] = [];
  const visit = (node: AstroNode) => {
    if (node.type === 'component' && node.name === 'DocumentLayout') layouts.push(node);
    if ('children' in node) for (const child of node.children) visit(child);
  };
  visit(ast);
  assert.equal(layouts.length, 1);
  assert.deepEqual(
    layouts[0].attributes.map(({ name, kind, value }) => ({ name, kind, value })),
    [{ name: 'page', kind: 'expression', value: 'page' }],
  );
  const site = parseFrontmatter('../i18n/content/en-US.md');
  assert.ok(site.brand);
  const titles = new Set<string>();
  const descriptions = new Set<string>();
  const catalog = parseFrontmatter('../i18n/content/catalog/en-US.md');
  assert.ok(catalog.families);
  for (const family of catalog.families) {
    for (const number of [2, 3, 99]) {
      const path = `${family.href}page/${number}/`;
      const { page } = categoryPageIdentity(
        family,
        {
          page: number,
          pageCount: 99,
          path,
          revision: 'a'.repeat(64),
        },
        site.brand.name,
        'https://example.test',
      );
      assert.equal(page.canonicalPath, path);
      assert.ok(page.title.length <= 60, `${path} title is ${page.title.length} characters`);
      assert.ok(
        page.description.length <= 160,
        `${path} description is ${page.description.length} characters`,
      );
      assert.ok(!titles.has(page.title));
      assert.ok(!descriptions.has(page.description));
      titles.add(page.title);
      descriptions.add(page.description);
    }
  }
});

test('watch pages bind their audited descriptor and keep unique concise metadata', async () => {
  const source = read('../pages/videos/[slug].astro');
  const { ast, diagnostics } = await parse(source);
  assert.deepEqual(diagnostics, []);
  const layouts: ComponentNode[] = [];
  const visit = (node: AstroNode) => {
    if (node.type === 'component' && node.name === 'DocumentLayout') layouts.push(node);
    if ('children' in node) for (const child of node.children) visit(child);
  };
  visit(ast);
  assert.equal(layouts.length, 1);
  const binding = layouts[0]?.attributes.find(({ name }) => name === 'page');
  assert.ok(binding);
  assert.equal(binding.kind, 'expression');
  assert.equal(binding.value, 'page');
  assert.ok(layouts[0]?.attributes.every(({ kind }) => kind !== 'spread'));
  assert.match(
    source,
    /const page = watchPageDescriptor\(video, origin, brand\.name, blogServer\);/,
  );
  const site = parseFrontmatter('../i18n/content/en-US.md');
  assert.ok(site.brand);
  const titles = new Set<string>();
  for (const video of publicWatchVideos()) {
    const page = watchPageDescriptor(video, 'https://example.test', site.brand.name);
    assert.equal(page.canonicalPath, watchVideoPath(video));
    assert.ok(
      page.title.length <= 60,
      `${page.canonicalPath} title is ${page.title.length} characters`,
    );
    assert.ok(page.description.length <= 160);
    assert.equal(titles.has(page.title), false);
    titles.add(page.title);
  }
});

test('standard product route binds the validated public page descriptor to the document layout', async () => {
  const source = read('../pages/products/[publicKey].astro');
  assert.match(source, /import DocumentLayout from '..\/..\/layouts\/DocumentLayout\.astro';/);
  const { ast, diagnostics } = await parse(source);
  assert.deepEqual(diagnostics, []);
  const layouts: ComponentNode[] = [];
  const visit = (node: AstroNode) => {
    if (node.type === 'component' && node.name === 'DocumentLayout') layouts.push(node);
    if ('children' in node) for (const child of node.children) visit(child);
  };
  visit(ast);
  assert.equal(layouts.length, 1);
  assert.deepEqual(
    layouts[0]?.attributes.map(({ name, kind, value }) => ({ name, kind, value })),
    [
      { name: 'page', kind: 'expression', value: 'page' },
      { name: 'socialImage', kind: 'expression', value: 'socialImage' },
    ],
  );
});

test('Shared Blog view binds its validated public descriptor and language to BaseLayout', async () => {
  const { ast, diagnostics } = await parse(read('../components/BlogView.astro'));
  assert.deepEqual(diagnostics, []);
  const layouts: ComponentNode[] = [];
  const visit = (node: AstroNode) => {
    if (node.type === 'component' && node.name === 'BaseLayout') layouts.push(node);
    if ('children' in node) for (const child of node.children) visit(child);
  };
  visit(ast);
  assert.equal(layouts.length, 1);
  assert.deepEqual(
    layouts[0]?.attributes.map(({ name, kind, value }) => ({ name, kind, value })),
    [
      { name: 'page', kind: 'expression', value: 'page' },
      { name: 'lang', kind: 'quoted', value: 'en' },
    ],
  );
});

test('sitemap follows published catalog content and excludes private routes', () => {
  for (const path of ['/electronics-toys/', '/headphones/', '/ai-gadgets/', '/toys/', '/misc/']) {
    assert.equal(includeInSitemap(`https://example.test${path}`), true, path);
  }
  for (const path of [
    '/404.html',
    '/404/',
    '/admin/',
    '/login/',
    '/register/',
    '/products/item/',
    '/success-stories/',
    '/__blog-dummy/',
    '/__blog-dummy/article/',
  ]) {
    assert.equal(includeInSitemap(`https://example.test${path}`), false, path);
  }
  assert.equal(
    isSitemapPathIncluded('/misc', new Set(['/headphones', '/ai-gadgets', '/toys'])),
    false,
    'known family absent from published catalog content is excluded',
  );
});

test('dynamic SKU shell stays noindex-follow until product metadata is server-rendered', () => {
  const source = read('../pages/products/item.astro');
  assert.match(source, /robots="noindex,follow"/);
  assert.doesNotMatch(source, /schemaNodes|['"]@type['"]\s*:\s*['"](?:Product|Offer)['"]/);
});
