# 04 商品目录和详情的桌面与手机对照测试

`data/verify-flow-two.js` 在桌面和手机宽度下分别访问官网（BEFORE）和本地构建（AFTER）。检查范围包括两个品类的列表、耳机筛选与恢复、翻页、打开详情和详情主图。

## 测试数据

本地预览只提供静态文件。Playwright 按请求回放公开接口的数据，图片从官网读取。2026-12-14 的公开列表有 528 款商品，耳机子类中有线 109 款、办公 84 款、蓝牙 263 款。用于生成页面的快照只包含十款，其中九款是耳机。本地原始 HTML 含 9 款，浏览器加载目录组件后会自动刷新为 460 款，无需点击筛选。脚本分别核对原始响应和刷新后的卡片数，避免把两次读取之间发生的刷新误报为失败。

| 查询 | total | 语义 |
| --- | --- | --- |
| 无参数(productFamily=headphones) | 460 | 全量,含 4 款未分配子类商品 |
| subcategoryIds=三 id 全选 | 456 | "属于任一所选子类"(4 款无子类被排除) |
| subcategoryIds=headphones-bluetooth | 263 | 单子类 |

## 修正两项测试预期

1. **全选数量 of 456 → of 460**:勾选全部子类恢复时,前端把"全选"规范化为
   无过滤请求(`requested.categories === null` 时请求不带 subcategoryIds,
   `CatalogFamilyPage.tsx` navigate 分支),4 款未分配子类的商品也返回。
   线上实测恢复后即 of 460,改前(live)与改后(本地)行为一致,故预期修为 of 460。
2. **Page 2 网址两种形态都有效**:线上(真实数据)SSG 预渲染了路径分页页
   `/headphones/page/2/…`,分页链接用路径形态;本地 fixture 只有 1 页,SSG 不生成
   路径分页页,island 回退 query 形态 `?page=2`。两种形态均验证"翻到第 2 页后
   卡片集合 0 交集 + 页码进 URL"。断言改为双形态兼容。

## 小助手的原始复测结果

**52 项通过 / 2 项保留失败**(2026-12-14 复跑,断言口径修正后)。

以下是当时官网和本地的桌面、手机检查结果。两边首屏数量不同，交互后的筛选结果一致。

- 初始全量 of 460(live)/ SSG of 9(本地,fixture 环境注明);
- 筛选只留 Bluetooth → **of 263**(线上实测真值,双端一致);
- 全部取消 → **0 卡片 + of 0**(客户端短路,不发请求);
- 清除筛选全选恢复 → **of 460**(全选规范化为无过滤,双端一致);
- Page 2 链接与翻页:**live 路径形态 `/headphones/page/2/`,本地 query 形态 `?page=2`**
  (双形态断言),翻页后卡片集合 0 交集 + 页码进 URL;
- 点击第 2 页卡片 → 详情带渲染品名、无加载失败横幅;
- 多家族 ai-gadgets:of 31 + 第 2 页集合全变化;
- 本地首卡四要素:主图 naturalWidth>0、价格、起订量(moq=10)、**无描述(A-1 生效)**。

## 详情主图复核

首轮桌面和手机各有一次主图断言失败。HTML 中的图片地址和图片接口的 200 响应都无法证明浏览器显示了主图。早期脚本给 `route.fetch` 传入了字符串，复现实验中请求仍到了本地。后续版本虽然改用 `fetch`，却给所有带媒体的详情请求返回 404。历史失败没有足够的网络记录，无法确认唯一原因。

本轮按商品 ID、版本、视图和页码核对响应。桌面 Chromium 和手机 WebKit 分别打开当时的官网和本地构建，独立检查两款商品。两端均能解码并显示主图，`acc01279` 的原图宽 800 像素，`0b06c67c` 为 1000 像素。此次补验不代表新版已发布。

扩展脚本在两个 Chromium 视口分别检查这两款商品。每款都必须收到带媒体的详情、显示对应版本并成功解码可见主图。第二页按真实列表顺序打开 `093dd5ef`，核对详情区域的商品 ID 和完整品名，避免把列表中的同名文字当成打开成功。复跑结果见 PR #95。

## 复现步骤

使用仓库外同一批只读归档。归档中的文件如下。

- `products-live.json` 是按公开列表分页顺序保存的 528 条商品记录。`subcat-map.json` 按三个子类 ID 保存实际查询返回的商品 ID 数组。`taxonomy-headphones.json` 和 `taxonomy-ai-gadgets.json` 保存分类接口的完整响应。
- `snapshot-samples10.json` 包含 01 文档中十款商品和普通详情。用站点的 `collectProductSnapshot` 从样本取得快照，标为 `fixture`，按预览地址用 `decodeProductSnapshot` 校验。通用的 `seo:fixture` 样例不含这十款商品。
- 每款另存 `<商品ID>-view.json`，内容为公开接口 `/api/products/<商品ID>/detail?page=1&pageSize=50&view=sections-media&pagination=byte-budget-v1` 的完整 JSON 响应。普通详情与分页详情的版本必须相同。图片通过官网读取，运行时需要联网。

从仓库根目录运行。下面以本次复核快照中的本机地址为例。使用其它归档时，让预览地址和端口与快照的 `siteOrigin` 一致。命令只用于本地预览。

```bash
export ARCHIVE_DIR="${ARCHIVE_DIR:-$HOME/v11-audit-archive}"
export LOCAL_URL=http://127.0.0.1:48738
(
  cd apps/site || exit 1
  PUBLIC_AI_API_BASE_URL=https://ai-bff-298020-11-1443560658.sh.run.tcloudbase.com \
  SITE_URL="$LOCAL_URL" SEO_CATALOG_SNAPSHOT="$ARCHIVE_DIR/snapshot-samples10.json" \
    node_modules/.bin/astro build
) && python3 -m http.server 48738 --bind 127.0.0.1 --directory apps/site/dist
```

另开终端，在同一仓库根目录设置相同的 `ARCHIVE_DIR` 和 `LOCAL_URL` 后执行以下命令。默认对照站点为 `https://supplychainsai.com`。脚本按 2026-12-14 的目录校验，复用前先检查商品数量及第二页样本是否变化。每次使用单独的归档副本，以免覆盖历史结果。

```bash
node docs/site-improvement-v1.1/data/verify-flow-two.js
```

结果保存在归档目录下的 `flow-two-result-20261214.json` 和 `shots/flow2-20261214/`，不提交到仓库。
