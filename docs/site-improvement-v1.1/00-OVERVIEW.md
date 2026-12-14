# SupplyChainsAI 网站改善 V1.1 — 首批执行(分支 feat/site-improvement-20261214)

依据:《SupplyChainsAI 网站改善与验收方案》V1.1 最终版(2026-12-14)。
分支基点:`origin/main` @ `7085db46`(建分支时 ls-remote 实时核实为远端 tip)。

## 本批范围与排除

| 项 | 状态 |
|---|---|
| A-1 列表卡片只留名称/主图/价格/起订量 | ✅ 代码已改(见下) |
| A-1 商品文案逐款核对+清洗包 | ✅ 528 款全量重生成,164 款标记复核/待核 |
| A-2 品牌与兼容性全站核对 | ✅ 站内源码零兼容声明;数据侧 8 款已处理并标记(af1b6ac4 评审复算后补复数变体 87b9b584) |
| A-3 询盘全流程实测 | ⛔ 原负责人处理,本批不重复 |
| B-1 AI 说明核实 | ✅ 现状已核实(免责声明在位),15/60 天**待甲方**见 02 文档 |
| B-2 网站地图入口 | ⛔ SEO 团队处理,本批不重复 |
| B-3 宣传数据核实 | ✅ 两套数字的**原文出处已核实**(02 文档);**实际归属未获甲方确认,标待核** |
| C-1/C-2/C-3 | 📋 试行方案已提(03 文档),未实施 |

## 代码改动清单(前后对照)

### 1. `apps/site/src/islands/shop/HeadphonesProductCard.tsx`(耳机目录卡片)

改前:卡片渲染 name + modName + **description(两行截断)** + MOQ + 价格 + 查看详情。
问题:阿里模板描述("Hot Sale..."促销/供应商简介)直接漏进列表。
改后:卡片只渲染 name + modName + 主图 + MOQ + 价格 + 查看详情,description 移除。
对照截图(按 AGENTS.md 留在仓库外):调整前(现站)与调整后(本地渲染)双端全量存本机持久档案
`~/v11-audit-archive/shots/`(before 22 张 + after 首批评量 6 张;本批评审后的双端前后对照
截图同存该档案,文件名含日期与页面,复验步骤见下文 §可复现步骤)。

### 2. `apps/site/src/islands/shop/CatalogFamilyGrid.tsx`(ai-gadgets/toys/misc 目录卡片)

同上规则移除卡片 description。`FeaturedProductCard`(首页精选)本就无描述,未动。
`ProductCard` 仅用于未构建的 `_overstock` 私有页,未动。

### 3. `apps/site/src/islands/shop/category-bootstrap.test.ts`(测试同步)

断言由"卡片渲染描述"改为"卡片**不**渲染描述"(A-1 验收口径入测试)。

## A-1 数据侧文案包(交付物,待应用)

**PR #95 评审后修订重生成**(撤统一承诺+残留清零+缺据逐款标待核);af1b6ac4 评审复算后二轮修正:87b9b584 复数 "Iphones" 漏检(单数词边界不命中复数、剥离曾残留单个 s),检测/剥离/自检三处补 `phones?` 复数形态,回归测试 16→20 用例;复算口径 8 款 iPhone 变体全标待核,全量重生成 diff 仅此 1 款 2 字段变化:

- 全量 528 款交付副本(仓库外):`~/v11-audit-archive/a1-copy-pack.csv`(id/url/名称前后/描述前后/复核标记);
- 统计:名称修正 161 / 描述清洗 453 / 复核标记 164(A-2 iPhone 移除 8、定制能力缺逐款资料 117、R&D 模板需重写 32、原描述为空 4、规格块缺失 7)/ 清洗后空描述 11(全部带补写标记);
- **撤回统一新增的"印标/包装/颜色材料定制"承诺**(原 337 款缺逐款依据):定制表述仅按清洗后源文自身证据保留,无证据的 117 款逐款标待核(02 文档 A-1-4);
- 残留清零(Wirelesss / Hot selling 变体 / Hot sale / 阿里引流语(WHY US/FAQ/contact us/官网链接/en.alibaba.com) / iPhone / avaliable / Blue tooth 变体 / 4,000m² / ♥ / Company Introduction / 统一定制块,共 11 类自检全 0);
- 清洗规则保留:剥供应商简介与营销块、修正拼写与促销名前缀;A-2 移除无依据的 iPhone 兼容表述;标准区块仅保留非承诺口径的"Lead Time & Ordering"(confirm 措辞,不造数字);
- 抽查样本:`01-A1-SAMPLES.md`(10 款覆盖全部规则);
- E2E 扩展流程复测:`04-E2E-FLOW-TWO.md`(筛选/翻页/多家族/详情,双端前后对照);
- 应用路径:**待甲方确认**(见 02 文档"文案包写入路径与阿里同步覆盖风险")。

