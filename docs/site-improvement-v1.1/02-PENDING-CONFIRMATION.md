# 待确认项清单(甲方确认后执行方再更新文案)

> 依据 V1.1 方案:"甲方先确认事实和公开范围,执行方再更新文案及图片"。
> 以下各项已由执行方完成现站核实(2026-12-14),列出证据与需甲方提供的依据。
> 在确认前,相关页面文案**不做修改**。

## B-3-1 厂房与团队数字(两个主体混用)

| 位置 | 现文案 | 出处 |
|---|---|---|
| 首页 Factory 统计 / OEM 页 whyUs | `20+ Years / 40+ Engineers / 5000+ m² Facility / 40+ Countries` | `i18n/content/en-US.md`、`i18n/content/oem/en-US.md` |
| 337 款商品描述模板 | `Our 4,000m2 factory employs more than 4 R&D team members...` | 商品数据(阿里同步模板) |
| 页脚 | 制造伙伴=`Channel Technology Limited`(channel-hk.com),法律主体=`Diversity Innovations Limited` | `i18n/content/en-US.md` footer |

**原文出处(已核实的事实)**:两套数字来自两个不同原文。337 款商品模板原文写
`Our 4,000m2 factory employs more than 4 R&D team members...`(阿里同步模板);首页/OEM
页原文写 `5000+ m² Facility / 40+ Engineers`(Diversity Innovations 营销口径);页脚并列
两个主体:制造伙伴=`Channel Technology Limited`(channel-hk.com),法律主体=`Diversity Innovations Limited`。

**归属判断(初步推断,未获甲方确认,待核)**:按页脚主体分工推断,"4,000m²、4 人"疑似指
制造伙伴 Channel Technology 的阿里供应商资料(商品模板把它写成 "Our factory" 属归属表述
错误);首页 "5,000+m²、40+" 疑似 Diversity Innovations 营销口径。**两套数字各指哪座工厂、
哪个主体,均需甲方确认后才能定稿**。

**需甲方确认**:
1. 各数字所指工厂、人员范围及统计日期;
2. 首页/OEM 统计归属哪个主体;是否按方案"范围不同就分开说明"改为双主体表述;
3. 商品描述模板中的伙伴工厂数字:本批文案包已**整段剥离**(见 01-A1 文档),确认后即可应用。

## B-1-1 "15 天 / 60 天"AI 对照图

现站位置:"Why Choose Us" 故事 02(Smart R&D & Fast Iteration),图注原文:
`A conceptual comparison between a 60-day traditional sample cycle and a 15-day AI-assisted virtual simulation cycle.`
免责声明保留中:`Concept visuals are illustrative representations, not live system interfaces or performance guarantees.`

**需甲方确认**:核对项目类型、样本、起止环节及原始日期,确认比较的是同一段流程。
- 有依据 → 说明适用条件后保留;
- 证据不足 → 按方案撤下数字,改述已演示的步骤。

## B-1-2 AI 能力声明

现站声明(首页 services 区):`AI Big Data: Active Market Insight`、`Instant Material Database Matching`、`Upfront Cost Pre-Estimation`、`AI Virtual Simulation Pre-Prototype`、`AI Pre-QC Risk Control`。

**需甲方确认**:以上能力是否有可演示的系统支撑。无系统支撑的条目,按方案改为说明性定位或撤下。免责声明在核实期间保留,不作修改。

## B-3-2 客户证言与 logo 授权

**现站核实**:全站无文字具名证言。客户 logo 出现两处:
- 首页 certifications.clientLogos:Artcoustic、Audio Diversity、CoreMee、DI、pabobo、Education Institutions;
- Success Stories 页客户墙 13 家(含 Allsop,alt="Allsop")。

**需甲方确认**:
1. Allsop 具名 logo 的公开授权依据;
2. 规格书点名的 Claessens' Kids(瑞士)、Landport(日本)是否维持"公开用代称"(现站未出现这两个名字)或具名(需授权);
3. 资历、合作年限表述(20+ years since 2004)的依据。

## B-3-3 "24 小时"承诺口径

| 位置 | 现文案 |
|---|---|
| 首页 CTA | `our team will provide an OEM solution within 24 hours` |
| OEM 页表单 | `respond with a feasibility review and indicative quotation ... within 24 hours` |

