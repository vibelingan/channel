# SupplyChainsAI 网站改善 V1.1 收尾核对、本地发布架构与交接状态

核对日期：2026 年 12 月 15 日 | 依据：《SupplyChainsAI 网站改善与验收方案》V1.1 最终版

## 1. V1.1 逐项差距与归属核对

| 编号 | V1.1 终稿要求 | 当前状态 | 证据与边界说明 |
|---|---|---|---|
| 首页与商品页边界 | 首页保留公司名、案例、证书、专利与代工介绍；商品页展示实际 MOQ、价格与交期，与首页示例不同须注明适用条件 | 首页内容已保留；MOQ 适用条件待业务确认 | `i18n/content/en-US.md`、`headphones/en-US.md`（“MOQ from 500 units”位于 `/headphones` hero 与 SEO 描述）；见 `02-PENDING-CONFIRMATION.md` |
| A-1 列表卡片精简 | 列表只留名称、主图、价格、起订量 | 已合入主线并纳入本次正式发布 | PR #95 (`73ae4c45`) 修改 `HeadphonesProductCard.tsx` 与 `CatalogFamilyGrid.tsx`，四目录 41 张首屏卡片长描述 39 → 0；新增 `CatalogFamilyPage.tsx` 分片加载降级兜底 |
| A-1 商品库 528 款文案 | 逐款核对已发布商品，详情页写清规格、定制选项和交期 | 建议稿已生成、未写入商品库（待业务确认） | 508 款带复核标记（497 款缺定制依据、11 款缺描述或规格），余下 20 款同样待核；已核实代码侧阿里同步不会覆盖人工修改的 `name`/`description` |
| A-2 品牌与兼容性 | 全站核对品牌名称及兼容依据 | 站内源码零兼容声明；商品库 8 款待业务确认 | `apps/site/src/` 全仓无 iPhone 兼容声明；8 款商品资料待甲方提供支持机型清单 |
| A-3 询盘全流程实测 (U3) | 买家提交、后台保存、甲方收件三段实测 | 由询盘原负责人跟进，本轮不接管 | 不重复开发、不发送真实询盘 |
| B-1 AI 说明与免责声明 | 核实前保留“Why Choose Us”AI 免责声明；核实 15/60 天依据与能力 | 免责声明保留在位；数据与能力待甲方确认 | `i18n/content/en-US.md:140` 保留免责声明；未改动 15/60 天数字与 5 项 AI 能力文案 |
| B-2 网站地图入口 | 核对 `/sitemap.xml` 与总地图跳转 | 由 SEO 原负责人处理，本轮不接管 | 现有 `/sitemap-index.xml`、`/sitemap-0.xml` 与 `/blog/sitemap.xml` 保持不变 |
| B-3 厂房规模、证言与承诺 | 核实两套工厂数字、具名客户授权与 24 小时口径 | 已核实代码出处，归属与授权待甲方确认 | 保持原文不擅自改写；具体问题见 `02-PENDING-CONFIRMATION.md` |
| B-4 & D1–D10 运营交接 | 账号权限、域名 DNS、页面清单、U2 实操、GA/GSC | 执行方材料已就绪；需甲方账号实操与签收 | 见第 3 节 D1–D10 状态表，不代替甲方签 UAT |
| C-1 / C-2 / C-3 | 摘要改写、精简目录保护 URL、采购助手引导语试行 | 仅有试行方案，未经确认不上线 | 见 `03-C-TRIAL-PROPOSALS.md` |

## 2. 本地增量发布与未来 `test` CI/CD 兼容设计

### 2.1 一等公民本地来源（不伪造 GitHub Actions）
- 在 `SITE_DELIVERY_POLICY.sources`、`ledger.mjs`、`artifact.mjs`、`site-payload.mjs`、`site-retention.mjs`、`site-github-source.mjs`、`regional-coordinator.mjs`、`catalog-regional-client.mjs`、`catalog-activation.mjs` 与 `packages/db/src/catalog-seo-regional.ts` 中正式引入本地来源：
  - `workflowPath`: `local/scripts/run-local-site-delivery.ts`
  - `event`: `local_manual`
  - `runId`: `site-local-<YYYYMMDDHHMMSS>-<8hex>-1`
  - `artifactId`: `local-<YYYYMMDDHHMMSS>-<8hex>`
  - `runnerRef`: `local:vibelingan/channel:<YYYYMMDDHHMMSS>-<8hex>:attempt-1`
