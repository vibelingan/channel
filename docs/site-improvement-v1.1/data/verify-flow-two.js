#!/usr/bin/env node
import fs from 'node:fs';
/* PR #95 评审项 2 二轮 v2 — 多品类/筛选/清除/翻页/详情 双端前后对照
 * BEFORE(线上现站): 家族页交互基线; AFTER(本地构建): 同构流程对照。
 * 关键契约(源自 apps/site/src/islands/shop/CatalogFamilyPage.tsx):
 *  - 筛选 UI 参数名=subcategoryIds(逗号分隔 taxonomy child id), checkbox 运行时由
 *    taxonomy island 渲染(SSG HTML 无 checkbox), 初始默认全选;
 *  - URL 无筛选参数 → 请求不带 subcategoryIds → 全量 460;
 *  - 全部取消 → 客户端短路 0 卡 of 0(不发请求)。
 * 线上实测真值(2026-12-14, 公网 API):
 *  无参=460 | bluetooth=263 | wired=109 | office=84 | 全三选=456(4 款无子类)
 *  → mock 按线上拉取的逐款分配(subcat-map.json)复刻同语义, 零发明。
 * 测试环境: 本地 preview 无后端, /api 由 Playwright 路由 mock 供给;
 *  SSG 家族页烤入的是 build fixture(10 款快照→headphones 9 款), 首屏 of 9
 *  来自样本。目录组件自动刷新后，读取完整列表。
 * 详情图: SSG 详情页 img[data-product-media="image"], complete+naturalWidth>0
 *  才算加载(HTML 有 src 不算), 主图 URL 线上实测 200(249KB/164KB)。
 */
import path from 'node:path';
import { chromium } from '@playwright/test';

const ARCHIVE = process.env.ARCHIVE_DIR || path.join(process.env.HOME, 'v11-audit-archive');
const LIVE = process.env.LIVE_URL || 'https://supplychainsai.com';
const LOCAL = process.env.LOCAL_URL || 'http://localhost:4399';
const DAY = '20261214';
const OUTPUT =
  process.env.OUTPUT_DIR ||
  path.resolve(import.meta.dirname, '../../../output/site-improvement-v1.1');

const rows = JSON.parse(fs.readFileSync(path.join(ARCHIVE, 'products-live.json'), 'utf8'));
const snap = JSON.parse(fs.readFileSync(path.join(ARCHIVE, 'snapshot-samples10.json'), 'utf8'));
const sampleIds = snap.products.map((p) => p.product._id);
const byId = new Map(rows.map((r) => [r._id, r]));
const details = new Map(snap.products.map((p) => [p.product._id, p.detail]));
if (
  snap.purpose !== 'fixture' ||
  snap.siteOrigin !== new URL(LOCAL).origin ||
  new Set(sampleIds).size !== 10 ||
  sampleIds.some((id) => !byId.has(id) || !/^[a-z0-9-]+$/.test(id))
) {
  throw new Error('Expected 10 sample products and a matching local fixture origin');
}
function readViews(suffix) {
  return new Map(
    sampleIds.map((id) => {
      const payload = JSON.parse(
        fs.readFileSync(path.join(ARCHIVE, `${id}-${suffix}.json`), 'utf8'),
      );
      const view = payload.data;
      if (
        !payload.ok ||
        view?._id !== id ||
        !view.revision ||
        view.revision !== details.get(id)?.revision ||
        view.variants?.page !== 1 ||
        view.variants.pageSize !== 50
      )
        throw new Error(`Mismatched sections-media archive: ${id}`);
      return [id, payload];
    }),
  );
}
const views = readViews('view');
const responsiveViews = sampleIds.some((id) =>
  fs.existsSync(path.join(ARCHIVE, `${id}-responsive.json`)),
)
  ? readViews('responsive')
  : new Map();
const subcatMap = JSON.parse(fs.readFileSync(path.join(ARCHIVE, 'subcat-map.json'), 'utf8')); // {childId: [productId]}
const id2cat = new Map();
for (const [cat, ids] of Object.entries(subcatMap)) for (const id of ids) id2cat.set(id, cat);
const taxonomy = {};
for (const fam of ['headphones', 'ai-gadgets']) {
  taxonomy[fam] = fs.readFileSync(path.join(ARCHIVE, `taxonomy-${fam}.json`), 'utf8');
}
const CAT_LABELS = ['Wired Headphones', 'Office Headphones', 'Bluetooth Headphones'];