### 可复现步骤(AGENTS.md:批量导出留仓库外+交付副本+可复现)

```bash
# 数据源: 现站全量商品导出(2026-12-14, 528 款)
# ~/v11-audit-archive/products-live.json (字段含 images/moq/priceSummary)
# 1. 重生成 + 11 类残留自检(退出码非 0 即有残留)
python3 docs/site-improvement-v1.1/data/gen-a1-pack.py \
  ~/v11-audit-archive/products-live.json ~/v11-audit-archive --verify
# 2. 规则回归测试(20 用例,含 iPhone 复数回归:防残留单个 s、防误删 HIFI Phone)
python3 docs/site-improvement-v1.1/data/test_a1_pack_rules.py
```

产物与数据源均在 `~/v11-audit-archive/`,不入仓(首批曾入仓的 CSV/URL 清单/截图本批已按 AGENTS.md 移出,git 历史保留)。

## 测试状态(本批评审修订复测)

- 受影响单元测试(6 文件):69/69 通过;
- 全量 site 套件:1555 项,9 项失败已定性为本机缺 webkit 浏览器二进制的环境问题
  (admin 系双引擎循环测试,chromium 侧全过;复跑复现,CI 有 webkit 以 CI 为准);
- 根级脚本套件(deploy-smoke,1942 项):**1942/1942 全绿**——含 cc048378 同步的
  release-drill-journal 时钟修正(原 CI 报 ARTIFACT_EXPIRED 的两项)复测通过;
  本机另查出 cloudbase-function-code-upload 32 项因缺 `zip` 二进制失败,装 zip 后全绿(纯环境项);
- 生成器回归测试:20/20 通过(含 4 项 af1b6ac4 复算回归:iPhone 复数移除无残留 s、
  HIFI Phones 防误删、描述复数兼容移除、自检逮住复数残留);文案包 11 类残留自检全 0;
- 双端 e2e 一条流(评审项 2 首步,已跑通):现站 live 卡片(改前带描述) vs 本地构建卡片(改后)同款对照,
  **23 项断言通过、2 项为本地 mock 环境限制**(见下),截图 6 张存 `~/v11-audit-archive/shots/{before2,after2}-20261214/`;
  - 通过项(双端): 同款卡片名称/价格/起订量在位、**卡片无描述(A-1 生效)**、主图真实加载、无加载错误横幅、
    点击卡片同页详情带渲染品名、详情页品名渲染且无失败提示;
  - 视觉复核: 卡片网格仅含 品名/主图/价格/MOQ/查看详情, 全部真实产品照片, 布局无破碎;
  - 测试环境: 本地 preview 无后端, /api 由 Playwright 路由 mock 供给(mockCatalogTaxonomy 同款口径,
    列表数据=线上真实导出 528 款, taxonomy/detail 视图=线上公网端点捕获, 图片=线上 CDN 直链/代理);
  - 本地环境限制(非本批代码缺陷,2 项): 详情画廊的 sections-media 分页视图无法离线供给
    (线上真响应含本源绝对图径被本地解码器拒绝;原始 detail 视图则画廊为空),
    已用线上详情页 HTML 交叉证明同款相对图径在生产正常加载;
  - 双端 e2e 扩展流程(评审项 2 后续,已复测收敛):筛选勾选/全空/清除恢复/翻页/多家族/详情带,
  **52 项通过、2 项保留失败**(SSG 详情主图,本地 mock 环境限制,原断言保留移交线上补验),
  结果与断言口径修正记录见 `04-E2E-FLOW-TWO.md`,截图存 `~/v11-audit-archive/shots/flow2-20261214/`;
  断言修正两处:全选恢复 of 460(全选规范化为无过滤)、分页网址双形态
  (线上 SSG 路径分页 `/headphones/page/2/` vs 本地 fixture 单页 query 回退,均有效)。

## 待甲方确认(汇总)

见 `02-PENDING-CONFIRMATION.md`,共 13 项(新增 A-1-4 定制能力逐款确认 117 款、
A-1-5 空描述补写 11 款);其余:B-3 厂房两主体数字、15/60 天依据、AI 能力声明、
证言/logo 授权、24 小时口径、MOQ 适用条件、iPhone 机型资料(8 款)、交期数据、
文案包写入路径、GA/GSC 账号、D 类交接安排。

## 移交对照索引(D 类参考)

- 页面清单与改版说明:本文件 + 01/02/03 文档(变更编号=方案 A/B/C 编号);
- 访问统计与搜索数据:待甲方确认查看账号(02 文档);
- 操作文档与自主运营(U2)、询盘实测(U3):原负责人/甲方按方案第 13 天执行。