- 安全不变量：
  1. 本地来源在 `verifyReleaseArtifact` 中强制要求持有经 CloudBase 私有 COS 归档回读签发的 `retainedSiteProof`，无法绕过归档直接裸传。
  2. 发布前及获取共享 `siteReleaseTargets` 租约锁后，均以 `git ls-remote origin refs/heads/test` 复核当前精确提交与远端 `origin/test` 一致，拒绝陈旧或并发提交。
  3. 仅覆盖本次构建与旧基线的增量静态差异，保留历史 `_astro/` 哈希资源，不触碰 Blog 服务、云函数、商品数据库与其他服务。
  4. 未来原生 `test` CI/CD（`deploy-test.yml`、`seo-site-delivery.yml`、商品变更自动重建与回退）通过 `createSiteGithubSource({ retention }).download` 优先从 `catalogSeoArchives/site-v2-<artifactId>` 读取并验证本地归档，完全不依赖 GitHub Artifacts。
  5. **关于现网 `catalog-seo-clock` 云函数**：本次源码已同步更新 `tools/catalog-seo-clock/store.mjs` 以接受 `site-local-...-1` 格式的 `acceptedRunId`；但因本次为纯静态站本地发布、不重新部署云函数，线上已部署的旧版 `catalog-seo-clock` 仍只匹配纯数字 GitHub Run ID。也就是说，在下次重新部署 `catalog-seo-clock` 或下一次原生 GitHub Actions 推送 `test` 更新 `acceptedRunId` 之前，1 分钟自动时钟不会替本次本地发布触发商品自动重建，需要手动触发或等后续原生 `test` 发布自动接回。

### 2.2 Blog v1/v2 兼容检查与站点级隔离
- `deploy-test.yml` 中的 `scripts/blog/article-version.mjs` 保持强阻断不变：在独立 `blog-pages` 服务升级并输出 `X-Channel-Blog-Article-Version: 2` 之前，不允许部署会写入 v2 文章字段的 `admin` 云函数。
- 纯静态站发布入口（`scripts/run-local-site-delivery.ts` 及 `scripts/run-site-delivery.ts` 的无函数重建路径）在构建前强制调用 `resolveBlogArticleCompatibility`（底层仍调用 `checkBlogArticleVersion`，不可达/非 200/畸形响应一律 fail-closed）。
- 当现网 `blog-pages` 或现网 `admin` 仍低于 `ARTICLE_CONTENT_VERSION`（如仍在 v1）时，静态站自动以 `PUBLIC_ARTICLE_CONTENT_VERSION=1` 构建，将 `/admin/` 文章 UI 隔离为严格 v1 协议（不发送 `includeIntent` 或 `content.intent`），并在归档前用 `assertIsolatedV1SiteBuild` 扫描编译产物确认零 v2 标记泄漏。
- 当现网 `blog-pages` 与现网 `admin` 均已升级到 v2（如 2026-12-15 Blog 线程完成 `069af03e` 升级、`X-Channel-Blog-Article-Version: 2` 且 `admin` 运行在 `ef6b23eb` v2 提交，或新 `admin/health` 显式上报 `articleContentVersion: 2`）时，纯静态站自动保持完整 v2 界面，不会把已上线的 v2 后台误降级回 v1。

### 2.3 版本 Tag 评估
- 已检查 `.github/workflows/` 全部触发器：仅 `deploy-ai-cloudrun.yml`（`ai-cloudrun-deploy-*`）与 `sales-live-identity.yml`（`ai-cloudrun-deploy-inspect-identity-*`）订阅了 tag 推送。
- 选用附注标签 `site-release/YYYYMMDD-<n>`（仅在正式公网验收通过后打在精确 `origin/test` 提交上）：不触发任何 Actions 工作流，在附注正文中固化提交号、正式 `runId`、`artifactId`、`contentSha256`、`rendererSha`、商品快照摘要、上一已接受基线及兼容模式。并发防重与可回退仍由共享 CloudBase 租约锁与私有 COS Schema-2 归档保证，不依赖 tag 本身。