fs.mkdirSync(OUTPUT, { recursive: true });
const runDir = fs.mkdtempSync(path.join(OUTPUT, 'flow-two-'));
const SNAPDIR = path.join(runDir, 'shots');
console.log('Report directory', runDir);
const results = { pass: [], fail: [], shots: [], live: {}, local: {} };
function ok(name) {
  results.pass.push(name);
  console.log('PASS', name);
}
function bad(name, detail) {
  results.fail.push({ name, detail });
  console.log('FAIL', name, '|', detail);
}
function shot(page, file) {
  fs.mkdirSync(SNAPDIR, { recursive: true });
  const p = path.join(SNAPDIR, file);
  return page.screenshot({ path: p }).then(() => results.shots.push(p));
}
function register(tag, bucket) {
  return (k, v) => {
    bucket[`${tag}.${k}`] = v;
  };
}

async function apiMocks(page) {
  // 将本地图片请求转到线上同路径。route.fetch 的 URL 覆盖必须放在 options 中。
  await page.route('**/api/images/*', async (route) => {
    const url = new URL(route.request().url());
    try {
      const r = await fetch(new URL(`${url.pathname}${url.search}`, LIVE).toString(), {
        signal: AbortSignal.timeout(25_000),
      });
      const buf = Buffer.from(await r.arrayBuffer());
      await route.fulfill({
        status: r.status,
        headers: { 'content-type': r.headers.get('content-type') || 'image/png' },
        body: buf,
      });
    } catch {
      await route.abort();
    }
  });
  await page.route('**/api/catalog-taxonomy?*', (route) => {
    const fam = new URL(route.request().url()).searchParams.get('family');
    const body = taxonomy[fam];
    if (!body)
      return route.fulfill({ status: 400, contentType: 'application/json', body: '{"ok":false}' });
    return route.fulfill({ status: 200, contentType: 'application/json', body });
  });
  await page.route('**/api/products**', async (route) => {
    const url = new URL(route.request().url());
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length === 2) {
      const q = url.searchParams;
      const fam = q.get('productFamily') || undefined;
      const cats = (q.get('subcategoryIds') || '').split(',').filter(Boolean);
      let items = fam ? rows.filter((r) => r.productFamily === fam) : rows;
      if (cats.length) {
        const want = new Set(cats);
        items = items.filter((r) => {
          const c = id2cat.get(r._id);
          return c && want.has(c);
        });
      }
      // 保持公开列表顺序，让两个环境在第二页打开同一款有详情快照的商品。
      const pg = Number(q.get('page') || '1');
      const pageSize = Number(q.get('pageSize') || '12');
      const slice = items.slice((pg - 1) * pageSize, pg * pageSize);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          data: { items: slice, total: items.length, page: pg, pageSize },
        }),
      });
    }
    const id = parts[2];
    if (parts[3] === 'detail') {
      // 只回放实际采集的查询，普通详情不能代替带媒体的分页详情。
      const q = url.searchParams;
      if (q.size) {
        const responsive = q.get('media') === 'responsive-v1';
        const view = (responsive ? responsiveViews : views).get(id);
        if (
          view &&
          q.size === (responsive ? 5 : 4) &&
          q.get('view') === 'sections-media' &&
          q.get('pagination') === 'byte-budget-v1' &&
          q.get('page') === '1' &&
          q.get('pageSize') === '50'
        ) {
          return route.fulfill({ json: view });
        }
        return route.fulfill({
          status: 404,
          json: { ok: false, error: 'Missing matching detail capture' },
        });
      }
      const det = details.get(id);
      return det
        ? route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, data: det }),
          })
        : route.fulfill({ status: 404, contentType: 'application/json', body: '{"ok":false}' });
    }
    const row = byId.get(id);
    return row
      ? route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, data: row }),
        })
      : route.fulfill({ status: 404, contentType: 'application/json', body: '{"ok":false}' });
  });
}