**执行方建议**:首页口径对齐 OEM 页(首次回复=feasibility review + indicative quotation,区别于正式报价)。
**需甲方确认**:适用产品、计时起点、所需资料后才可写入承诺。

## A-2/A-1-1 "MOQ from 500 units" 表述与商品级 MOQ 的适用条件

**现站核实(已修正此前误报)**:该表述**存在**,位置在 `/headphones` 家族页 hero 证明点
(`i18n/content/headphones/en-US.md:21`:`MOQ from 500 units, OEM / ODM customization,
and global delivery`)及该家族 SEO 描述(`i18n/content/catalog/en-US.md:183`),
由 `headphones-content.test.ts`、`category-bootstrap.test.ts` 钉住。首页无此表述
(页脚仅 `Minimum Order Amount: $500`,金额口径)。

**问题**:商品级 MOQ 实际为 10/100/1000 等件数不等(列表卡片与详情页按数据展示),
与 "MOQ from 500 units" 相差悬殊。按方案"若与首页示例不同,须注明适用条件":
**需甲方确认** 500 件起订的适用范围(如 OEM 定制单 vs 现货小单),执行方按确认结果
在 hero/详情页补适用条件说明,或统一口径。

## A-2 iPhone 兼容机型资料

8 款商品名称/描述含 iPhone 变体表述(af1b6ac4 评审复算后口径:单数词边界 7 款 + 复数 "Iphones" 1 款 87b9b584 曾漏检、已补复数回归修正;另含 1 款乱码 "I Phone Beat")。本批文案包已全部移除兼容表述并逐款标记待核。**需甲方提供资料支持的适用机型清单**,再按方案"仅列有资料支持的兼容型号"恢复表述。

## A-1-4 商品定制能力逐款确认(评审新增)

首批建议曾给 337 款统一新增印标、包装、颜色和材料定制的承诺，现已撤回。包装清单、单独的 OEM 标签或产品名称中的 Custom 都不足以说明具体服务。只有文中明确写明支持定制的表述才算线索，适用范围仍需核实。

528 款中有 508 款带复核标记。497 款非空描述未识别到明确的定制服务说明，可筛选 CSV 的 `review_flags` 列中含“定制能力缺逐款资料”的行。另有 11 款需要先补写描述。其余 20 款有原文线索，不能据此推断支持所有定制项目。

**需甲方**:逐款或按产品线提供定制能力依据(哪些支持 logo 印制/定制包装/颜色材料定制),执行方据此恢复相应表述;确认前一律不写定制承诺。

## A-1-5 空描述商品补写

11 款清洗后描述为空(原描述为空 4 款 + 模板规格块缺失 7 款),已全部标记"需人工补写"。**需甲方提供原始产品资料**,执行方按资料补写后再入包应用。


## A-1-2 商品交期数据

结构化详情页已有"定制选项"区块;详情页交期现按 `confirmed with your quotation` 措辞(不造数字)。**需甲方提供各产品线标准交期区间**(样品/大货),以落实"详情页写清交期"。

## A-1-3 文案包写入路径与阿里同步覆盖风险

文案包(528 款)需写入 CloudBase 数据库。**代码侧同步契约已核实(2026-12-15)**:`apps/functions/alibaba-catalog-sync/src/linking.ts` 仅在首次创建未发布草稿(`createLinkedDraft`)时写入来源标题与描述;后续同步只更新 `alibabaSourceReview` 并置 `alibabaReviewPending: true`,**不会覆盖**人工已修改的 `name`/`description`(见 `ingest.test.ts` 与 `promotion.test.ts` 回归测试)。**仍需甲方确认**:文案包逐款内容获批后,由甲方通过管理后台应用或提供受控写入授权。

## C-2 统计数据访问

URL 保护流程需标注"已有收录、搜索展示、点击或外部链接"的页面。**需甲方**:确认用于查看 Google Analytics / Search Console 的账号(方案第 6 天:确认用于查看统计数据的账号)。

## 移交配合项(D 类)

执行方待甲方动作:指定复测人和交接人(方案第 2 天前);第 8 天起账号邀请与操作演示的具体安排。
