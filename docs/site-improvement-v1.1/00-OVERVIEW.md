# SupplyChainsAI 网站改善 V1.1 — 首批执行(分支 feat/site-improvement-20261214)

依据:《SupplyChainsAI 网站改善与验收方案》V1.1 最终版(2026-12-14)。
分支基点:`origin/main` @ `7085db46`(建分支时 ls-remote 实时核实为远端 tip)。

## 本批范围与排除

| 项 | 状态 |
|---|---|
| A-1 列表卡片只留名称/主图/价格/起订量 | ✅ 代码已改(见下) |
| A-1 商品文案逐款核对+清洗包 | 528 款已生成建议稿，508 款有复核标记。未写入商品库 |
| A-2 品牌与兼容性全站核对 | ✅ 站内源码零兼容声明;建议稿中 8 款已处理并标记(af1b6ac4 评审复算后补复数变体 87b9b584) |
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

本次只调整商品目录里的卡片。文案包供甲方审核，尚未修改线上商品资料。请用本分支生成器重新生成，旧版的复核标记已失效。

- 528 款中建议调整名称的有 161 款，调整描述的有 453 款。508 款带复核标记，原因可能重叠。
- 497 款非空描述未识别到明确的定制服务说明。包装清单、客户评价和单独的 OEM 字样都不算承诺。另有 11 款缺描述或规格，须补写。余下 20 款虽有明确原文，也需核实可提供哪些服务。
- 删除建议稿中的统一定制承诺。8 款涉及 iPhone 兼容性，已移除相关说法并标记待核，包含复数变体。32 款研发模板需重写。
- [十款样本](01-A1-SAMPLES.md)和[待甲方确认的问题](02-PENDING-CONFIRMATION.md)列出具体依据。应用前还需确认数据写入路径及同步覆盖规则。

## 可复现步骤(AGENTS.md:批量导出留仓库外+交付副本+可复现)

```bash
# 数据源: 现站全量商品导出(2026-12-14, 528 款)
# ~/v11-audit-archive/products-live.json (字段含 images/moq/priceSummary)
# 1. 重生成 + 11 类残留自检(退出码非 0 即有残留)
python3 docs/site-improvement-v1.1/data/gen-a1-pack.py \
  ~/v11-audit-archive/products-live.json --verify
# 2. 规则回归测试(22 用例,含 iPhone 复数回归:防残留单个 s、防误删 HIFI Phone)
python3 docs/site-improvement-v1.1/data/test_a1_pack_rules.py
```

默认输出目录 `output/site-improvement-v1.1/` 中有 `a1-copy-pack.csv` 和 `a1-copy-pack.json`，均不入仓。生成器有 22 项回归测试，涵盖拼写、兼容性及包装清单与定制承诺的区分。

## 目录和详情的桌面与手机复测