// 等待 taxonomy island 渲染出筛选 checkbox(运行时才出现, SSG 无)
async function waitCheckboxes(page) {
  try {
    await page
      .getByRole('checkbox', { name: 'Bluetooth Headphones', exact: true })
      .first()
      .waitFor({ state: 'visible', timeout: 20000 });
    return true;
  } catch {
    // 手机端可能藏在 disclosure 内
    try {
      await page.locator('[data-mobile-disclosure] > summary').click({ timeout: 5000 });
    } catch {
      /* desktop 无此元素, 忽略 */
    }
    try {
      await page.locator('[data-catalog-disclosure="mobile"] > summary').click({ timeout: 5000 });
    } catch {
      /* 忽略 */
    }
    try {
      await page
        .getByRole('checkbox', { name: 'Bluetooth Headphones', exact: true })
        .first()
        .waitFor({ state: 'visible', timeout: 10000 });
      return true;
    } catch {
      return false;
    }
  }
}

async function waitProgress(page, token, timeout = 20000) {
  return page
    .waitForFunction(
      (t) => (document.querySelector('[data-result-progress]')?.textContent || '').includes(t),
      token,
      { timeout },
    )
    .then(() => true)
    .catch(() => false);
}

/* ---------- 流程(双端共用骨架, LIVE/AFTER 选择器差异参数化) ---------- */
async function flow(tag, vp, mode) {
  const isLive = mode === 'live';
  const ctx = await browser.newContext({ viewport: vp });
  const page = await ctx.newPage();
  if (!isLive) await apiMocks(page);
  const rec = register(tag, isLive ? results.live : results.local);
  const pfx = isLive ? 'BEFORE' : 'AFTER';

  // --- headphones 家族页 ---
  const initial = await page.goto(`${isLive ? LIVE : LOCAL}/headphones/`, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  const cardSel = '[data-product-card]';
  // 同一次导航中，先读未经脚本更新的 HTML，再等目录组件取回完整列表。
  if (!initial?.ok()) throw new Error(`Catalog HTTP ${initial?.status()}`);
  const ssr = await page.evaluate(
    (html) => {
      const template = document.createElement('template');
      template.innerHTML = html;
      return {
        progress: template.content.querySelector('[data-result-progress]')?.textContent?.trim(),
        cards: template.content.querySelectorAll('[data-product-card]').length,
      };
    },
    await initial.text(),
  );
  const total = isLive ? 460 : 9;
  rec('static', ssr);
  if (ssr.cards === (isLive ? 12 : 9) && ssr.progress === `1–${ssr.cards} of ${total} products`)
    ok(`${pfx} ${tag}: 静态目录 ${ssr.progress}`);
  else bad(`${pfx} ${tag}: 静态目录总数应为 ${total}`, JSON.stringify(ssr));
  await waitProgress(page, 'of 460', 25000);
  const list = await page.evaluate(() => ({
    progress: document.querySelector('[data-result-progress]')?.textContent?.trim(),
    ids: Array.from(document.querySelectorAll('[data-product-card]'), (el) =>
      el.getAttribute('data-product-card'),
    ),
  }));
  rec('progress1', list.progress);
  rec('cards1', list.ids.length);
  if (list.ids.length === 12 && list.progress === '1–12 of 460 products')
    ok(`${pfx} ${tag}: 交互目录显示 460 款，第一页 12 款`);
  else bad(`${pfx} ${tag}: 交互目录数量`, JSON.stringify(list));
  if (!isLive) {
    const firstId = list.ids[0];
    const row = byId.get(firstId);
    const first = page.locator(`[data-product-card="${firstId}"]`);
    await first.scrollIntoViewIfNeeded();
    const imgLoaded = await page
      .waitForFunction(
        (sel) => {
          const el = document.querySelector(`${sel} img`);
          return !!el && el.complete && el.naturalWidth > 0;
        },
        `[data-product-card="${firstId}"]`,
        { timeout: 20000 },
      )
      .then(() => true)
      .catch(() => false);
    if (imgLoaded) ok(`${pfx} ${tag}: 首卡主图 naturalWidth>0`);
    else bad(`${pfx} ${tag}: 首卡主图 naturalWidth>0`, firstId);
    const ft = (await first.innerText()).replace(/\s+/g, ' ');
    if (
      (
        await first
          .locator('[data-product-card-price]')
          .innerText({ timeout: 5000 })
          .catch(() => '')
      ).trim()
    )
      ok(`${pfx} ${tag}: 首卡价格元素在位`);
    else bad(`${pfx} ${tag}: 首卡价格元素在位`, 'no price el');
    if (row && String(row.moq ?? '').trim() && new RegExp(`MOQ:?[ ]*${row.moq}\\b`, 'i').test(ft))
      ok(`${pfx} ${tag}: 首卡起订量在位(moq=${row.moq})`);
    else bad(`${pfx} ${tag}: 首卡起订量在位`, `moq=${row?.moq} text=${ft.slice(0, 60)}`);
    const descSnippet = (row?.description || '').replace(/\s+/g, ' ').slice(0, 30);
    if (descSnippet && !ft.includes(descSnippet)) ok(`${pfx} ${tag}: 首卡无描述(A-1 生效)`);
    else bad(`${pfx} ${tag}: 首卡无描述(A-1 生效)`, descSnippet ? 'leak' : 'no desc in source row');
  }

  // --- 筛选: 等 island checkbox, 取消 Wired+Office 只留 Bluetooth → of 263 ---
  if (!(await waitCheckboxes(page))) {
    bad(`${pfx} ${tag}: 筛选 checkbox 渲染(taxonomy island)`, 'not found after 30s');
    await ctx.close();
    return;
  }
  ok(`${pfx} ${tag}: 筛选 checkbox 渲染(taxonomy island)`);
  for (const label of ['Wired Headphones', 'Office Headphones']) {
    await page.getByRole('checkbox', { name: label, exact: true }).first().uncheck();
    if (label === 'Wired Headphones')
      await page
        .locator('[data-result-progress]')
        .filter({ hasText: 'of 347 products' })
        .waitFor({ state: 'visible' });
  }
  const got263 = await waitProgress(page, 'of 263', 25000);
  const progF = (
    (await page
      .locator('[data-result-progress]')
      .innerText()
      .catch(() => '')) || ''
  )
    .replace(/\s+/g, ' ')
    .trim();
  rec('filtered', progF);
  if (got263 && /of 263/.test(progF))
    ok(`${pfx} ${tag}: 筛选(只留 Bluetooth)→ of 263(线上实测真值)`);
  else bad(`${pfx} ${tag}: 筛选(只留 Bluetooth)→ of 263(线上实测真值)`, progF || 'timeout');
  await page
    .locator(cardSel)
    .first()
    .scrollIntoViewIfNeeded()
    .catch(() => {});
  await shot(page, `${mode}-headphones-${tag}-bluetooth.png`);

  // --- 再取消 Bluetooth(全空) → 0 卡 of 0(客户端短路) ---
  await page.getByRole('checkbox', { name: 'Bluetooth Headphones', exact: true }).first().uncheck();
  await waitProgress(page, 'of 0 products', 15000);
  const zeroCards = await page
    .waitForFunction(
      () => document.querySelectorAll('[data-product-card]').length === 0,
      undefined,
      {
        timeout: 15000,
      },
    )
    .then(() => true)
    .catch(() => false);
  const progZ = (
    (await page
      .locator('[data-result-progress]')
      .innerText()
      .catch(() => '')) || ''
  )
    .replace(/\s+/g, ' ')
    .trim();
  rec('allUnchecked', progZ);
  if (zeroCards && /of 0/.test(progZ)) ok(`${pfx} ${tag}: 全部取消 → 0 卡片 + of 0(客户端短路)`);
  else bad(`${pfx} ${tag}: 全部取消 → 0 卡片 + of 0(客户端短路)`, `zero=${zeroCards} "${progZ}"`);
  await shot(page, `${mode}-headphones-${tag}-empty.png`);

  // --- 清除筛选: 重新全选 → of 460(全选被规范化为无过滤请求, 4 款未分配子类也返回; 线上实测) ---
  for (const label of CAT_LABELS) {
    await page.getByRole('checkbox', { name: label, exact: true }).first().check();
    const intermediate =
      label === 'Wired Headphones' ? 109 : label === 'Office Headphones' ? 193 : 460;
    await page
      .locator('[data-result-progress]')
      .filter({ hasText: `of ${intermediate} products` })
      .waitFor({ state: 'visible' });
  }
  const got460 = await waitProgress(page, 'of 460', 25000);
  const progR = (
    (await page
      .locator('[data-result-progress]')
      .innerText()
      .catch(() => '')) || ''
  )
    .replace(/\s+/g, ' ')
    .trim();
  rec('restored', progR);
  await page.locator(cardSel).nth(11).waitFor({ state: 'visible', timeout: 30000 });
  const idsR = await page
    .locator(cardSel)
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-product-card')));
  if (got460 && /of 460/.test(progR) && idsR.length > 0)
    ok(`${pfx} ${tag}: 清除筛选(全选恢复)→ of 460(线上实测真值)`);
  else
    bad(`${pfx} ${tag}: 清除筛选(全选恢复)→ of 460(线上实测真值)`, `${progR} cards=${idsR.length}`);

  // --- 翻页: Page 2 → 集合变化 + 页码进 URL(两种形态都有效: 线上 SSG 真实数据预渲染
  //     /headphones/page/2/ 路径分页页; 本地 fixture 只有 1 页, island 回退 page=2 query) ---
  const page2 = page
    .getByRole('navigation', { name: 'Pagination', exact: true })
    .getByRole('link', { name: 'Page 2', exact: true });
  const href = await page2.getAttribute('href').catch(() => null);
  if (href && (/page=2/.test(href) || /\/page\/2\//.test(href)))
    ok(`${pfx} ${tag}: Page 2 链接 href 含页码(${href.includes('page=2') ? 'query' : '路径'}形态)`);
  else bad(`${pfx} ${tag}: Page 2 链接 href 含页码`, String(href));
  await page2.click();
  await page
    .locator('[data-result-progress]')
    .filter({ hasText: '13–24 of 460 products' })
    .waitFor({ state: 'visible', timeout: 30000 });
  await page.locator(cardSel).nth(11).waitFor({ state: 'visible', timeout: 30000 });
  const ids2 = await page
    .locator(cardSel)
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-product-card')));
  const overlap = ids2.filter((x) => idsR.includes(x));
  const curUrl = new URL(page.url());
  const page2InUrl = curUrl.searchParams.get('page') === '2' || /\/page\/2\//.test(curUrl.pathname);
  rec('cards2', ids2.length);
  if (ids2.length === 12 && overlap.length === 0 && page2InUrl)
    ok(`${pfx} ${tag}: 翻到第 2 页集合全变化(0 交集)+页码进 URL(${ids2.length} 卡)`);
  else
    bad(
      `${pfx} ${tag}: 翻到第 2 页集合全变化(0 交集)+页码进 URL`,
      `n=${ids2.length} overlap=${overlap.length} url=${curUrl.pathname}${curUrl.search}`,
    );
  await page.locator(cardSel).first().scrollIntoViewIfNeeded();
  await shot(page, `${mode}-headphones-${tag}-page2.png`);

  // --- 点击第 2 页卡片 → 详情带渲染品名 ---
  const pickId = '093dd5ef-8c43-4265-a852-ad9a60342f6f';
  if (!ids2.includes(pickId)) throw new Error(`Missing sample on page 2: ${pickId}`);
  const pickRow = byId.get(pickId);
  await page.locator(`[data-product-card="${pickId}"]`).click();
  const heading = page.locator(`[data-product-detail-id="${pickId}"] [data-shared-detail-heading]`);
  const title = await heading.innerText({ timeout: 15000 }).catch(() => '');
  const bodyTxt = await page.locator('body').innerText();
  if (
    pickRow?.name &&
    title.trim() === pickRow.name.replace(/\s+/g, ' ').trim() &&
    (await heading.isVisible())
  )
    ok(`${pfx} ${tag}: 点击第 2 页卡片详情带渲染品名`);
  else bad(`${pfx} ${tag}: 点击第 2 页卡片详情带渲染品名`, pickId);
  if (!/could not be loaded safely/i.test(bodyTxt)) ok(`${pfx} ${tag}: 详情带无加载失败提示`);
  else bad(`${pfx} ${tag}: 详情带无加载失败提示`, 'error banner');
  await shot(page, `${mode}-headphones-${tag}-band.png`);

  // --- 第二家族 ai-gadgets(31 款, 无子类): 翻页 ---
  await page.goto(`${isLive ? LIVE : LOCAL}/ai-gadgets/`, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  await page.locator(cardSel).first().waitFor({ state: 'visible', timeout: 30000 });
  await page.locator(cardSel).nth(11).waitFor({ state: 'visible', timeout: 30000 });
  const ai1 = await page
    .locator(cardSel)
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-product-card')));
  const aiProg = (
    (await page
      .locator('[data-result-progress]')
      .innerText()
      .catch(() => '')) || ''
  )
    .replace(/\s+/g, ' ')
    .trim();
  rec('aiProgress1', aiProg);
  if (/of 31/.test(aiProg)) ok(`${pfx} ${tag}: ai-gadgets 进度 of 31`);
  else bad(`${pfx} ${tag}: ai-gadgets 进度 of 31`, aiProg);
  await page
    .getByRole('navigation', { name: 'Pagination', exact: true })
    .getByRole('link', { name: 'Page 2', exact: true })
    .click();
  await page
    .locator('[data-result-progress]')
    .filter({ hasText: '13–24 of 31 products' })
    .waitFor({ state: 'visible', timeout: 30000 });
  await page.locator(cardSel).nth(11).waitFor({ state: 'visible', timeout: 30000 });
  const ai2 = await page
    .locator(cardSel)
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-product-card')));
  if (ai2.length === 12 && ai2.filter((x) => ai1.includes(x)).length === 0)
    ok(`${pfx} ${tag}: ai-gadgets 第 2 页集合全变化`);
  else bad(`${pfx} ${tag}: ai-gadgets 第 2 页集合全变化`, `n1=${ai1.length} n2=${ai2.length}`);
  await page.locator(cardSel).first().scrollIntoViewIfNeeded();
  await shot(page, `${mode}-ai-gadgets-${tag}-page2.png`);

  // 两个历史失败样本分别验证，不能用另一个成功的商品替代。
  if (!isLive) {
    for (const id of [
      'acc01279-3969-4683-ab68-2f4a13129bdf',
      '0b06c67c-5a8e-42eb-a028-1e0a0dcfcb20',
    ]) {
      const label = `${pfx} ${tag}: ${id.slice(0, 8)} 详情主图可见且能解码`;
      const response = page
        .waitForResponse(
          (r) => {
            const url = new URL(r.url());
            return (
              url.pathname === `/api/products/${id}/detail` &&
              url.searchParams.get('view') === 'sections-media'
            );
          },
          { timeout: 20000 },
        )
        .catch(() => null);
      await page.goto(`${LOCAL}/products/p-${id}/`, {
        waitUntil: 'domcontentloaded',
        timeout: 60000,
      });
      const result = await response;
      const hero = page.locator('[data-gallery-frame] img[data-product-media="image"]').first();
      try {
        if (!result?.ok()) throw new Error(`sections-media ${result?.status() ?? 'timeout'}`);
        const fresh = page.locator(
          `[data-product-detail-id="${id}"][data-product-detail-revision="${views.get(id).data.revision}"]`,
        );
        await fresh.waitFor({ state: 'visible', timeout: 15000 });
        await hero.waitFor({ state: 'visible', timeout: 30000 });
        const width = await hero.evaluate(async (img) => {
          await img.decode();
          return img.complete ? img.naturalWidth : 0;
        });
        if (!width || !(await hero.isVisible())) throw new Error('invalid or hidden image');
        ok(`${label} ${width}px`);
      } catch (error) {
        bad(label, String(error));
      }
      await shot(page, `${mode}-detail-${tag}-${id.slice(0, 8)}.png`);
    }
  }
  await ctx.close();
}

let browser;
(async () => {
  browser = await chromium.launch();
  try {
    for (const [tag, vp] of [
      ['desktop', { width: 1440, height: 900 }],
      ['mobile', { width: 375, height: 812 }],
    ]) {
      await flow(tag, vp, 'live');
      await flow(tag, vp, 'local');
    }
  } finally {
    await browser.close();
  }
  const summary = {
    pass: results.pass.length,
    fail: results.fail.length,
    failures: results.fail,
    shots: results.shots,
    live: results.live,
    local: results.local,
    env: 'AFTER=本地 preview(无后端)+Playwright mock /api(528 款线上真实导出; subcategoryIds 过滤=线上逐款分配实测拉取, 全选456/蓝牙263/无参460); SSG 家族页首屏 of 9=build fixture 环境产物(生产 build 用真实 API); BEFORE=线上现站真实 UI',
  };
  fs.writeFileSync(
    path.join(runDir, `flow-two-result-${DAY}.json`),
    JSON.stringify(summary, null, 1),
  );
  console.log('SUMMARY', JSON.stringify(summary, null, 1));
  process.exit(results.fail.length ? 1 : 0);
})();