### 2.4 回退办法
- 启用商品变更记录（`CATALOG_SEO_RECORDING=1`）时，禁止用旧静态内容直接回灌覆盖最新商品库；回退使用已接受的同代或更高文章协议版本的渲染器程序（例如现网已升至 v2 后须选用 `069af03e70b9230cda32be16ccf9a4b72cad25c2` 等 v2+ 渲染器，禁止切回 `f83e0c2e` 等 v1 渲染器；脚本已在构建前通过 `assertRendererArticleCompatibility` 自动拦截不兼容旧渲染器）配合当前最新商品数据重建：
  - 本地回退：`LOCAL_SITE_RELEASE=1 SITE_DELIVERY_CONFIRM=FORMAL_SITE_ONLY BLOG_SERVER_ENABLED=1 SITE_DELIVERY_MODE=restore SITE_PRODUCT_SOURCE=refresh SITE_RENDERER_SHA=<approved_sha> ... ./apps/site/node_modules/.bin/tsx scripts/run-local-site-delivery.ts`
  - 原生 Actions 回退：`seo-static-canary.yml`（`mode=site-delivery`, `action=restore`, `product_source=refresh`, `renderer_sha=<approved_sha>`）。
  - 本地中断恢复：若本地发布进程在租约期内意外中断，待租约到期后执行 `LOCAL_SITE_RELEASE=1 SITE_RECONCILE_CONFIRM=STOPPED_LOCAL_OWNER_ONLY SITE_RECONCILE_RUN_ID=site-local-...-1 ... ./apps/site/node_modules/.bin/tsx scripts/run-local-site-reconcile.ts`（零网站写入，核对临时辅助云函数已清理并对未决写入页做三缓存模式公网回读），释放卡住的租约后再按常规流程重试。

## 3. B-4 / D1–D10 交接状态清单

| 交付类别 | 对应项目 | 当前状态 | 责任与下一步 |
|---|---|---|---|
| 后台账号与域名管理 | 后台角色权限核对、DNS 与解析记录确认 | 待甲方实操核验 | 执行方配合演示，甲方用本人账号登录核对并留存记录（不记录密码） |
| 页面清单与改版说明 | `00-OVERVIEW.md`、`01-A1-SAMPLES.md`、`02-PENDING-CONFIRMATION.md`、`03-C-TRIAL-PROPOSALS.md`、本文件及前后对比截图 | 本批已就绪 | 待本次正式发布完成后附公网实测前后对照与回执 |
| 操作文档与自主运营 (U2) | 甲方按文档完成一次改文案与一次新增商品（测试稿） | 待安排 | 须由甲方本人按 V1.1 第 13 天安排实操并归档结果 |
| 访问统计与搜索数据 | GA4（另见独立 PR #96）与 Search Console 归属/报表核对 | 待甲方确认账号 | 不由本线程接管 GA4 或 SEO |
| 询盘实测 (U3 / A-3) | 同一笔询盘的提交、后台保存与甲方收件凭据 | 原询盘线程负责 | 本线程不重复发测试询盘 |

## 2026-12-17 商品文案后续

原文案包中的“建议改动”容易被理解为“已经改库”。本次改为“本地试算的官网展示差异”。核对了 `detail-candidate.ts`、`catalog-detail-staging.ts`、`public-version.ts`、`public-projection.ts`、`catalog-detail.ts`、`CatalogSpecifications.tsx` 和 `product-page.ts`。阿里原始资料、网站编辑字段、批准原文仍分开保留。未调用模型生成新承诺。策略助手已复核 V1.1，业务例外待确认。验证方法见[总览](00-OVERVIEW.md)，实测结果记录在对应 PR。尚未合并或发布。
