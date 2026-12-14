# 04 — E2E 扩展流程:筛选/清除/翻页/多家族/详情(双端前后对照)

对应评审项 2 首批"待扩展"项:分类筛选勾选、清除筛选、翻第 2 页、多家族、点击详情。
脚本:`data/verify-flow-two.js`(BEFORE=线上现站 live;AFTER=本地构建同构流程)。

## 测试环境(必读)

- 本地 `astro preview`(无后端),`/api/*` 由 Playwright 路由 mock 供给:
  - 列表/详情数据 = 线上真实导出 528 款(`~/v11-audit-archive/products-live.json`);
  - **subcategoryIds 过滤 = 线上逐款分配实测拉取**(2026-12-14 公网 API 分页拉全三类:wired 109 /
    office 84 / bluetooth 263,并集 456;`/tmp` 工作副本,归档在 `~/v11-audit-archive/`),零发明;
  - taxonomy/detail 视图 = 线上公网端点捕获;图片 = 线上直链代理。
- **SSG 家族页首屏 "of 9" 是 build fixture 环境产物**:本地构建用 10 款快照 fixture
  (生产构建走真实 API,首屏为真实总数);交互后即切到 mock 真值。
- 线上真值实测(公开端点,2026-12-14):

| 查询 | total | 语义 |
| --- | --- | --- |
| 无参数(productFamily=headphones) | 460 | 全量,含 4 款未分配子类商品 |
| subcategoryIds=三 id 全选 | 456 | "属于任一所选子类"(4 款无子类被排除) |
| subcategoryIds=headphones-bluetooth | 263 | 单子类 |

## 断言口径修正记录(本轮两处,均为测试预期错、非产品缺陷)

1. **全选数量 of 456 → of 460**:勾选全部子类恢复时,前端把"全选"规范化为
   无过滤请求(`requested.categories === null` 时请求不带 subcategoryIds,
   `CatalogFamilyPage.tsx` navigate 分支),4 款未分配子类的商品也返回。
   线上实测恢复后即 of 460,改前(live)与改后(本地)行为一致,故预期修为 of 460。
2. **Page 2 网址两种形态都有效**:线上(真实数据)SSG 预渲染了路径分页页
   `/headphones/page/2/…`,分页链接用路径形态;本地 fixture 只有 1 页,SSG 不生成
   路径分页页,island 回退 query 形态 `?page=2`。两种形态均验证"翻到第 2 页后
   卡片集合 0 交集 + 页码进 URL"。断言改为双形态兼容。

## 复测结果

**52 项通过 / 2 项保留失败**(2026-12-14 复跑,断言口径修正后)。

四个流程(live desktop/mobile、本地 desktop/mobile)关键通过项,前后对照**数值完全一致**:

- 初始全量 of 460(live)/ SSG of 9(本地,fixture 环境注明);
- 筛选只留 Bluetooth → **of 263**(线上实测真值,双端一致);
- 全部取消 → **0 卡片 + of 0**(客户端短路,不发请求);
- 清除筛选全选恢复 → **of 460**(全选规范化为无过滤,双端一致);
- Page 2 链接与翻页:**live 路径形态 `/headphones/page/2/`,本地 query 形态 `?page=2`**
  (双形态断言),翻页后卡片集合 0 交集 + 页码进 URL;
- 点击第 2 页卡片 → 详情带渲染品名、无加载失败横幅;
- 多家族 ai-gadgets:of 31 + 第 2 页集合全变化;
- 本地首卡四要素:主图 naturalWidth>0、价格、起订量(moq=10)、**无描述(A-1 生效)**。

2 项保留失败=SSG 详情主图断言(desktop/mobile 各一,同因),见下节,移交用户线上补验。

## 已知失败样本(保留原失败断言,移交用户线上补验)

- **断言原文**(不放宽):SSG 详情页 `img[data-product-media="image"]` 需
  `complete && naturalWidth > 0`(HTML 里有 src 不算加载)。
- 样本两款:`p-acc01279-3969-4683-ab68-2f4a13129bdf`、`p-0b06c67c-5a8e-42eb-a028-1e0a0dcfcb20`。
- 本地表现:断言超时(30s);诊断证实页面主图元素不渲染。回放口径已修正:
  归档中只有普通详情捕获(`catalog-product-detail-v1`),**没有** sections-media
  分页视图捕获——旧版脚本把普通详情回放给 `view=sections-media&pagination=byte-budget-v1`
  的分页请求,被客户端校验拒绝;本版改为对该类分页请求忠实 404(不伪造视图数据,
  也不再把普通详情用于分页请求)。归档补齐 sections-media 捕获前,本地仍无法
  验证画廊,属测试环境限制,非本批代码缺陷。
- 历史失败结果保留:2026-12-14 复测 52 过/2 败(败项即本断言,desktop/mobile 各一,
  旧回放口径下跑出),不放宽、不重跑,断言原文如上。
- 交叉证据:两款主图线上直访均 200(249,572 B / 164,817 B,`server: tcbgw`);
  详情页 HTML 含主图相对径,生产加载正常(首批已交叉证明)。
- **移交**:由用户在生产环境补验画廊加载;本地脚本保留该失败断言,复现步骤见下。

## 复现步骤

```bash
# 依赖(全部读自同一个可配置归档目录,默认 ~/v11-audit-archive/,ARCHIVE_DIR 可覆盖):
#   products-live.json(528 款线上导出)、snapshot-samples10.json(10 款样本+普通详情捕获)、
#   subcat-map.json(子类逐款分配)、taxonomy-{headphones,ai-gadgets}.json。
#   环境变量:ARCHIVE_DIR(归档目录)/ LIVE_URL(线上基线,默认 https://supplychainsai.com)
#   / LOCAL_URL(本地预览,默认 http://localhost:4399)。
# 1. 构建(实际传入 10 款快照,与 CI 同配方)与预览:
corepack pnpm --filter @vibelingan-channel/site seo:fixture /tmp/channel-product-seo-fixture.json
SEO_CATALOG_SNAPSHOT=/tmp/channel-product-seo-fixture.json corepack pnpm --filter @vibelingan-channel/site build
corepack pnpm --filter @vibelingan-channel/site exec astro preview --port 4399
# 2. 跑双端对照(live 4 流 + 本地 4 流,约 10 分钟;ESM 脚本,依赖仓库 @playwright/test):
node docs/site-improvement-v1.1/data/verify-flow-two.js
# 3. 结果 JSON 与截图(仓库外):
#   ~/v11-audit-archive/flow-two-result-20261214.json、shots/flow2-20261214/
```

## 截图存档

截图不入仓(AGENTS.md),交付副本在 `~/v11-audit-archive/shots/flow2-20261214/`:
每端 live/local × desktop/mobile 的 筛选后/全空/第 2 页/详情带/ai-gadgets 截图。