原测试有两项详情主图失败，历史原因未完全查明。后续在官网和本地分别验证了两款商品，浏览器能显示并解码主图。最新复测和运行证据见 [PR #95](https://github.com/vibelingan/channel/pull/95)。正式发布后仍需独立验收。

使用 `data/verify-flow-two.js` 对比官网与本地预览。先检查静态 HTML，再等页面刷新，分别核对目录总数。耳机筛选只留蓝牙后有 263 款，取消全部时应为 0 款。全部选中时不带筛选条件，应恢复 460 款，含 4 款没有子类的商品。直接向接口传三个子类 ID 则只返回 456 款。

耳机和 AI 商品分别翻到第二页，核对 12 张卡片都已出现且与第一页没有重复。官网可使用路径分页，本地十款样本构建使用查询参数。打开第二页的 `093dd5ef`，核对详情区域的商品 ID 和完整标题。对 `acc01279` 和 `0b06c67c` 分别核对带媒体的响应、商品版本、主图可见性及实际解码结果。

使用仓库外同一批只读归档。归档中的文件如下。

- `products-live.json` 是按公开列表分页顺序保存的 528 条商品记录。`subcat-map.json` 按三个子类 ID 保存实际查询返回的商品 ID 数组。`taxonomy-headphones.json` 和 `taxonomy-ai-gadgets.json` 保存分类接口的完整响应。
- `snapshot-samples10.json` 包含 01 文档中十款商品和普通详情。用站点的 `collectProductSnapshot` 从样本取得快照，标为 `fixture`，按预览地址用 `decodeProductSnapshot` 校验。通用的 `seo:fixture` 样例不含这十款商品。
- 每款另存 `<商品ID>-view.json`，内容为公开接口 `/api/products/<商品ID>/detail?page=1&pageSize=50&view=sections-media&pagination=byte-budget-v1` 的完整 JSON 响应。普通详情与分页详情的版本必须相同。测试含响应式图片的正式站点代码时，另加 `&media=responsive-v1` 读取每款真实响应，保存为 `<商品ID>-responsive.json`。两个版本按查询参数分开回放。图片通过官网按原路径和尺寸参数读取，运行时需要联网。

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

另开终端，在同一仓库根目录设置相同的 `ARCHIVE_DIR` 和 `LOCAL_URL` 后执行以下命令。默认对照站点为 `https://supplychainsai.com`。脚本按 2026-12-14 的目录校验，复用前先检查商品数量及第二页样本是否变化。输入归档只用于读取。

```bash
node docs/site-improvement-v1.1/data/verify-flow-two.js
```

每次运行在 `output/site-improvement-v1.1/` 下新建独立目录，保存结果 JSON 和截图。浏览器脚本可通过 `OUTPUT_DIR` 另选输出位置。生成文件不提交到仓库。

## 待甲方确认(汇总)

见 `02-PENDING-CONFIRMATION.md`,共 13 项(新增 A-1-4 定制能力逐款确认 497 款、
A-1-5 空描述补写 11 款);其余:B-3 厂房两主体数字、15/60 天依据、AI 能力声明、
证言/logo 授权、24 小时口径、MOQ 适用条件、iPhone 机型资料(8 款)、交期数据、
文案包写入路径、GA/GSC 账号、D 类交接安排。

## 移交对照索引(D 类参考)

- 页面清单与改版说明:本文件 + 01/02/03 文档(变更编号=方案 A/B/C 编号);
- 访问统计与搜索数据:待甲方确认查看账号(02 文档);
- 操作文档与自主运营(U2)、询盘实测(U3):原负责人/甲方按方案第 13 天执行。

## A-1 后续开发 · 商品标题和详情自动整理（2026-12-17）

买家从目录点进详情，标题和规格应与搜索结果一致。保留阿里采集记录、后台编辑值和批准原文。在公开版本读取时按字段判断来源，仅整理可核对的原文。用已有审批回执分别记录标题和描述的来源，旧数据对照同一件商品的阿里原文。没有证据或人工编辑的字段照原样展示。新商品继续先审后发。复用公共版本读取、商品内容变更检测和现有静态构建，不增加网络请求、模型调用或批量回写。

验收覆盖两种厂家介绍、完整服务广告、混合段落里的真实规格、普通与分段描述、来源变化、人工只改一个字段、新品与再次审批。核对列表、详情、静态正文和搜索摘要，确保价格、链接、型号、图片与包装不变。对商标、工厂数据冲突、内容不足等情况只报告复核原因。上线前核对业务反馈、远端 test 和实际运行版本，保留前一版程序并以当前商品重建。

### 复核方法

- `packages/shared/src/catalog/storefront-copy.ts` 按完整行匹配两种厂家介绍、服务广告、公司宣传及导航占位行。保留不认识的段落。标题只处理明确促销前缀、多余空格和已确认粘连的完整单词。命中品牌词表、删后残缺或无法识别商品类型时保留原有前缀。仅在已核对的原句中把 avaliable 更正为 available，分段备注与功能栏同步更正。规则版本随文案规则更新。
- `catalog-detail-staging.ts` 在现有私有回执中补记标题来源，沿用描述的来源标记。新商品走正常审批，网站继续只读已批准的版本。旧版缺标记时，必须是同一来源和同一商品，且字段与原文相同才能处理。没有批准记录的老式列表商品不改。相同字节不能证明历史上没人编辑过，明确记录为人工的字段优先保留。
- 复核时从有权限的环境只读导出已发布、未归档的商品，每行一条 JSON。只取 `_id`、`published`、`archived`、`catalogDetailPublication`、`catalogDetailApprovalReceipt.{revision,supplierParts}`、`alibabaPrimarySourceKey`、`detailSourceOwner`、`detailSourceCandidate.{_id,name,descriptionText}`。输入输出放在仓库外的私有目录。执行 `apps/site/node_modules/.bin/tsx scripts/catalog-copy-review.ts "$INPUT" "$NEW_OUTPUT"`，按商品编号、批准版本和规则版本查看前后差异，再对照对应构建的搜索摘要。脚本不连接云端，不自动写回。新品第一批建议人工抽查 20 款。
- 只在发布程序完整更新后台、公共接口和静态页面后核验官网。回退使用上一版程序与当前商品数据，不能覆盖后续人工编辑。
