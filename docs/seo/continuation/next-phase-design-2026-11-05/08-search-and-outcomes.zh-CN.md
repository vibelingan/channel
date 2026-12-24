# 08 搜索平台与实际业务效果

## 12 月 24 日晚补充，Bing 有展示，尚未看到采购搜索带来的点击

以下复查更新了同日早先记录中的 Bing 登录、地图和测试域状态。Google 表格沿用当天较早下载或查看的报表。没有把浏览器抓取当成搜索平台的新收录记录。

| 证据 | 观察到什么 | 对下一步的影响 |
| --- | --- | --- |
| Bing 搜索表现及 AI 引用，9 月 24 日至 12 月 23 日 | 20 次展示全部发生在 12 月 16 日，只有限定本站的 `site:supplychainsai.com`，平均位置 5.5，点击 0，AI 引用 0 | 无法判断是谁查的。Bing 目前看不到采购词带来的访问。入站链接报告无数据，不能断言没有链接 |
| [站点地图](https://www.bing.com/webmasters/sitemaps?siteUrl=https%3A%2F%2Fsupplychainsai.com%2F) | 12 月 22 日 Bing 总图 604，另列基础子图 580，未报错误或警告。24 日实测基础 580、Blog 27，两份去重 607 | 两次观察日期不同。不能把 604 和 580 相加，不能将差额 3 解释成漏收。下次对比平台最近读取日和新增网址 |
| [Site Explorer](https://www.bing.com/webmasters/siteexplorer?siteUrl=https%3A%2F%2Fsupplychainsai.com%2F) | 273 个网址，115 已收录，0 错误，9 警告，150 排除。商品目录 246 个中 97 已收录、149 排除。Blog 9 个已收录。工厂视频页 1 个排除，无抓取时间 | 这是站点资源管理器展示的集合。不能用 97 除以全站商品数，也不能把 27 减 9 当作漏收。下次按真实采购需求选择产品和视频逐个查，不批量重提 |
| IndexNow 通知 | 平台显示约 1,800 次。12 月 16 日约 1,200，17 日 1，18 日 598，21 日 5 条 Blog。平台建议减少批量提交并获得更多优质外部引用 | 仓库没有查到调用本脚本的定时工作流。只读预览在全新状态中识别 554 个适用地址，提交 0 条。先核对现有发送方及去重记录，避免两个程序重复提交。收到通知不能证明收录 |

### 9 条警告的逐项核对

Bing 的数字相加为 274，超过其显示的 273。逐目录可复核 8 条。另 1 条没有唯一对应关系，不能为补足数字把某个已收录的页面改判为警告。上月仅扫描 7 页的 Site Scan 也不属于这组数据。

| 报告网址 | Bing 最近抓取 | 12 月 24 日游客 GET 和处置 |
| --- | --- | --- |
| `/teardown-lab` | 12 月 17 日 | 404，旧栏目已下线 |
| `/teardown-lab/lofree-flow-2-keyboard` | 9 月 28 日 | 404，保留下线状态 |
| `/teardown-lab/oladance-ows-pro` | 12 月 6 日 | 404，保留下线状态 |
| `/teardown-lab/clicbot-modular-robot` | 10 月 30 日 | 404，保留下线状态 |
| `/blue-ocean` | 9 月 20 日 | 404，旧栏目已下线 |
| `/blue-ocean/lumicogni-desktop-ai-hologram` | 10 月 16 日 | 404，保留下线状态 |
| `/blue-ocean/somniflow-ai-sleep-pods` | 12 月 19 日 | 404，保留下线状态 |
| `/login` | 12 月 20 日 | 200，登录界面明确禁止索引，保留 |

抽样复核两个被排除的商品。[Type-C 发光耳机](https://supplychainsai.com/products/p-e293d462-bbef-4442-af11-bdb556cdc650/)和 [BH34 耳机](https://supplychainsai.com/products/p-96acab67-ffc1-4744-a6c4-7e6dc7ba34ec/)在平台都没有上次抓取时间或状态码。两页带尾斜杠和不带尾斜杠都返回 200，带斜杠的正式地址在基础地图且网页声明自身为首选。不能由两个样本推断其余 147 个的原因。下一次检查相同 URL 的抓取时间和索引选择。

Bing 仍把 `/admin` 列在 robots 限制中，详情显示已收录，最后抓取是 10 月 16 日。官网现已允许抓取精确的 `/admin` 和 `/login`，首份 HTML 都有 noindex。此核对只看索引指令，不证明后台的权限校验。Bing 对 `/electronics-toys` 留有 11 月 23 日的 301，官网当前返回 200。两个页面均未明确标为第九条警告。HTTP 和 HTTPS 首页在 Bing 各有一条索引记录。

### 排期和复盘

先用 Google 的真实搜索词与页面组合检查 OEM 服务页。对“学习报价”和“找工厂报价”分别取样。报价和成本指南在 12 月前 21 天分别只有 26 和 15 次展示。两篇不同的同名代工指南待业务确认，保留原文、链接与索引设置。第 7、28 天复看相同国家、设备、词和页面的变化，单列有效询盘，避免将稀疏点击解释成确定因果。

统计工具是 Channel 仓库中的 `scripts/seo-opportunities.py`。它在执行者的电脑读取 Search Console 导出的每日文件，按区间计算，不在网站后台展示，也没有定时拉取。每次保留统计区间、上一次截止日和数据源。

## 2026 年 12 月 24 日复查，哪些页面获得了搜索点击

[官网的 Google 网页搜索日报](https://search.google.com/search-console/performance/search-analytics?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&start_date=20261201&end_date=20261223&metrics=CLICKS%2CIMPRESSIONS%2CPOSITION&breakdown=date)已显示到 12 月 23 日，累计展示 259 次，点击 5 次，点击率 1.9%，平均排名 22.4。上次统计到 8 日，展示 64 次，点击 3 次。9–23 日单独增加 195 次展示、2 次点击。最新日期的数据仍可能调整。

上次之后，日均展示从 8 次增加到 13 次，点击率从 4.69% 降到 1.03%。两段时间各只有 3 次和 2 次点击，单次点击就能显著改变比率。排除最新的 23 日，单看之后两个连续七天，9–15 日为 77 次展示、0 次点击，16–22 日为 114 次展示、2 次点击，展示增长约 48%。后七天仅 20 和 21 日就贡献了 53 次展示。下一周应检查曝光能否维持，以及采购相关页面能否获得更多点击。

### 比较同样长的时间段

用同一个 HTTPS 网站资源、网页文本搜索、全部国家和设备，按 Google 显示的日期比较。整月还没结束，取两个月各自前 21 天。平均排名数字越小，网站平均出现的位置越靠前。

| [统计区间](https://search.google.com/search-console/performance/search-analytics?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&start_date=20261201&end_date=20261221&compare_start_date=20261101&compare_end_date=20261121&metrics=CLICKS%2CIMPRESSIONS%2CPOSITION) | 展示 | 点击 | 点击率 | 平均排名 |
| --- | ---: | ---: | ---: | ---: |
| 11 月 1–21 日 | 83 | 1 | 1.2% | 30.4 |
| 12 月 1–21 日 | 243 | 5 | 2.1% | 22.9 |
| 12 月 1–7 日 | 56 | 3 | 5.4% | 约 19.9 |
| 12 月 8–14 日 | 80 | 0 | 0% | 35.6 |
| 12 月 15–21 日 | 107 | 2 | 1.9% | 15.1 |

第一个七天的排名按每日展示加权估算，另两周用[平台周对周报表](https://search.google.com/search-console/performance/search-analytics?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&start_date=20261215&end_date=20261221&compare_start_date=20261208&compare_end_date=20261214&metrics=CLICKS%2CIMPRESSIONS%2CPOSITION&breakdown=page)复核。16–22 日滚动七天展示 114 次，点击 2 次，距离一周 200 次展示还差 86 次。展示不能换算成独立买家人数，点击也不能直接当成询盘。

- 美国同期 50 → 83 次展示，0 → 1 次点击，平均位置 35.8 → 22.6。全站电脑展示 44 → 175，手机 39 → 67，平板 0 → 1。电脑贡献了新增 160 次展示中的 131 次。没有证据把变化归因于机房位置或某次提速。
- 12 月的 5 次点击去了 AI 商品目录两次、首页一次、耳机目录一次、[XiaoPa 家用 AI 毛绒玩具](https://supplychainsai.com/products/p-89f59908-9302-45cc-aa92-18752d4c3ed4/)一次。后两次都在 15–21 日。11 月这段时间唯一一次点击去了另一款商品。
- [Google 生成式 AI 功能报表](https://search.google.com/search-console/performance/search-analytics/ai?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&start_date=20261201&end_date=20261221&compare_start_date=20261101&compare_end_date=20261121)同期展示 5 → 28，点击 0 → 2，12 月点击去了首页和耳机目录。单列观察，不再与全站总数相加，也不推断 ChatGPT 等其他渠道的流量。
- 12 月 1–21 日，Google 展示的搜索词明细合计只有 46 次展示、0 次点击。Google 隐去了部分低频词，无法把五次点击分给某个词，也看不到搜索者的身份。网页明细合计 261 次展示，按网页分别计数时，同一次搜索可以包含多个页面。全站仍用图表的 243 次。[Google 统计说明](https://support.google.com/webmasters/answer/17010575)

### 下一步先解决买家搜索和访问之间的落差

1. **先看询价和成本。** 8–14 日到 15–21 日，Blog 各网址展示合计 50 → 99，商品详情合计 17 → 5。12 月前 21 天 Blog 合计 173 次展示，0 次点击。12 月 15 日发布的[报价解读](https://supplychainsai.com/blog/how-to-read-oem-quotation/)获得 26 次展示，平均位置 12.2。17 日发布的[耳机生产成本](https://supplychainsai.com/blog/headphones-manufacturing-plant-cost-per-unit/)获得 15 次，平均位置 10.5。这两篇只出现了几天，不能据此断言标题无效。原型到量产指南周展示从 3 增到 9，早先的综合成本指南却从 15 降到 0。先分别跟踪各页下一周表现。
2. **区分“读懂报价”和“找厂报价”。** 在 Google 逐个选中查询再看网页。`oem quote`（5 次，39.8）和 `oem quotation`（3 次，7.7）都显示报价解读文章。`oem prototyping`（4 次，15.3）显示打样到量产指南。`oem headphone manufacturer` 指向耳机目录（11 月 1 次、84，12 月 4 次、28）。同一个词和同一页面的平均排名可能走向不同，耳机目录所有搜索的平均排名从 17.8 变为 22.1。OEM 服务页已收录，展示却由 3 次变为 0。先单独设计服务页如何说明打样、询价所需资料和服务范围，保留解读文章。若上线，再按相同词与网址、国家和设备比前后完整周，核对点击和实际询盘。没有在本轮改写页面、文章或询盘流程。
3. **核对两份相似的采购指南。** 12 月 19 日相隔约 17 分钟发布的[早版](https://supplychainsai.com/blog/idea-to-manufactured-product-oem-factory-hk-dongguan/)和[晚版](https://supplychainsai.com/blog/from-idea-to-manufactured-product-hk-dongguan-oem/)标题和摘要相同。取两页 article 区域的可见文字，统一空白并分词后用 Python SequenceMatcher（关闭 autojunk）比较，相似度约 99.2%。早版提到有些合作方付费打样可低至 10 件，晚版只写开模前可付费打样。Google 12 月 22 日分别抓取并选择了两个不同网址。没有证据证明网站因此受到处罚。应由内容负责人先核实打样条件和要长期保留的版本，再决定是否合并、让旧网址转到保留页，并同步地图和内链。没有擅自下线、改文或设置跳转。

### 可抓取、已收录、实际被点击分开核对

- [12 月 18 日已提交网页](https://search.google.com/search-console/index?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&pages=ALL_SUBMITTED_URLS)共 593 个，收录 569 个（96.0%）。23 个已发现未收录的网址包括耳机分页 12 个、AI 分页 2 个、商品 8 个、工厂视频观看页 1 个。逐个请求全部返回 200，都在正式地图中，声明自身为规范网址，未检出 noindex。目录分页初始 HTML 均有商品和翻页链接。页面能打开不能代替 Google 的抓取记录。
- 另一篇[耳机验样指南](https://supplychainsai.com/blog/oem-headphone-sample-inspection-wecom-20261027/)仍按 10 月 29 日 HTTP 响应头的 noindex 排除。12 月 24 日 Google 实时检查已允许收录。[工厂观看页](https://supplychainsai.com/videos/factory-overview/)单页检查仍未收录，实时测试允许收录且检测到视频。封面 200，MP4 前 2048 字节按请求范围返回 206。两页各请求一次，均收到 Google 加入优先抓取队列的回执，等待真正收录。12 月 21 日视频报表仍为 0 个已收录，两项原因均为视频不在观看页面上。
- 全部已知网址为 576 个已收录、1,891 个未收录。[已抓取但未收录的 1,857 个网址](https://search.google.com/search-console/index/drilldown?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&item_key=CAMYFyAC)里，Google 给出的 1,000 个不重复样例全部是商品图片接口地址，另外 857 个类型未知。不用屏蔽图片来降低计数。其余为已发现 23、重定向 5、备用网页 4、noindex 2。其他 4xx、404、robots 屏蔽当期均为 0。
- 重新检查首页、OEM、耳机目录、原抽样商品及成本文章，均已收录且 Google 选定受检 HTTPS 地址。最近抓取日期依次为 12 月 20 日、11 月 7 日、12 月 17 日、11 月 16 日、12 月 1 日。安全问题和人工处置未见异常，路径导航 6 项有效、0 无效。12 月 22 日核心网页指标两类设备均缺真实使用样本。
- Google 报告总地图读取成功、发现 604 页。此刻官网地图是静态 580（含 528 商品）加 Blog 26（列表及 25 篇文章），合计 606。25 个正文页逐项读取全部正常。三个计数来自不同时间和范围，不能相减计算漏收。Bing 原标签已退回登录页，未取得新后台数据。IndexNow 只读预览识别 553 个商品和文章地址，无提交，不能说 Bing 已接收。两个 www 入口保留参数一次 301，裸域 HTTP 仍为 200，测试子域 CNAME 和验证 TXT 均为 NXDOMAIN，未改 DNS。旧 /sitemap.xml 仍为 404，Google 既有提交使用总地图和静态子地图。

### 后续复算

在仓库根目录运行下列命令，输入 Search Console 的英文或简体中文逐日汇总 CSV。以所选首日开始切分连续七天。报表不会把不足七天的尾段并入完整周。日期必须齐全，导出数据尚未最终确定的日期需由使用者单独标注或排除。

```sh
python3 scripts/seo-opportunities.py --daily Dates.csv --start 2026-12-01 --end 2026-12-23 --previous-end 2026-12-08
```

先用旧程序确认无法读取日表，再检查日期缺口、重复日期、零展示和跨期重复计数。按 Google 日报转录 23 行复算，1–8 日为 64/3，1–21 日为 243/5，1–23 日为 259/5（展示/点击），与报表相符。逐日排名已经过舍入，按展示加权只作估算，整期使用 Google 直接显示的数值。工具仅在本地运行，不读取账号凭据、不调用搜索平台，不随网页上线。

## 12 月 11 日，Google 收录与 11 月同期比较

在原 Chrome 已登录的 `https://supplychainsai.com/` 属性逐个检查。以下五页均显示“网址已在 Google 上”，Google 选定的正式网址都是受检网址。抓取日期按检查报告显示。[Google 网址检查说明](https://support.google.com/webmasters/answer/9012289)

| 网页 | 最近抓取 | Google 选定的正式网址 |
| --- | --- | --- |
| 首页 | 12 月 3 日 | [`/`](https://supplychainsai.com/) |
| OEM 服务 | 11 月 7 日 | [`/oem/`](https://supplychainsai.com/oem/) |
| 耳机目录 | 12 月 8 日 | [`/headphones/`](https://supplychainsai.com/headphones/) |
| 抽样商品 | 11 月 16 日 | [商品详情](https://supplychainsai.com/products/p-01121e8b-9503-4095-a889-0742a14c7f4c/) |
| 抽样 Blog 成本文章 | 12 月 1 日 | [成本文章](https://supplychainsai.com/blog/cost-to-prototype-tool-and-land-a-product-from-china/) |

同一站点、网页文本搜索，比较 11 月 1–8 日与 12 月 1–8 日。全站展示从 27 增至 64，点击从 0 增至 3，点击率从 0% 到 4.7%，平均排名从 47.5 到 21.2。AI Gadgets 目录贡献两次点击，首页贡献一次。Search Console 公开的两期搜索词共有八条，每条点击都是零。Google 会在词表中省略部分低频词，网站总点击仍计入，无法按词给这三次点击归因。两个区间显示的八条词均未在两期同时出现，平均排名的整体变化不能用来推断同个采购词上升。[同期对比报表](https://search.google.com/search-console/performance/search-analytics?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&start_date=20261201&end_date=20261208&compare_start_date=20261101&compare_end_date=20261108&metrics=CLICKS%2CIMPRESSIONS%2CPOSITION) · [Google 词表与总数差异](https://support.google.com/webmasters/answer/17010575)

精确筛选 OEM 服务页和抽样商品，两期均是 0 展示、0 点击。12 月这八天内三个有展示的 OEM／ODM 采购词，分别触发 Blog 首页两条、ODM 指南一条。优先完善 OEM 服务页上买家需要的服务范围、交接流程和采购入口，从现有 Blog 首页提供服务入口。耳机目录同期展示由 4 次增至 11 次、平均排名 45.0 到 15.5，仍是 0 点击。它已有 OEM 制造商标题，优先核对实际可承接的品类、定制和询盘信息。Blog 首页 13 次展示、成本文章 5 次展示，样本保留，继续观察数据积累。当前交付为后台核查和调整建议。

## 12 月 10 日，复查旧地图、五类网页与爬虫来访

官网的 `/sitemap.xml` 返回 404。静态托管返回 `NoSuchKey`，表示这个地址没有对应的文件。`robots.txt` 公布的是 `/sitemap-index.xml`，历史 Google 和 Bing 的提交记录也是这个地址。本轮完整读回并解析了总地图和它引用的两份子地图，均返回 200。商品及其他静态页共 580 个网址，Blog 为首页加九篇文章。可查的仓库历史、地图提交记录和公开引用中，暂未发现旧地址被登记。12 月 1 日至 10 日的腾讯网关日志中，旧地址实际收到 15 次请求，均为 404。来源标识为浏览器、命令行或自动化浏览器，未出现 Googlebot 或 Bingbot。保留一跳 301 作为兼容建议。若发现旧提交、可靠外链或搜索爬虫曾使用它，再把该路径转到现有总地图并验收。现有证据无法把旧 404 与收录或曝光联系起来。[历史搜寻平台记录](../04-search-observation.zh-CN.md:39) · [官网与日志证据](evidence/sitemap-and-crawler-acceptance-2026-12-10.json)

首页、OEM 服务、耳机目录、一个商品和一篇 Blog 都在正式地图内。直接读取五页的完整 HTML 都是 200，各有指向自己的 HTTPS 正式网址声明，页面和响应头均未声明禁止索引。用爬虫实际来源地址核对腾讯网关记录，确认这段时间 Googlebot 成功读取了首页一次、耳机目录三次、静态地图一次、Blog 地图三次。Bingbot 成功读取了总地图和两份子地图各八次，也成功读取了样本 Blog 正文。网关记录能证明这些实际抓取。其他样本的最新抓取、五页实际收录和 Google 选定的网址，以 Search Console 的逐页检查为准。[Google 核验爬虫身份](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests) · [Google 网址检查接口](https://developers.google.com/webmaster-tools/v1/urlInspection.index/inspect)

当前会话尚未取得该 Google 站点属性的可读会话。最近可核实的搜索表现仍是 10 月 14 日至 11 月 27 日共 123 次展示、3 次点击。要更新 12 月结果，需要该站点的一次只读会话，以读取 Sitemap 报表、五个网址的索引记录和当月实际搜索词与网页数据。页面加载正常或确实被爬虫访问，都无法提供搜索词、展示、点击或平均位置。

本轮 IndexNow 线上预览读取了 528 个商品和 9 篇已发布文章，提交 0 条。相关五项测试通过。当前仓库的 CI 工作流无 IndexNow 调度定义，仍缺生产域名验证、实际通知执行记录，以及 Bing 接收回执。静态地图仍无商品修改日期，Blog 有 9 个实质修改日期。下一次实际商品更新与 Blog 发布时，分别核对地图、变更检测和发送回执。[Bing 的 IndexNow 说明](https://www.bing.com/webmasters/help/indexnow-0z209wby)

裸域 `http://supplychainsai.com/headphones/?page=2` 实测仍为 200，带 `www` 的 HTTP 地址为 301，直接转去保留路径与参数的 HTTPS 正式网址。测试子域的 CNAME 和归属验证 TXT 均查询不到。现有云开发身份能读取网关日志，但 DNSPod 明确拒绝它读取这个域名的记录，独立授权仍待完成。先给测试子域验证证书和一跳 301，再安排正式域名。[DNSPod 授权范围](https://cloud.tencent.com/document/product/598/99243)

## 12 月 9 日，官网地图、搜索数据与提速复查

[官网总地图](https://supplychainsai.com/sitemap-index.xml) 和两份子地图均可读取。静态地图列出 580 个地址。Blog 地图列出首页和 9 篇已发布文章，两份地图没有重复网址。9 篇文章均带真实修改日期。静态地图中没有修改日期，验收用的 528 件商品快照也没有公开版本变更时间。商品地图随公开商品网页交付更新。现有代码只在有真实公开版本时间时输出 `lastmod`，即给搜索引擎看的最后修改日期。下一次实际商品变更时应同时验收网页、日期和地图。若日期仍缺失，追查商品发布记录怎样传到地图。[静态地图](https://supplychainsai.com/sitemap-0.xml) · [Blog 地图](https://supplychainsai.com/blog/sitemap.xml)

Google 继续读取 `robots.txt` 公布的总地图。已有 Search Console 提交记录，旧的 Google sitemap 通知接口已退役。Bing 另有 IndexNow，可通知新增、更新或撤下的具体网址。仓库的 `scripts/indexnow.mjs` 已能比较两份地图，通过五项针对性测试。当前尚无官网验证文件、定时运行及 Bing 接收回执的验收记录。启用前应以一篇实际发布的文章和一件实际更新的商品验证，观察同一变更重跑时是否只通知一次。Google 收录以网址检查为准，Bing 通知以接收回执为准。[Google 地图说明](https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap) · [Google 旧通知接口退役说明](https://developers.google.com/search/blog/2023/06/sitemaps-lastmod-ping) · [Bing 提交通知](https://www.bing.com/webmasters/help/URL-Submission-62f2860b)

本轮没有读到更新的搜索平台报表。最近可核对的 Google 读数截至 11 月 27 日，10 月 14 日起共 123 次展示、3 次点击，点击率约 2.4%。同一份较早的原始导出中，10 月 22 日至 11 月 4 日为 29 次展示、2 次点击，11 月 5 日至 18 日为 63 次展示、1 次点击。早期曝光增加，点击样本仍小。较早导出中的耳机目录和 AI 商品目录各 17 次展示、0 点击，平均位置分别为 19.0 和 55.35。这支持优先复核耳机目录对应的采购词。五条历史 4xx、视频是否被收录、Core Web Vitals 的访客数据，以及 Bing 警告的新进度，均以日后读到的新报表为准。官网独立工厂观看页本轮返回 200，网页可读。

从 Search Console 导出搜索词和网址一起出现的数据，记录日期、展示、点击、平均位置。用 `scripts/seo-opportunities.py` 读取。它也能分别读取关键词和网页的 CSV，但两张表不能推导出哪个词匹配了哪个页。把 GEO 买家问题拿来找候选意图。比如实际耳机采购词若把买家带到泛目录，而目录排名靠后，先核对现有耳机目录和 OEM 服务页入口能否满足需求。排名已靠前且展示足够的词，再逐个核对搜索结果的标题和意图。文章正文和现有网址按本轮要求保留。[买家意图安排](BLOG-BUYER-INTENTS.zh-CN.md) · [Google 搜索数据接口](https://developers.google.com/webmaster-tools/v1/searchanalytics/query)

线上 AI 商品目录仍使用 60,278 字节的目录样式，原公共样式为 102,102 字节。两版对照用的是同一商品数据。浏览器验过 12 个商品入口与询盘入口。本轮另用发布候选包、本机 Chrome、390 像素移动视口对首页和 AI 目录各测五组，交替延后一个 67,227 字节的校验脚本约 300 毫秒。延后组两页都能在脚本读完前显示内容，首批内容显示中位数首页为 52→52 毫秒，AI 目录为 36→24 毫秒。这些是本机诊断值。下一批先验静态压缩和首图请求等待，脚本拆分按筛选与询盘点击的实际响应来决定。核心内容显示时间降低 30% 仍待同条件的整页验收。[已发布的样式和对照过程](LEADS-AND-SPEED-EXECUTION-2026-12-01.zh-CN.md) · [本轮脚本延时原始测量](evidence/checkout-validation-script-timing-2026-12-09.json)

裸域 HTTP 的 `/headphones/?page=2` 实测仍为 200。带 `www` 的 HTTP、HTTPS 均返回 301，转去 HTTPS 裸域并保留目录与参数。测试子域仍未验收。腾讯云 CLI 的单次授权链接到期时未收到回调，未生效独立凭证。下一步先确认 DNSPod 的域名记录权限、测试子域当前归属验证值和证书。确认测试子域 HTTPS 正常且 HTTP 一跳转去同一路径后，才处理裸域。

## 11 月 30 日，复查 Bing、Google 和官网

在已有的 Chrome 重新登录 Bing，Site Explorer 显示 156 个已收录、0 个错误、10 条警告、191 个排除。展开目录后，读取到下列十个地址，并对每个地址向官网发出 GET。

| 地址 | Bing 抓取记录 | 官网现状与处理 |
| --- | --- | --- |
| `/login` | 被 robots.txt 阻止，索引检查显示已收录 | 200，HTML 已有 `noindex,nofollow` |
| `/register` | 被 robots.txt 阻止，索引检查显示已收录 | 200，HTML 已有 `noindex,nofollow` |
| `/admin` | 被 robots.txt 阻止，索引检查显示已收录 | 200，HTML 已有 `noindex,nofollow` |
| `/teardown-lab` | 11 月 21 日 404 | 404，旧内容已按发布配置隐藏 |
| `/teardown-lab/lofree-flow-2-keyboard` | 9 月 28 日 404 | 404，旧内容已按发布配置隐藏 |
| `/teardown-lab/oladance-ows-pro` | 9 月 27 日 404 | 404，旧内容已按发布配置隐藏 |
| `/teardown-lab/clicbot-modular-robot` | 10 月 30 日 404 | 404，旧内容已按发布配置隐藏 |
| `/blue-ocean/lumicogni-desktop-ai-hologram` | 10 月 16 日 404 | 404，旧内容已按发布配置隐藏 |
| `/blue-ocean` | 9 月 20 日 404 | 404，旧内容已按发布配置隐藏 |
| `/blog` | 11 月 4 日 404 | 308 到 `/blog/`，目标 200 |

代码为前三个入口增加精确的抓取例外，让搜索引擎能读到已有的 `noindex`。带尾斜杠及更深的路径仍然受原有抓取规则限制，登录鉴权由原有应用及 API 执行。回归先确认旧规则挡住 `/admin`，再验证新规则、索引检查、公开页面清单及 IndexNow，共 24 项通过。部署后还要验证生产 `robots.txt` 和三页的 `noindex`，待 Bing 重抓后查看索引状态。另一次公开商品图片说明检查仍为 27 张图、0 张缺少 `alt` 属性。 [Bing 站点浏览器](https://www.bing.com/webmasters/siteexplorer?siteUrl=https%3A%2F%2Fsupplychainsai.com%2F) · [Bing 的永久移除说明](https://www.bing.com/webmasters/help?topicid=37c07477)

Google 网页索引报告截至 11 月 27 日，已收录 560 个地址，未收录约 1,030 个。五个历史 4xx 条目的验证仍在进行。10 月 14 日至 11 月 27 日的网页搜索数据为 123 次展示、3 次点击。手机与桌面的真实访客速度报告截至 11 月 28 日仍缺样本。 [Google 网页索引](https://search.google.com/search-console/index?resource_id=https%3A%2F%2Fsupplychainsai.com%2F)

CloudBase 网关显示，`www` 使用 `seo-canonical-redirect`，裸域同时接受 HTTP 和 HTTPS。带参数的裸域 HTTP 与 HTTPS GET 都返回 200，正文摘要一致，页面声明 HTTPS 目录为正式版。带 `www` 的 HTTP 返回 301 并保留路径和参数。测试子域仍返回 NXDOMAIN。当前环境凭证可以读取网关，DNSPod 拒绝了记录读取，证书接口没有接受凭证。 [Google 转址说明](https://developers.google.com/search/docs/crawling-indexing/301-redirects)

## 11 月 27 日，官网复核与未完事项

正式网站的总地图、商品及公开页面地图、Blog 地图分别读到 HTTP 200。总地图包含两个子地图。静态地图 580 个地址，目前没有 `lastmod`。Blog 地图 5 个地址，其中 4 个带更新时间。网站地图列出官网提供的页面，搜索平台的入库进度以各自控制台为准。

| 项目 | 最新确认与下一步 |
| --- | --- |
| Google 各项报表 | 已核对的控制台读数仍见 11 月 24 日记录。本轮未取得最新报表。先按实际网址跟踪五张图片复查、独立视频页的收录和代表商品的抓取，再刷新搜索表现、地图和体验报告。 |
| Bing 网站浏览器 | 上次显示 9 条警告，单独的 7 页扫描有 1 条图片说明警告，两份报告的计数各自保留。需要网站浏览器的导出或逐条网址，才能核对旧记录、当前状态码和抓取规则。 |
| 裸域 HTTP | 洛杉矶与弗吉尼亚海滩均确认裸域 HTTP 返回 200，带 www 则返回 301 并保留 `/headphones/?page=2`。测试子域在这两地均返回 NXDOMAIN。后台尚未见协作者的测试域名配置页面。接通测试子域并验收后再安排主域。 [裸域探测](https://api.globalping.io/v1/measurements/2RjO9LYoeakDwDftD00021ZlY) · [www 探测](https://api.globalping.io/v1/measurements/2yX3nYayqnRnFSwcd00021ZlY) · [测试子域 DNS](https://api.globalping.io/v1/measurements/2A4OMGIbez1wdQlSo00021ZlW) |
| IndexNow | 已实现读取商品和 Blog 的正式变更、核对 HTML 和提交前检查。14 项本地测试通过。用观察模式读取真实官网并保存了 532 条内容基线，其中商品 528 条、文章 4 条，产生 0 条外部提交。尚缺线上验证文件和运行任务配置。 |
| 美国访问 | 恢复独立静态 CDN 试验安排。先对同一份公开资源比较美国东西部的源站、边缘冷缓存和热缓存。 [试验范围及验收](07-overseas-static.zh-CN.md) |

## 11 月 24 日，逐个核对 Google 和 Bing 的报表

### Google Search Console

| 报表 | 实际读数与处理 |
| --- | --- |
| 概览、洞察、搜索表现、成就 | 搜索表现截至 11 月 21 日。10 月 14 日以来 98 次展示、3 次点击、平均排名 27.1。洞察当前显示 0 次点击，成就进度 3/5。样本仍不足以判断趋势，点击也没有与收到的询盘对上。 |
| 网页索引、网址检查 | 11 月 16 日汇总为 529 个已收录、989 个排除。其中 960 个「已抓取但未收录」地址是图片，另有历史图片错误及正常的转址、重复版本、私有页面排除。五张旧故障图已在官网读回，Google 的复查仍待结束。独立观看页本次正式索引检查仍显示未收录，未识别到引用地图，官网地图内实际有这个地址。11 月 24 日实时检查确认页面可以抓取、允许收录。 |
| 视频 | 汇总更新至 11 月 23 日，0 个收录、2 个排除。打开明细发现两条仍是首页与 OEM 页的附带视频。独立观看页 11 月 18 日的实时检查显示发现视频，当天已申请一次收录。11 月 24 日的实时检查只显示面包屑增强项，未显示视频检测结果。先看观看页的正式网页索引与后续视频索引，再决定是否需要改页面或媒体。 |
| 网站地图 | 总地图读取成功，共发现 584 个网页。在线 XML 中含静态 580 个、Blog 4 个及独立观看页的媒体信息。 |
| 移除 | 临时移除报告近六个月没有申请。当前没有需要隐藏的公开搜索结果。 |
| Core Web Vitals | 截至 11 月 22 日，手机、桌面均缺真实访客样本。继续用同地区、同网络条件的实验数据判断性能改动。实验数据和真实访客报告分别记录。 |
| HTTPS | 截至 11 月 23 日，Google 报表里可用的 HTTPS 样本无问题。另测裸域 HTTP 仍返回 200，Bing 也记录了这个重复入口。 |
| 面包屑 | 截至 11 月 22 日，9 项有效、0 项无效。 |
| 人工处置、安全问题 | 两项均显示无问题。 |
| 链接 | Google 报表记录 4,369 条站内链接。耳机目录 1,731 条，有线耳机筛选网址 521 条。外链栏没有记录。 |
| 搜索生成式 AI 表现 | 独立报表从 10 月 14 日到 11 月 21 日共 13 次展示，页面明细可见首页、耳机目录、Blog 与案例页。 |
| 设置、抓取统计 | robots.txt 显示有效。打开抓取统计，11 月 22 日的报表为近 90 天约 3,450 次抓取、平均响应 1.38 秒、无主机故障，其他 4xx 与 404 分别少于 1%。商家运输与退货策略均为 0，本网站以询盘成交。AI 设置继承主属性。 |

[Google 网页索引](https://search.google.com/search-console/index?resource_id=https%3A%2F%2Fsupplychainsai.com%2F) · [独立观看页索引检查](https://search.google.com/search-console/inspect?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&id=K86ushfQKvGIRKblWO0WVw) · [Search Console 各报告](https://support.google.com/webmasters/answer/9133276)

### Bing Webmaster Tools

| 报表 | 实际读数与处理 |
| --- | --- |
| 首页、搜索表现、AI 表现 | 搜索表现的 8 月 24 日至 11 月 23 日窗口为 0 展示、0 点击。AI 表现同一窗口为 0 次引用、平均 0 个引用页。 |
| 网站浏览器、网址检查 | 网站浏览器显示 130 个已收录、0 个错误、9 个警告、209 个排除。按旧 404/410 筛选看到一条 Blog 目录，抓取时间 11 月 4 日。Bing 的索引记录仍报 4xx。官网直接访问同一地址返回 200，11 月 24 日 Bing 实时检查也确认该地址可收录，未发现 SEO/GEO 问题。9 个警告尚未全部对到具体网址。 |
| 网站地图、网址提交 | 总地图读取成功并发现 584 个网页，静态地图发现 580 个。手工网址提交面板有 2 条历史记录。 |
| IndexNow、建议 | 建议页明确列出未接 IndexNow、外链不足、两条重复简介。重复明细中的网址是同一首页的 HTTP 和 HTTPS 版本。先修裸域转址，首页文案不会消除两版本并存。 |
| 外链、关键词研究 | 外链没有可用数据。关键词研究是按关键词查需求的工具，此次打开了报表，未做业务词分组研究。 |
| 站点扫描 | 扫完首页、耳机目录、案例、OEM、Blog、工厂观看页和一件商品，共 7 个正式网址。0 个错误、1 条图片替代文字警告。警告只涉及儿童有线耳机商品页，见下方复核。 |
| 抓取控制、屏蔽网址 | 抓取速度在默认设置。屏蔽列表为零条。 |
| robots.txt 测试器、验证 Bingbot | 打开两个工具。规则测试器初次加载显示零项，尚未在该界面对具体网址复测。验证 Bingbot 需要输入爬虫 IP，用于追查日志里的请求身份。 |
| 版权通知、用户管理、Clarity | 没有版权通知。当前账号可查看管理页。Clarity 尚未接入，是可选的访客行为记录工具。 |

[重复简介的两个网址](https://www.bing.com/webmasters/seoreports?siteUrl=https%3A%2F%2Fsupplychainsai.com%2F&ruleId=117) · [Bing Webmaster 指南](https://www.bing.com/webmasters/help/bing-webmaster-guidelines-30fba23a)

Bing 的图片警告只给出商品页，没有列出对应图片。下载这七页的初始 HTML，172 个图片标签都有 `alt` 属性。用后台无头 Chromium 分别按手机和桌面打开被点名的商品页，两次都读取到 27 个图片标签，主商品图有说明，6 个缩略图由各自按钮的文字标签说明用途。点击缩略图后仍无缺少 `alt` 的图片。空 `alt` 让读屏跳过重复的图标或按钮内图片，保留这个行为。当前证据没有复现 Bing 所说的属性缺失，也不足以确认它的触发原因。 [Bing 警告明细](https://www.bing.com/webmasters/sitescan?siteUrl=https%3A%2F%2Fsupplychainsai.com%2F&scanName=Public%20SEO%20audit%202026-11-24&issueType=SEO013_ImgAltExists_Failed&id=8142605d-2f57-4d77-bea4-1561128284c0) · [W3C 装饰图说明](https://www.w3.org/WAI/tutorials/images/decorative/)

### 本次仓库改动与仍需完成的事

- 全站菜单的筛选链接新增 `nofollow`，向搜索引擎提示少抓这些带筛选参数的地址。买家点有线耳机仍进入原来的筛选结果，正式分类与分页链接保持普通可抓取链接。新检查在旧代码上失败，修复后 15 项菜单测试通过。用 528 件公开商品快照构建本地网站，通过 589 份 HTML 的构建检查，两份地图文件与之前的候选完全相同。实际用桌面 Chromium 和手机 WebKit 点击链接并核对目标、属性和正式网址。上线后观察链接及抓取变化。 [Google 对筛选网址的说明](https://developers.google.com/crawling/docs/faceted-navigation)
- 裸域 HTTP 的 301 在腾讯云域名入口处理。先在仅供测试的子域核对跳转、路径、参数、证书与现有业务路线，再安排生产切换。 [腾讯设置与测试说明](03-discovery-and-urls.zh-CN.md)
- Bing IndexNow 的下一步是提供同域验证文件并把通知接到实际对外生效的商品和文章变化。仅传变化地址，重复交付和代码回退不重报。有一次正式平台回执后再启用，由 SEARCH-2 记录。 [IndexNow 协议](https://www.indexnow.org/documentation)
- 扩大实际搜索效果须完成业务词与页面的对应、根据真实曝光和点击调整内容、取得相关行业来源的自然引用，并把自然搜索访问与后台实际收到的询盘对上。当前只有少量搜索访问能证实。商品增强展示只使用业务已公开的真实报价、评价等信息。 [Google 搜索优化指南](https://developers.google.com/search/docs/fundamentals/seo-starter-guide)

## 11 月 24 日较早一次复查

Google 网页索引汇总仍截至 11 月 16 日，529 个已收录、989 个排除。五张旧 4xx 图片仍待 Google 复查，失败 0。视频汇总仍截至 11 月 19 日，0 个收录、2 个排除，理由是视频不在观看页。安全问题和人工处置报告均显示无问题。网页搜索数据已覆盖至 11 月 21 日，累计仍为 98 次展示、3 次点击，平均位置 27.1。 [Google 索引报表](https://search.google.com/search-console/index?resource_id=https%3A%2F%2Fsupplychainsai.com%2F) · [Google 搜索表现](https://search.google.com/search-console/performance/search-analytics?resource_id=https%3A%2F%2Fsupplychainsai.com%2F)

从正式域名读取 robots.txt、地图索引和两个子地图。静态地图 580 个网址、Blog 地图 4 个。抽查首页、耳机目录及第二页、案例页、独立视频页和全部四个 Blog 地址，九页都直接返回 200，声明自身为正式网址，允许收录。观看页和地图使用同一首选视频地址，封面返回 200，视频分段请求返回 206。对照已验收的静态包，580 个可收录页面的完整标题和简介均无空值或完全重复。在静态包里无法解析的站内链接只有由独立服务提供的 Blog 入口，已在线上验证。 [官网地图](https://supplychainsai.com/sitemap-index.xml) · [独立观看页](https://supplychainsai.com/videos/factory-overview/)

本次再次确认两项仍需处理。主域 HTTP 实际返回 200，两个 www 入口均 301 并保留路径和查询参数，独立试验域名仍无 DNS 记录。两款耳机官网仍展示来源数据里的矛盾规格，须由商品负责人核实正确值后再更新。搜到这些状态并无新的网站抓取故障，也未重新提交 Google 复查。 [域名处理](03-discovery-and-urls.zh-CN.md) · [两款商品的规格与来源](04-product-results.zh-CN.md#11-月-21-日核对商品标题和公开规格)

## 11 月 23 日复查 Google 与正式官网

Search Console 的网页索引报表仍截至 11 月 16 日，529 个已收录、989 个排除。八类数量未变。五张历史 400 图片的复查仍是待处理 5、失败 0，Google 显示的最后抓取日期仍在 11 月 3–7 日。官网发布后完整读回五张旧 400 图和一张旧 404 图，均为 HTTP 200，与验收时的文件摘要相同。北京时间 11 月 22 日 16:29 至 23:23 的两段腾讯网关查询没有返回符合已知 Googlebot 条件的请求。Google 的复查仍以后台结论为准。 [Google 复查详情](https://search.google.com/search-console/index/validation?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&item_key=CAMYNCAC)

网页搜索数据更新到 11 月 20 日，累计 98 次展示、3 次点击，平均位置 27.1。11 月 19 日为 95 次展示、3 次点击，平均位置 26.8。新报表多 3 次展示，点击数持平。实际访客速度报告更新到 11 月 21 日，手机和桌面都缺少足够样本。 [本轮读数和官网验收](evidence/googlebot-and-detail-request-timing-2026-11-22.json)

### Google 的抓取统计还记着哪些错误

抓取统计截至 11 月 20 日，约 3,360 次请求，平均响应约 1.4 秒。图片占 41%，脚本占 31%，网页正文占 26%，样式占 2%。Google 的主机报告显示近 90 天无主机故障。同一份报告仍记着 10 次其他 4xx 和 5 次 404，两类均少于 1%。报告里的 200 占比作了取整。 [Google 抓取统计口径](https://support.google.com/webmasters/answer/9679690)

逐项打开「其他 4xx」的样本。除了索引报告里的五张图，还有 11 月 8–9 日记录的两份站点图标、耳机目录、有线耳机筛选网址和一件商品。11 月 23 日从官网把这五份响应完整下载，全部返回 200。有线耳机筛选网址与耳机目录返回同一份 HTML，页面把耳机目录声明为正式网址。商品页保留自己的正式网址。抓取统计的 404 样本中，旧图标地址与旧图片地址也已取回完整文件。程序历史能确认 `.ico` 文件是在 11 月 19 日补回的。查腾讯网关 11 月 8–10 日的历史记录时，官网域名未返回可用于比对的记录，因此另外五次旧 4xx 当时怎样触发仍无法确认。 [逐地址响应和报告日期](evidence/google-crawl-status-2026-11-23.json) · [补回图标的提交](https://github.com/vibelingan/channel/commit/8ca8b0e4)

北京时间 11 月 22 日 23:23 到 23 日 00:47 的追加日志查询没有发现匹配 Google 官方地址范围的 Googlebot 请求。新版本上线后，再从公网打开这十个曾报 4xx 的地址及旧 404 图片，逐一核对响应内容，全部返回 200。Google 是否验证修复，以 11 月 16 日开启的复查任务为准。 [官网发布验收](https://github.com/vibelingan/channel/actions/runs/45041335960/artifacts/14763332786) · [原复查任务](https://search.google.com/search-console/index/validation?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&item_key=CAMYNCAC)

## 11 月 22 日，核对商品更新时间怎样进入网站地图

官网的静态地图有 580 个页面地址，其中 528 个是商品，当前都没有 `lastmod`。这个字段告诉搜索引擎该页面的内容上一次何时真正改变。官网已验收的快照包含 528 件商品的公开版本，但没有可信的历史变更日期。现有程序会在收到可信日期时写入商品 HTML 和地图，所以留空符合这批数据的实际情况。Google 还没有抓取的商品不能归因于这一点。 [正式网页归档](https://github.com/vibelingan/channel/actions/runs/44985497074) · [Google 对地图日期的要求](https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap)

发布前原先只核对商品网址是否出现在地图。现在用已经渲染的商品页核对同一个网址在地图里的更新时间。日期缺失、对不上，或给日期未知的商品填入新日期，构建都会失败。检查在构建机执行，全程复用已经生成的文件，访客打开网页不会增加请求。使用两件仅供本机测试的商品实际构建两次，一件带有明确变更时间，两次均只有该网址写入同一时间。用官网完整快照构建，589 份 HTML 及地图均通过，静态地图与当前正式版逐字节相同。未为测试修改公开商品。

## 11 月 22 日，逐页核对有线耳机筛选地址和真实点击

Google 同时收录了耳机主目录和菜单里的「有线耳机」筛选网址。后者最后一次由手机爬虫抓取是 11 月 13 日。Google 显示网站指定耳机主目录为首选地址，但 Google 给筛选页保留了自己的索引。它在 10 月 14 日至 11 月 19 日获得 4 次展示、0 次点击。八类排除汇总仍停在 11 月 16 日，529 个已收录、989 个排除。 [筛选地址检查](https://search.google.com/search-console/inspect?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&id=kH02F8OspaH9ka-Ml5irpg) · [耳机主目录检查](https://search.google.com/search-console/inspect?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&id=XZzvx2JSADt5ny5W6pzT8g)

同一期间全站 95 次展示、3 次点击。首页 19 次展示、一次点击；一件商品 11 次展示、一次点击；Blog 列表 4 次展示、一次点击。Search Console 的点击是搜索结果里的点击，当前记录未与转化或询盘关联。最近七天的对比仍见下方。 [按网页的搜索表现](https://search.google.com/search-console/performance/search-analytics?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&breakdown=page) · [逐页证据](evidence/earphone-filter-index-2026-11-22.json)

本次再次从外网完整读取五张历史 4xx 图片，全部返回 200，字节与此前已验收版本一致。Google 复查仍是待检查五张、失败零张。网站修复已经读回，Google 对这五个网址的复查结果仍待更新。 [原复查任务](https://search.google.com/search-console/index/validation?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&item_key=CAMYNCAC) · [图片响应与筛选核对](evidence/earphone-filter-index-2026-11-22.json) · [分类网址处理](03-discovery-and-urls.zh-CN.md#11-月-22-日核对-google-单独收录的有线耳机筛选地址)

## 11 月 22 日，确认五张图的复查状态和 Bing 更新

重新打开同一个官网属性。Google 仍用 11 月 16 日的页面索引报表，529 条已收录、989 条排除。五张历史 4xx 图片是 5 条待处理、0 条失败，Google 列出的最后抓取仍为 11 月 3–7 日。官网重读六张历史故障图，包括这五张和另一张旧 404 图，均为 200，完整摘要与验收版本一致。腾讯网关在北京时间 09:56:39–10:17:55 的新增查询窗口里，没有匹配到通过官方地址范围校验的 Googlebot。这个窗口只作为近期观察。 [平台与网站证据](evidence/search-and-stylesheet-followup-2026-11-22.json)

HTTPS 报告更新到 11 月 21 日，列出 9 个 HTTPS 地址和 0 个非 HTTPS 地址。官网裸域 HTTP 的永久跳转仍需独立验收。视频报告截至 11 月 19 日的两条排除记录来自网站首页和 OEM 页。独立观看页的播放器与地图现在指向同一个可分段读取的视频，封面正常返回，实际请求前 1,024 字节返回 206。视频首次公开日期仍无可核对的来源，网页保留视频地图，暂不发带猜测日期的结构化数据。 [视频日期核查](05-video-and-content.zh-CN.md#11-月-21-日回查首次公开日期) · [线上读取证据](evidence/search-and-stylesheet-followup-2026-11-22.json)

Google 搜索表现仍是 10 月 14 日至 11 月 19 日共 95 次展示和 3 次点击。Bing 地图比上次多了一次成功读取，11 月 20 日再次识别 584 个网页地址。Bing 8 月 22 日至 11 月 21 日的展示与点击均为零。本次没有重新提交地图或已有的复查。 [报告范围及日期](evidence/search-and-stylesheet-followup-2026-11-22.json)

## 11 月 22 日，核对真实 Googlebot 的新请求

北京时间 02:24:56–09:17:09，向腾讯网关查询官网同一域名的 Googlebot 请求。用 Google 的地址范围和浏览器标识核实了 59 次，全部为 200，包含 51 次脚本和样式请求、4 次分类网页请求、3 次 robots.txt 请求及 1 次其他请求。五张历史故障图和 12 个待查网址未出现在这段日志里。现有复查保持 5 张待处理、零失败，最后抓取日期仍是 11 月 3–7 日。

在已登录的 Search Console 再查看同一个官网属性。索引仍停在 11 月 16 日，529 个已收录、989 个排除。11 月 19 日地图读取成功，静态地图包含 580 个网页，合计包括 Blog 的地图索引包含 584 个网页和一个视频。搜索展示仍为截至 11 月 19 日的 95 次及 3 次点击。 [本轮日志和报表数字](evidence/google-media-aliases-and-latency-2026-11-22.json) · [Googlebot 验证方法](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests)

## 11 月 22 日，将 Google 的 960 张图与当前网页对上

用已验收的 589 份 HTML 逐个查找 Google 清单中的图片编号。960 个编号全部仍出现在实际图片标签里。250 个保留了 Google CSV 中的官网地址，另外 710 个在当前网页中通过腾讯云服务域名引用。部分同时给浏览器提供不同宽度。取其中 11 张，通过各自官网地址和腾讯云地址完整下载，22 个请求均返回 200，同一张图在两个地址的摘要逐一相同。

Google 支持用其他域名提供图片。同一张图可以有原地址、腾讯云服务域名和不同尺寸。现有样本说明两个域名都能正常交付图片，迁移图片域名本身没有依据能改善商品页收录。商品网页是否入索引，与图片是否出现在 Google 图片搜索，分别看各自的结果。 [逐项计数及双域名实测](evidence/google-media-aliases-and-latency-2026-11-22.json) · [Google 图片搜索要求](https://developers.google.com/search/docs/appearance/google-images)

这份 989 条的报表里，960 条是已抓取、尚未收入网页索引的图片。其余 29 条包括 12 个已发现的网页、5 个历史 4xx 地址、1 个历史 404 地址、4 个跳转入口、5 个指向正式网址的重复版本、1 个按规则限制抓取的入口及 1 个曾有禁止收录信号的地址。优先复查 12 个待查网址中应当收录的网页、历史故障地址和已开放的 Blog；有意跳转和重复网址继续指向正式版本。

北京时间 08:09:51–09:09:37，腾讯网关对其中 19 个在跟踪的准确地址共记录 35 次请求，全部返回 200，未核实到 Googlebot 的来源。这个时段仍没有新的 Google 复查回执。 [本轮网关记录](evidence/google-media-aliases-and-latency-2026-11-22.json) · [Google 的网页索引报告说明](https://support.google.com/webmasters/answer/7440203)

## 11 月 22 日接着核对实际请求

在同一 Search Console 属性重新导出完整 CSV。「已抓取但未收录」的 960 条全部是商品图片，与 11 月 20 日的 960 条相同。与更早的 959 条对照，多出的地址也返回 200 和 80,590 字节的完整 WebP。网页版汇总仍为 529 已收录、989 未收录，另有 12 个「已发现但未收录」地址。五张历史 4xx 仍为待 5、失败 0。网页搜索截至 11 月 19 日累计 95 次展示、3 次点击。 [实际网络和验证记录](evidence/portfolio-dialog-images-2026-11-22.json)

北京时间 07:19:26–08:09:50，限定五张历史故障图、12 个待收录地址、视频观看页和一篇文章，三个时间段读取到 68 条请求。全部为 HTTP 200，没有命中查询上限。请求来源和标识交叉检查后，这批记录里没有核实到普通 Google 爬虫。本次云网关观察只说明所读请求的响应。Google 的复查和索引结果仍以 Search Console 自己的日期为准。 [本轮日志汇总](evidence/portfolio-dialog-images-2026-11-22.json) · [Google 爬虫来源核对](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests)

## 11 月 22 日，读回历史 4xx 与工厂观看页

同一 Search Console 属性的网页索引报表仍截至 11 月 16 日，显示 529 个已收录、989 个排除、八种原因。五张历史 4xx 图片的确认任务始于 11 月 16 日，当前待检查五张、失败零张，最后抓取仍在 11 月 3–7 日。官网再完整读取五张图和另一张旧 404 图，全部返回 200，字节与前次修复后一致。腾讯网关限定 19 个关注地址读取三段日志，取得 123 条匹配请求，均返回 200。这 123 条里没有核实到普通 Google 爬虫访问。第一段接近查询返回上限，本次结论只覆盖实际读到的记录。 [Google 原确认任务](https://search.google.com/search-console/index/validation?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&item_key=CAMYNCAC) · [按网址及时间的证据](evidence/site-performance-and-watch-2026-11-22.json)

视频报告截至 11 月 19 日，索引零项、排除两项。工厂观看页单独检查为“已发现，尚未编入索引”，Google 显示经两个地图入口发现，最后抓取仍为空。真实访客性能报告截至 11 月 20 日，手机和桌面仍都缺使用样本。实验室补测九类页面的结果另见[54 次官网 Chrome 测量](06-page-performance.zh-CN.md#11-月-22-日九类官网页面的手机和桌面复测)。

## 11 月 22 日，对比最近两周的网页搜索

重新读取 Google Search Console 同一个网站属性的「网页搜索 → 日期」，以报表显示的最后一天 11 月 19 日为止，再往前比较两段各七天。11 月 6–12 日有 **36 次展示、1 次点击**。11 月 13–19 日有 **27 次展示、0 次点击**。最近一周少了 9 次展示和 1 次点击。三个月视图目前仍是 95 次展示、3 次点击。早期收录数与累计展示已有增加，最近两周样本仍小，两段的差异无法单独归因于某次网站改动。 [每日原始数值](evidence/google-web-sevens-2026-11-22.json) · [Google 网页搜索报告](https://search.google.com/search-console/performance/search-analytics?resource_id=https%3A%2F%2Fsupplychainsai.com%2F)

## 11 月 21 日，核对待收录商品是否有站内入口

从已验收发布包的初始 HTML 检查了 528 个商品。每件商品都能从分类页直接点开，并在静态网站地图中。此前从 Google 逐个检查、仍未收录的八件商品也有这些入口。对两件显示“Google 未知”的商品，又从官网读取完整页面，均返回 200、可收录。两件的标题和公开规格各有一处实际矛盾，已经记下准确网址和核对项。Google 的历史 4xx 是另一组图片请求，继续沿用原复查任务。 [官网商品发现和内容证据](evidence/product-discovery-and-copy-2026-11-21.json) · [两件商品的核对项](04-product-results.zh-CN.md#11-月-21-日核对商品标题和公开规格) · [Google 页面索引状态解释](https://support.google.com/webmasters/answer/7440203)

## 11 月 21 日下午从 Search Console 复查

新版地图已于 11 月 19 日成功读取。地图索引列出 584 个网页和 1 个视频，静态子地图列出 580 个网页和同一个视频。这里的数字是 Google 从地图里读出的地址。网页收录报告仍截至 11 月 16 日，显示 529 个已收录、989 个未收录。五张历史 4xx 图片的原复查任务仍是待检查 5、失败 0，沿用这次任务继续跟踪。 [Google 地图的统计口径](https://support.google.com/webmasters/answer/7451001) · [本次读取的网页索引报告](https://search.google.com/search-console/index?resource_id=https%3A%2F%2Fsupplychainsai.com%2F)

网页搜索沿用三个月视图，数据更新到 11 月 19 日。当日增加 2 次展示，累计 95 次展示、3 次点击。视频收录和真实访客性能报告仍截至 11 月 19 日，视频收录为 0，手机和桌面均缺足够样本。 [网页搜索表现](https://search.google.com/search-console/performance/search-analytics?resource_id=https%3A%2F%2Fsupplychainsai.com%2F)

核对实际发布包时发现 584 份页面通过菜单、页脚或按钮给出不带斜杠的耳机和 OEM 地址。官网同一条内容的短地址和正式地址均返回 200，页面头及地图均声明带斜杠的地址。把站内链接统一为 `/headphones/`、`/oem/`，保留 `#what-we-do`、`#process` 等段落定位及原有询盘入口。用现行 528 件商品的归档重新生成 589 页，逐页核对站内链接、图片、规范网址与结构化数据，旧写法的链接由 2,338 个降为 0，地图与 robots 文件逐字节一致。这项修正让站内链接和网站地图指向同一地址，Google 重新抓取后才有后续结果。 [Google 规范网址说明](https://developers.google.com/search/docs/crawling-indexing/consolidate-duplicate-urls)

官网和 Blog 的导航已通过线上验收，查看[正式链接的发布记录](03-discovery-and-urls.zh-CN.md#11-月-21-日官网和-blog-直接链接到正式目录与-oem-网址)。从官网接受发布的北京时间 15:53:08 到 17:15:36，再查网关对那 12 个旧报表地址、五张历史故障图、案例页和工厂观看页的访问，共匹配 13 条，全部为 200。按 Google 公布的地址范围及请求标识核对，这 13 条中没有可确认的 Google 普通爬虫访问。这个时段证明有成功的网站读取。Google 复查与收录沿用上面标明日期的报表。 [Google 核对爬虫来源](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests)

## 11 月 21 日晚，从原复查任务再次读回

直接刷新 11 月 16 日开始的同一任务，仍列出五张图待检查、零失败，最后抓取日期仍是 11 月 3–7 日。网页索引汇总截至 11 月 16 日，529 个已收录、989 个未收录、八种原因。网页搜索截至 11 月 19 日，95 次展示、3 次点击，点击率 3.2%。另查北京时间 17:15:36 至 18:01:18 的官网网关记录，对已跟踪的 19 个网址共有 22 次匹配请求，全部 200，其中没有可确认来自 Google 普通爬虫的请求。这个时间段没有新的 Google 复查证据。 [Google 原复查](https://search.google.com/search-console/index/validation?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&item_key=CAMYNCAC) · [搜索表现](https://search.google.com/search-console/performance/search-analytics?resource_id=https%3A%2F%2Fsupplychainsai.com%2F)

同日晚间补查北京时间 18:01:18 至 18:53:45 的网关记录。对同一组 19 个目标网址共匹配 7 条请求，均返回 200。以当时下载的 Google 官方爬虫 IP 名单与请求标识交叉核对，这 7 条均无可确认的 Google 普通爬虫访问。该时段没有新的 Google 重抓或复查结论。 同时从公网完整读取 Google 抓取统计给出的十个历史 4xx 地址。五张商品图、两个网站图标和三个网页均返回 200。七份图像与前次验收的完整摘要相同，三个网页仍声明原正式网址。早期具体请求未能从旧日志找回的部分，仍无法确定当时的触发原因。

约一小时后从已登录的 Search Console 再打开原验证。仍是待检查 5、失败 0，五个网址最近一次抓取仍停在 11 月 3 日至 7 日。网页索引报告仍截至 11 月 16 日，529 个网址收录、989 个排除。网页搜索截至 11 月 19 日，95 次展示、3 次点击。另查北京时间 18:53:46 至 19:26:33 的官网网关日志，限定 23 个重点路径，包括那十个历史 4xx 请求涉及的图标、网页和图片。共匹配 42 条请求，全部为 200，其中没有核实到来自 Google 普通爬虫的请求。继续沿用原先提交的验证。 [Google 的 4xx 验证详情](https://search.google.com/search-console/index/validation?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&item_key=CAMYNCAC)

北京时间 19:26:34 至 20:02:51 再看同一组 23 个重点路径。网关匹配 29 次请求，28 次为 200，一次网站图标请求记录为 499。这段日志没有核实到 Googlebot。上文 Search Console 的索引与搜索效果仍按原报表日期。 [本次网关读回](evidence/jxl-image-tail-2026-11-21.json)

## 五张历史故障图复查的观察条件

沿用 11 月 16 日在 HTTPS 官网属性发起的同一次复查。到 11 月 21 日所见状态是 5 个待检查、0 个失败。今天北京时间 11:02 至 12:21，五张图及工厂视频观看页的网关日志有 6 次成功请求，没有核实到 Googlebot。脚本减重版上线后，五张历史 4xx 图和一张旧 404 图已独立下载，均与修复后记录的字节一致。Google 通知、新的实际爬取或到常规复查点时，再在「索引 → 网页 → 因其他 4xx 问题被阻止 → 查看详情」读取原任务。Google 给出的通常耗时约两周，可能更久。 [正式站回读](https://github.com/vibelingan/channel/actions/runs/44864069637) · [Google 复查说明](https://support.google.com/webmasters/answer/7440203#see_validation_progress)

## 11 月 21 日上午逐网址复核

Google 汇总仍截至 11 月 16 日，529 个网址已收录、989 个未收录，五张历史 4xx 图的复查仍为待处理 5、失败 0。网页搜索截至 11 月 18 日，93 次展示、3 次点击。这次另逐条打开那份旧报告的 12 个例子。两件耳机商品已正式进入索引。当地早上约 6 点半，腾讯云网关分别记录 Googlebot 对这两个网址的真实 GET，均返回 200。逐网址结果是在案例导航新版上线前读取的。 [官网读回、Google 逐网址及浏览器原始数字](evidence/case-navigation-and-index-recheck-2026-11-21.json)

其余八件商品、Toys 和隐私页仍未收录。两件商品在 Google 存档检查中显示尚无记录，但 Google 的实时检查能读取并允许收录。官网分类的初始 HTML 中，全部十件商品原本就有普通链接，从首页最远三次可达。案例页也已被 Google 收录，随后才把官网链接的地址写法统一。记录“此前显示未知、后来已收录”的两件商品，不把旧汇总的 529 与两项逐网址结果合并成新的总数。


[11 月 20 日最新复查](REVIEW-2026-11-20.zh-CN.md#google-search-console-逐项结果)记录 529 个索引网址、93 次展示、3 次点击和完整的 960 条图片导出。下方继续保留各日的平台记录。


## 11 月 21 日重新查看搜索表现和具体网址

Google 网页搜索表现的统计截至 11 月 18 日。10 月 14 日以来仍是 93 次展示、3 次点击，平均位置 26.5。数据截止日未往前走，沿用已保存的两段七日对照。

在同一网站属性和日期范围内把搜索类型换成图片，Google 记录 1 次展示、0 次点击，页面报告将这次展示归到官网首页。视频搜索报告为 0 次展示、0 次点击。Google 图片搜索的展示数字与网页索引报告中那些未收录图片地址分别统计。Core Web Vitals 的手机和桌面都显示最近 90 天没有足够的真实使用数据。本站 Chrome 慢网测量继续用来判断具体改动的效果。 [Google 搜索表现统计口径](https://support.google.com/webmasters/answer/7576553) · [读回证据](evidence/package-browser-2026-11-21.json)

再次读取网页索引报告时，Google 仍显示数据截至 11 月 16 日，529 个网址已收录、989 个排除，其他 4xx 的验证仍为 Started。另从已验收的官网归档检查全部 528 个商品的初始 HTML。每件都在地图中，有单独的标题和描述、一个主标题，声明自己的正式网址，无禁止收录标记。四件有符合现行规则的官网单价标记，余下 524 件以普通网页交付。Google 已发现但未收录的十件商品也符合这些基础条件。从商品页正文没有找到通向其他商品的相关推荐链接。分类页已有普通商品链接，后续若补推荐，从确实属于同一采购场景的商品开始。这个发现还不能解释 Google 暂未收录的原因。 [已验收的官网归档](https://github.com/vibelingan/channel/actions/runs/44765827808/artifacts/14644617699) · [528 页核对记录](evidence/package-browser-2026-11-21.json)

WH3 发布后重新读取四个公开商品网址，均返回 200，每个商品的名称、官网单价、币种和一件起订条件与发布包中的商品摘要标记一致。此处确认的是官网发出的数据。搜索结果是否最终展示价格，由 Google 决定。 [四个商品的实际网址](evidence/package-browser-2026-11-21.json) · [Google 商品摘要规范](https://developers.google.com/search/docs/appearance/structured-data/product-snippet)

商品 `p-a627c46b-65f1-42c8-a75c-2893d62e877a` 的网址检查此次得到明确结果。Google 存档显示尚不知道这个地址。样品检查文章的 Google 存档仍显示旧的 `noindex` 排除，随后对这篇文章运行 Google 实时检测，界面显示当前网址可以访问并允许收录。两页实时从官网完整读取均为 200，有标题，声明自己为正式网址，也没有阻止收录的 HTML 或 HTTP 标记。文章能否在搜索结果里出现仍以 Google 的索引记录为准。Google 上已有的复查和抓取记录继续保留。 [实测证据](evidence/package-browser-2026-11-21.json) · [Google 网址检查](https://support.google.com/webmasters/answer/12482179)

2026 年 11 月 21 日再次打开视频排除详情。最新报表日期为 11 月 19 日，0 个视频已收录，2 个未收录。明细仍是首页工厂视频（上次抓取 11 月 16 日）和 OEM 页工厂视频（11 月 7 日）。新建的独立观看页不在这两条记录中。最新 Core Web Vitals 报表也更新到 11 月 19 日，手机和桌面仍显示真实使用样本不足。网页索引与普通搜索展示的统计日期和数字没有更新。 [Google 视频收录指南](https://developers.google.com/search/docs/appearance/video) · [官网独立观看页](https://supplychainsai.com/videos/factory-overview/)

HX10 网页已换新版后，独立读取其他 4xx 报告中的五张历史故障图。五张均返回 200，合计 408,452 字节，每张文件摘要与先前修复后保存的值一致。这次验证上线后的图片仍可打开。Google 的复查沿用已有任务，等待平台更新。

腾讯网关北京时间 11 月 21 日 00:17–05:18 的补查覆盖五张历史 4xx 图片及新观看页。独立观看页的十条请求全为 200，没有匹配 Google 公布的普通爬虫或检查来源。图片 46 条中有 42 条是 200。余下四条是对同一张照片额外指定 160 或 640 像素的请求，均为 503。官网实测回复“Requested image size is not prepared”，同一照片不带尺寸的原网址返回 200、69,280 字节 WebP。前后两版网页归档都没有给该照片写入这两个尺寸地址，日志中也没有确认是 Google 发起的请求。历史 400 是否通过复查以 Google 的结果为准。 [Google 爬虫来源核对](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests)

## 11 月 20 日复查网页索引

上午再次从已登录的官网属性核对。网页索引截至 11 月 13 日，528 个收录、988 个排除，其他 4xx 仍显示 5 个及复查已开始；网页搜索效果截至 11 月 17 日，85 次展示、3 次点击；视频索引截至 11 月 16 日，0 个已收录、2 个未收录。腾讯网关北京时间 01:09:07–09:03:09 内，按 Google 官方地址范围核实 33 个爬虫请求，33 个都返回 200。该时段没有发现五张历史 4xx 图片或工厂观看页的新请求，图片继续跟踪现有复查，视频仍等 Google 更新索引报告。 [Google 核对爬虫来源](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests)

用已登录的 Chrome 打开同一个 HTTPS 网站属性。汇总仍截至 11 月 13 日，已收录 528、排除 988。其他 4xx 一行仍显示 5 个、复查已开始。补查腾讯北京时间 11 月 19 日 23:02:16–23:59:52 的网关记录，这个时段未发现符合 Google 普通爬虫来源的请求。它只回答该时段有没有看到新的爬取证据。下一次有新报告日期、网址抓取记录、验证失败或网站新异常时，再对照具体地址。 [Google 页面索引报告](https://support.google.com/webmasters/answer/7440203?hl=en)

11 月 19 日深夜再次看官网的 Search Console。网页索引汇总仍截至 11 月 13 日，528 个已收录、988 个排除。其他 4xx 一行仍是 5 项，专项复查状态为 Started。独立访问五张历史错误图，完整响应继续与修复版本的摘要相同。从腾讯网关读取北京时间 19:58–23:02 的记录，只发现一条来源确认的 Google 爬虫请求，`/robots.txt` 返回 200。该时间段的日志没有显示五张图或工厂观看页被重新抓取。保留同一次 Google 复查，等平台给出更新的日期和网址结果。 [Google 页面索引报告](https://support.google.com/webmasters/answer/7440203) · [Google 爬虫来源核对](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests)

历史的另一条 404 是一张公开图片，Google 记录上次抓取是 11 月 8 日。本次按原地址读取整张图，返回 200、660,144 字节 JPEG，完整摘要为 `90ab9a23e2bcdbb9bf2037e7a3a95498f83ac3d1e9f491224b370710ac8f2876`。按准确路径查询腾讯网关北京时间 11 月 7–9 日的记录，没有找到当次请求。保留网站恢复可读与历史触发原因未证实这两项结论。

11 月 20 日再看官网网址属性的搜索效果，Web 搜索统计仍到 11 月 17 日，85 次展示、3 次点击。另查北京时间 11 月 19 日 23:59:52 到 20 日 01:09:07 的网关记录，没有发现符合 Google 普通爬虫来源的请求。新版商品图片接口发布后，五张旧 4xx 图片仍返回原来的完整字节。Google 的复查仍以同一个现有任务等待更新。[本次官网发布](https://github.com/vibelingan/channel/actions/runs/44574716950)

## 11 月 19 日晚间，从搜索后台和网站日志分别核对

Search Console 仍显示网页索引数据截至 11 月 13 日，528 个已收录、988 个排除。11 月 16 日启动的五张图复查仍是待验证 5、失败 0，表里的最后抓取仍在 11 月 3–7 日。视频报告截至 11 月 16 日，0 个已收录、2 个未收录。搜索表现截至 11 月 17 日，85 次展示、3 次点击。这次只读这四个页面，保留已经启动的 Google 复查。

从腾讯网关另查北京时间 13:00–19:58 内自称 Googlebot 的请求，再用 Google 公布的普通爬虫 IP 清单核对来源。两条均匹配，分别读取 `/robots.txt` 和静态地图，两条均为 200。这个时间范围里没有查到 Google 重抓五张旧故障图或新增观看页。网站能交付地图与复查完毕是两条证据，分别按实际记录更新。 [Google 核对爬虫来源方法](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests) · [证据](SEO-RETEST-2026-11-19.json)

## 11 月 19 日再次读回，Google 已处理新版地图

Search Console 现显示静态地图 `/sitemap-0.xml` 于 11 月 19 日读取成功，发现 **580 个网页和 1 个视频**。总地图 `/sitemap-index.xml` 同日读取成功，发现 **584 个网页和 1 个视频**。网页数量与官网实取一致，补齐了此前报告未显示的 43 个静态网页。视频这一列指地图里的发现数。视频能否从 Google 搜索结果打开，仍要看独立视频索引报告。网页收录与 4xx 专项复查沿用下文注明日期的最近结果。这次没有再提交地图或重启验证。 [Google 网站地图报告说明](https://support.google.com/webmasters/answer/7451001) · [脱敏记录](SEO-RETEST-2026-11-19.json)

同日北京时间 15 时段再读 Search Console。网页索引仍是 11 月 13 日的 528 个已收录、988 个排除。点入其他 4xx 的复查详情，11 月 16 日启动的复查仍是待验证 5、失败 0。官网另完整取回这五张 WebP，408,452 字节，各自摘要与修复后保存的值相同。视频报表仍是 11 月 16 日的 0 个已收录，官网播放器的分段读取仍返回 206。搜索报告仍覆盖到 11 月 17 日，85 次展示、3 次点击。这次只读报表，使用前次同一网站属性，未重复提交。 [官网与平台的状态如何看](https://support.google.com/webmasters/answer/7440203)

## 11 月 19 日 Search Console 更新，单独提交静态地图

重新打开官网的网址属性，Google 的总地图显示 11 月 19 日读取成功，发现 541 个地址。点开子地图找到差额来源。Blog 地图于 11 月 19 日读到全部 4 个地址，静态地图仍显示 11 月 15 日发现的 537 个地址。官网两份 XML 已完整核对，实际分别有 4 和 580 个。账面上少的 43 个地址全部来自静态地图。 [Google 地图报告](https://support.google.com/webmasters/answer/7451001)

本轮在同一个网址属性单独提交一次原有的 `/sitemap-0.xml`。Google 界面确认提交成功，报告出现该条目，提交日期是 11 月 19 日。它仍显示上次读取 11 月 15 日、发现 537 个地址。总地图的原有提交也在。下一次复查先看这条静态地图的读取日期和发现数，再看页面索引。 [官网静态地图](https://supplychainsai.com/sitemap-0.xml) · [本次记录](SEO-RETEST-2026-11-19.json)

同轮腾讯网关日志另查到北京时间 13:31:24 的 `/sitemap-0.xml` 请求。来源匹配 Google 公布的爬虫 IP 范围，官网返回 200、55,383 字节。独立完整读取这一地图得到相同字节数，XML 有 580 个网址。由此确认 Google 爬虫已取到文件，界面的发现数仍待处理结果更新。 [Google 的爬虫来源核验方法](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests)

网页收录汇总仍停在 11 月 13 日，528 个已收录、988 个排除。其他 4xx 那行仍有 5 项，状态为已开始复查。新一轮搜索表现截至 11 月 17 日，Web 搜索累计 85 次展示、3 次点击，点击率 3.5%，平均排名 26.4。较上次报表增加 2 次展示，点击数相同。视频索引报表截至 11 月 16 日，仍为 0 项已收录、2 项未收录。Core Web Vitals 更新到 11 月 13 日，手机和桌面仍没有足够真实访问数据。

## 11 月 19 日逐页读取官网，Google 已请求两份地图

从生产站的两个子地图得到 584 个网页，逐个完整读取。584 个都直接返回 200，响应是 HTML，有标题和 H1，也都把自己声明为规范网址。网页和响应头均没有禁止收录的指令。静态地图中的 528 个商品网址和现用公开商品接口完全一致，没有漏掉商品或遗留已撤回的网址。五张历史 4xx 图片按原网址再次完整读取，均返回 200，字节和上轮发布后的摘要一致。网站端验收覆盖的是这批页面和图片。

腾讯网关日志提供了另一条证据。查询 11 月 18 日 00:00 至 11 月 19 日 13:00 的北京时间，限定官网域名、GET 和自称 Googlebot 的请求，再用 Google 公布的爬虫 IP 范围核验来源。89 个候选中有 87 个匹配，全部返回 200。北京时间 11 月 19 日 02:10，Google 请求了 `/sitemap-index.xml`。同日 08:25 又请求了 `/blog/sitemap.xml`。日志也有对一页商品和两张公开商品图的成功请求。该查询没有匹配到五个历史报错图被 Google 重抓的记录。当前能确认读到了地图入口，Google 处理的地址数、五图复查和视频索引仍要看 Search Console 后续数据。浏览器本轮未能进入更新后的属性报表，沿用下文注明日期的读数。 [Google 的爬虫来源核验方法](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests) · [脱敏证据](SEO-RETEST-2026-11-19.json)

同一时间窗里，官网图片接口有 788 次 200、3 次 400、4 次 404、3 次 503，以及 72 次 499。三个 400 的请求分别填了不支持的宽度 `200`、`333`，或一次填了 `160` 和 `640` 两个值，代码按既有参数规则拒绝。三次 503 则是程序探测两张原图的尺寸副本。现场读取耳机分类与关联的三个商品页，HTML 都只引用可打开的原地址。四次 404 中两次是验证不存在的地址，一次是验证私有样图无法匿名访问，另一次的图片编号在候选公开商品快照没有匹配，触发原因仍未知。前述三次 400 与历史大图超限的五个地址不同。

静态地图当前没有商品更新日期。两个已经验收的商品快照，各有 528 个公开版本，均未记录可核实的历史公开改动时间。渲染代码从公开版本记录里的 `changedAt` 生成地图日期，所以这批没有日期；三篇 Blog 各有发布内容的变更日期。如果以后商品发生真实的公开变更，地图应使用该次记录的时间。构建日和供应商轮询时间不代写成内容更新。 [Google 对地图更新时间的要求](https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap#xml-sitemap)

11 月 19 日 13:39 JST 另用 Chrome 官方的 CrUX Vis 查询官网真实访客速度。分别查了 HTTPS 首页网址和整个 HTTPS 站点的手机、桌面记录。四个查询均返回没有 Chrome 用户体验数据。同轮查 `web.dev` 可取到记录，最近一个 28 天窗口截至 11 月 14 日。这样确认了公开性能数据当前也缺样本。Search Console 的收录、视频及 4xx 复查报表仍应分别看日期。本轮已登录的 Chrome 未向自动读取工具开放相关页面，所以收录数据仍沿用下面注明日期的最后一次读数。 [Chrome 用户体验数据工具](https://developer.chrome.com/docs/crux/vis)

11 月 19 日针对 `/videos/factory-overview/` 重新做 Google 正式网址检查，仍显示 Google 尚未知该地址，未列参考地图。官网已确认该 URL 在现行地图中恰好占一条，能打开、规范地址正确、首页及 OEM 也有链接。Google 此前实时发现了视频。另已发布并验收官网分段播放，当前 Google 结果继续等平台实际抓取及索引反馈。[观看页正式验收](05-video-and-content.zh-CN.md#11-月-19-日正式验收)

11月19日重新请求官网：五个4xx地址均200，完整字节与修复后一致。旧404图片与原禁止收录文章也都200，文章当前允许收录。另实测 `https://www.supplychainsai.com/` 301到正式首页，裸域名 `http://supplychainsai.com/` 仍直接返回200，需要继续解决。此前直连网关强制HTTPS实测为307，已恢复原配置；腾讯官方把301选项列在边缘加速的协议控制下，不能据此认定当前直连有同一个开关。继续核实原环境已有的可用能力，再决定是否需要切换入口。见[CloudBase域名协议说明](https://docs.cloudbase.net/service/custom-domain)；`/portfolio/` 也返回完整200 HTML。随后从已授权的Search Console网址属性重新读到页面收录、历史4xx验证、提交的网站地图及搜索效果。收录汇总的更新日期仍是11月13日，528个已收录、988个排除，八类数量不变。历史4xx仍是待验证5、失败0。搜索数据仍截至11月16日，83次展示、3次点击。

地图报告仍显示11月15日读取成功、发现541个网址。同一轮独立读取官网地图地址，博客地图4个正式网址，静态地图580个，共584个。两份数字各有自己的来源和日期。在官网发布成功和地图可读后，向同一个Google属性补交现用的 `/sitemap-index.xml` 一次，界面确认受理。表格随后显示提交日期11月19日，最后读取日期仍为11月15日、541个网址。历史4xx保留原来的复查任务。官网主图程序发布后，五个旧4xx和一个旧404资源再次全部返回200，六个文件合计1,068,596字节，完整内容摘要与上次相同。Core Web Vitals报告日期仍为11月12日，两类设备都没有足够真实用户样本。视频报告仍截至11月16日，已收录0、未收录2，两个例子是旧首页和OEM页。独立观看页已能被Google实时检测到视频，仍等正式索引。官网视频再次收到“只取前1 KB”的请求时，返回200和整段7,201,197字节的长度，浏览器无法按请求直接跳到目标位置。分段播放与视频收录各自验收。[Google地图报告说明](https://support.google.com/webmasters/answer/7451001)

再次打开同一网址属性的“网页索引”和“4xx 验证详情”，报告日期仍为 11 月 13 日，已收录 528，排除 988。验证于 11 月 16 日开始，仍待验证 5，失败 0。视频报告日期仍为 11 月 16 日。仅查看已有状态，无需再提交一次地图或重启验证。下一次变化以 Google 报告日期或网址抓取日期为准。

11 月 20 日北京时间 09:03:10–22:34:00 的官网网关记录按五段读取，避免单次返回数量上限截断结果。用 Google 公布的普通爬虫 IP 核对后，159 次请求均返回 200。该时间段内未见五张历史故障图或新增工厂视频观看页的抓取。五张图另用公开地址完整下载，字节和摘要均与修复后的版本一致。Google 的复查目前仍待结果，官方说明通常约两周，也可能更久。 [核对爬虫来源](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests) · [Google 复查流程](https://support.google.com/webmasters/answer/7440203?hl=en)

“未开始”是Google的复查按钮状态。我们先判断网址是否本来就应该收录。对于意外4xx、曾被错误屏蔽的公开文章和应存在的404资源，修好后申请一次复查，待处理、通过或失败按平台结果记录。对于有意跳转的旧网址、正确指向主页面的副本、按设计排除的注册页，维持归并或排除，不为消除数字提交复查。已发现但未抓取的正式页先检查地图、链接和完整正文；已抓取未收录要先区分网页与资源。新视频观看页、增强结果、真实访客速度、搜索曝光和点击分别记录。下一次平台更新后优先查看旧图复查、12个待抓取页及新观看页，避免在数据日期不变时反复运行。[Google报告解释](https://support.google.com/webmasters/answer/7440203) · [网址检查与实时测试](https://support.google.com/webmasters/answer/9012289)

11 月 19 日以同一网址属性复查链接和主动移除。链接报告显示 4,829 条内部链接、2 条外部链接，11 月 5 日观察为 5 条内链、2 条外链。该报告是 Google 已发现链接的统计，不能据此判定存在 4,829 个已索引网页或归因于单个发布。临时移除页近六个月没有请求。旧报告的截图及当时范围见[11 月 5 日检查](../audit-2026-11-05/README.zh-CN.md)。

同次抓取统计更新至 11 月 17 日，最近 90 天约 3,120 次请求、累计 544 MB、平均响应约 1,440 毫秒。Google 的主机健康栏反馈无问题。抓取统计仍包含历史 4xx 和 404，不能把四舍五入后显示的 200 比例当作无错误，也不能用它替代正常访客的网页体验。

另将 12 个已发现未收录地址逐一对照实取的官网静态地图。12 个都在地图内，保存的网页标题、H1 和页面文件摘要各自不同。结合已验收的 200、规范网址和索引许可，暂未找到这批 URL 的技术屏蔽证据。首页新版本发布后，五个历史 4xx 图及一个旧 404 图再次完整读取成功，六份原摘要一致。

## 11 月 19 日再次读回：Bing 已处理总地图，商品地图单独提交一次

Bing Webmaster Tools 的总地图在界面显示 11 月 18 日成功处理，列表数字为 2。打开总地图详情后，唯一可见的子地图仍是 11 月 7 日读取的 Blog 地图，显示 3 个页面地址。现场同时完整读取官网总地图和两个子地图，确认网站实际有 580 个静态地址和 4 个 Blog 地址，同域且各自去重。因此只把已有的 `https://supplychainsai.com/sitemap-0.xml` 单独提交一次。操作后 Bing 列表新增这条记录，显示已提交、处理中、0 个已发现地址，最后抓取仍显示 11 月 7 日。官网地图没有改。等 Bing 读完后，先比较 580 这个数和它的代表网址抓取记录，再决定是否需要补通知。Bing 的成功处理只指相应地图，搜索展示和索引各需要自己的证据。

稍后重新读 Bing，单独提交的静态地图显示处理成功，已发现 580 个 URL，数量与官网子地图一致。同次查看代表商品 `p-01121e8b-9503-4095-a889-0742a14c7f4c`，它仍显示已发现、尚未抓取。本次无需继续提交相同地图或把发现数记为收录数。原始记录在 `output/seo-product-preload-20261119/bing-map.json` 与 `bing-product.json`。

Search Console 同日再次读到 528 已收录、988 排除，汇总日期仍是 11 月 13 日。5 张历史 4xx 图片复查待 5、失败 0。五张官网完整读取、字节摘要与此前一致。另实际读取旧 404 图片和曾被禁止收录的公开文章，二者均 200，文章正文允许收录且声明自身为正式网址。只有平台数据更新或出现新的异常 URL 时，再开下一条定位。[本次证据](SEO-RETEST-2026-11-19.json)

## 11月18日晚间至19日复核：网站当前可读，平台仍有历史复查未结束

Search Console已恢复普通界面读取，实际导出并校验了搜索效果、已抓取未收录、已发现未收录三份CSV压缩包。效果数据为Web文字搜索、选中三个月，CSV实际34天覆盖10月14日至11月16日：83次展示、3次点击，界面CTR3.6%、平均位置26.9。相邻完整14天展示16→66，点击2→1；样本仍少，不能说流量或询盘已稳定增长，11月16日之后修补也不能解释此前数据。

| 对照日期 | 展示 | 点击 |
|---|---:|---:|
| 10月20日至11月2日 | 16 | 2 |
| 11月3日至16日 | 66 | 1 |

页面收录汇总截至11月13日仍为528个已收录、988个未收录。本轮没有重新申请验证或批量请求收录。Google逐类结果及网站独立读回如下，平台日期与当前访问分开：

| Google类别 | 平台当前显示 | 本轮独立核对与判断 |
|---|---|---|
| 其他4xx，5个 | 11月16日开始复查，待5、失败0；例子最后抓取11月3日至7日 | 五图完整GET均200/WebP，长度及SHA与11月17日相同。当前故障已修复；Google尚未宣布通过；本机此次仍需4.435至6.750秒 |
| 404，1个 | 待1、失败0；旧图片最后抓取11月8日 | `/api/images/01f3430d6aaa0aaf0006470c395a33a9`当前200、660,144字节；历史触发原因未查清，不用恢复访问反推原因 |
| noindex，1个 | 待1、失败0；样品检查文章最后抓取10月29日 | 正式文章当前200、自指canonical，没有meta或HTTP禁止收录标记 |
| 已抓取但未收录，959个 | 新CSV实际959行 | 全部959行都是`/api/images/`，没有商品或文章页面地址；不能说959个商品页访问失败，也不能为降低数量屏蔽图片 |
| 已发现但未收录，12个 | 新CSV实际12行；上次抓取显示N/A | 10个商品、`/privacy/`、`/toys/`全部普通HTML GET200，有标题、H1、自指canonical且无禁止收录；玩具页含5个真实商品链接。导出中的1970-01-01是N/A占位，不是真实抓取日期 |
| canonical重复，6个 | 分类筛选及第一页参数地址；复查已开始，界面起始日11月18日，本段未点击启动 | 6个当前200，canonical均指向对应无参数分类页，符合现有重复地址处理 |
| 重定向，3个 | 参数顺序不同或无末尾斜杠的耳机分类，最后抓取11月13日至15日 | 这3个当前GET实际200，并指向`/headphones/`；保留Google旧分类，不谎称当前仍301 |
| robots排除，1个 | `/register`，最后抓取11月4日 | 属于不需要进入搜索的注册流程；不为清零而开放收录 |

Google地图11月15日读取成功、平台发现541个网址；当前XML独立核对静态580+Blog4=584个页面地址，包含新视频页。只按sitemap命名空间的`url/loc`数页面，不把视频文件和缩略图算作页面；尚无平台已读取584个的证明。视频报告截至11月16日仍为0收录、2未收录，两个例子是首页和`/oem/`，均不是11月18日新增的`/videos/factory-overview/`。新观看页已在前段通过Google实时抓取并受理单次申请，正式索引仍待确认，详见[模块05](05-video-and-content.zh-CN.md)。

其他报告也已实际查看：HTTPS截至11月18日为0个非HTTPS、7个HTTPS样本，无严重问题；面包屑截至11月17日为0无效、7有效；人工处罚与安全均显示无问题。Core Web Vitals截至11月12日，两类设备都因真实用户样本不足而无数据；这不等于通过或失败，实验室测试也不能冒充真实用户INP。

Bing本轮实际查看了搜索表现、网址检查、地图及建议。三个月选择下，当前可见每日记录截至11月16日，0展示、0点击；正式商品`p-01121e8b-9503-4095-a889-0742a14c7f4c`仍显示10月27日发现、尚未抓取，没有重复申请索引。建议汇总为1高、5中，共6个错误、4个页面：高项是IndexNow接入建议；中项包括高质量外链不足及重复标题/简介。重复项实际均为`https://www.supplychainsai.com/`和`http://supplychainsai.com/`两个旧首页地址，不是两篇文章。www跳转已有独立验收，主域HTTP永久跳转仍未完成，不因canonical已存在而标成完成。IndexNow目前只有本页设计，尚未实施，外链质量属于内容与获客工作，不能靠改标签保证改善。 展开地图索引后实际只列Blog子地图3个网址，子图最后处理11月7日、索引11月9日；与本页11月16日当时记录的540不同，本次以当前界面为准，差异原因尚未证实，不能把地图记录变化直接说成搜索索引丢失。确认官网现行静态580和Blog4个地址都可读后，本轮只重新提交当前sitemap-index一次，Bing明确提示已成功提交处理，随后为Processing；未重复点击，也尚未确认平台读到584。

本轮证据位于忽略目录`output/search-refresh-20261118/`：三份真实CSV、分类详情/验证详情的原生界面记录、`discovered-live.json`、`final-url-readback.json`、`live-recheck.json`及地图原文。没有复制登录资料或开启后台调试。实际复核了CSV行数与日期、12份HTML、6个重复地址、3个旧跳转例子及两张历史故障资源；措辞由“图片已经正常”改为“五图完整读取成功，读取速度仍待改善，Google复查尚未通过”。[Google复查状态说明](https://support.google.com/webmasters/answer/9216203?hl=en)区分待验证和通过；重复重新启动不会加速。

下方11月17日及更早内容保留为当时记录，不能覆盖本节较新事实。

## 11月17日复查：收录528个，图片错误仍在等待Google复查

本次直接查看已登录的Google后台，并实际下载搜索效果CSV。收录汇总已更新至11月13日：已收录528个，比前次527个多1个；未收录仍为988个。其中“已抓取但未收录”从960变为959，“已发现但未收录”从11变为12，其余六类数量未变。下文11月9日的逐类调查保留为历史依据，不覆盖本次较新汇总。

5个图片4xx例子的复查仍为“待验证5、失败0”，抓取日期仍是11月3日至7日。11月16日启动的复查尚未通过，也没有显示失败；不能把旧抓取记录说成今天仍返回400。sitemap显示11月15日读取成功、发现541个网址，这也不是Google已经读到新版583个地址的证明。本次未重复提交地图或重启验证。另对这5个图片地址各做一次完整GET，均200/WebP，实际字节为51,178、65,170、69,280、87,330和135,494，均验过图片特征与完整SHA-256；这是本机网络下的只读结果，不是美国速度成绩或Google复查通过。

搜索效果导出实际覆盖10月14日至11月15日，共33行每日记录：3次点击、80次展示；后台显示CTR 3.8%、平均位置26.5。与前次73次展示相比，统计又增加了两天，应保留日期边界。

| 相邻完整14天 | 点击 | 展示 |
|---|---:|---:|
| 10月19日至11月1日 | 2 | 15 |
| 11月2日至15日 | 1 | 64 |

曝光有增加，点击没有随之增加，当前样本很少，尚无稳定获客证据。数据截止11月15日，不能归因于11月16日、17日的修复。真实用户Core Web Vitals仍是11月9日的“样本不足”，不能称为通过。后续先解决已经测得的页面等待，再按相同日期长度观察搜索和询盘，不用连续申请收录代替改善网站。

本次3次点击分别落在首页、一个商品页和Blog列表。设备表为手机2点击/32展示、桌面1点击/48展示；美国1点击/49展示。耳机分类已有14次展示、0点击、平均位置22.64，AI分类11次展示、0点击、平均位置63.18。现阶段应继续把美国手机访问体验作为性能诊断重点，再观察耳机分类的查询匹配和有效内链；不能从少量零点击直接断定标题不好或要求批量改文案。

查询表仅9行、10次展示，不覆盖图表全部80次展示。Google明确说明会省略部分查询以保护隐私，图表与按页面统计也可能因统计口径不同而不一致；不把各表强行相加或据此重建客户身份。[Google的统计说明](https://support.google.com/webmasters/answer/17010575?hl=en)。原始查询词不进仓库。

[可复核的每日计数和平台日期](SEARCH-2026-11-17.json)已提交；原始ZIP与含账号的页面证据保留在忽略目录。核对了导出总数、相邻两段的每日加总和后台汇总。措辞由“5个图片错误未解决”改为“网站修复后，Google对5个历史图片错误的复查仍待完成”，分清网站响应与搜索平台处理进度。

## 目标与事实

让每项工程改动有网站证据，也能持续核对搜索和业务结果。11月16日读取的Google页面收录汇总，数据更新到11月9日：已收录527个网址，其中517个商品页、8个其他网页、2个Blog地址。用户早期截图显示3个已收录网址，收录数量确有提升；点击和询盘效果须另外看，不能用收录数量代替。

本轮修复前sitemap有541个网址：528个商品、9个其他网页、4个Blog地址。Google的sitemap页面显示11月15日读取成功。分类分页上线后的独立读取已变为静态579、Blog4，共583个地址；Google是否已读取新版地图要看它下一次记录。地图列出量与较早汇总的527个索引不能直接相减宣布故障数。

## 八类未收录原因：已逐类核对

11月9日汇总仍显示988个未收录网址，分布如下。数量指这份历史汇总，不是假设当天每个网址仍有同样问题。

canonical是网页告诉搜索引擎“以哪个网址作为主版”的标记。例如，同一分类带不同筛选参数时，可以正常保留这些可访问的地址，由分类主网址参与收录。

| Google分类与数量 | 11月16日核对到什么 | 当前处理 |
|---|---|---|
| 正确canonical的替代页：6 | 都是分类筛选或页码查询网址，当前200并指向分类主网址；主网址已收录 | 属于正常的重复网址处理，保留canonical，不要求每种参数组合都收录 |
| 其他4xx：5 | 全部是图片地址；修复前实查均为400，根因是云函数图片响应超过6MB | 按[图片修复与现场记录](FIX-4XX-20261116.zh-CN.md)交付；11月16日已启动Google复查，详情显示5个待验证、0个失败，尚无通过结果 |
| 有重定向的页面：3 | 是旧耳机分类网址；当前请求为200且canonical指向分类主网址，未重现报告中的旧重定向 | 保留历史抓取日期与当天响应，不把旧分类记录当作新的重定向故障 |
| noindex排除：1 | 旧记录是已公开的耳机样品检查文章；当前网页已允许收录 | 11月16日已启动Google复查，等待平台重新抓取；不能写成已收录 |
| 找不到404：1 | 是图片地址；当前实查200，完整字节与数据库保存的摘要相符 | 11月16日已启动Google复查；尚未查明历史404的具体触发原因，不编造原因 |
| robots屏蔽：1 | `/register`是注册入口 | 有意保留，注册页不应为消除提示而开放收录 |
| 已抓取但未收录：960 | 完整CSV里959个是`/api/images/…`，只有1个商品页 | 这些图片没有成为普通网页结果，不等于959个商品页失败；图片搜索另行判断，也不通过屏蔽图片压低数字 |
| 已发现但未收录：11 | 是10个商品页和`/toys/`；当前全部200、自指canonical且没有noindex | 抽查商品的Google实时测试成功，允许收录；补分类初始HTML商品链接和有限分页，但不能承诺Google一定收录 |

“已抓取但未收录”里唯一的商品是`/products/p-01121e8b-9503-4095-a889-0742a14c7f4c/`。11月16日单独查询时，Google已显示它在11月13日抓取并已收录。这说明旧汇总落后于单网址结果；不能把它继续列为当前未收录，也不能据此自行给527再加一，推算全站最新总数。

修复前另抽查`/products/p-08d3b605-2dbb-4a70-a439-4805aa4741d0/`，Google实时测试确认可以抓取、允许收录，但增强展示提示缺少报价或真实评价字段（offers、review、aggregateRating）。普通网页能收录与商品价格增强展示是两件事。

43765182371已部署[商品标记模块](04-product-results.zh-CN.md)第一段清理。11月16日再次实时测试上述01121代表商品：Google显示“URL is available to Google”“Page can be indexed”，面包屑1项有效，本次实时结果不再列Product snippets无效项。随后单次申请重新抓取，页面明确返回“Indexing requested”，已进入优先抓取队列；没有连续提交其他500多个商品。旧Google索引视图仍显示11月13日抓取的Product问题，应等待新抓取，不把实时通过写成所有历史提示已消失或真实Offer适配已完成。回执截图保存在 `output/blog-direct-publication-20261116/search-before/google-product-indexing-requested-20261116.png`。

## 其余平台检查

| 检查 | 平台日期与结果 | 能说明什么、还缺什么 |
|---|---|---|
| 安全与人工处罚 | 本轮查看均无问题 | 没有对应故障需要修复；不代表其他SEO项目全部通过 |
| 面包屑 | 11月14日：6项有效、0项无效 | Google已识别的这6项没有错误，不代表528个商品的全部结构化数据都已验收 |
| HTTPS | 11月15日：关键问题0，例子6个 | 当前报告没有关键HTTPS错误；6个例子不是全站地址清单 |
| 视频 | 11月12日：0个已收录、2个未收录，原因是视频不是页面主要内容 | 首页和OEM页的视频是辅助内容；网页收录与视频搜索资格分开。独立观看页及真实视频资料仍待专项，不把“视频能播放”当成已被视频搜索收录 |
| Core Web Vitals | 11月9日：手机和桌面均提示最近90天使用样本不足 | 无法判定真实用户指标通过或不通过；已有9类页面54份优化前基准，以及4个受影响页面24份真实优化后测试。美国节点城市不同，不能当严格同城市实验；见[全部前后数据与限制](06-page-performance.zh-CN.md)。手机仍有LCP慢的问题，不以实验室总分替代真实用户CWV |

抓取统计更新至11月13日：报表显示约2.96千次抓取、累计下载约531MB（平台显示531M字节），平均响应约1,470毫秒；主机状态单独显示最近90天没有问题。按响应分类，200显示100%是取整后的比例，同时仍列有其他4xx小于1%、404小于1%，不能解读为完全没有抓取错误。

这些请求中，发现新内容占56%、刷新既有内容占44%；文件类型为图片45%、HTML27%、JavaScript26%、CSS2%。Google确实在访问商品相关页面及资源；接下来应结合具体失败网址和资源体积判断，而不是因为图片请求多就禁止抓图。平均响应约1.47秒是Google取文件的响应统计，网页还需要加载图片、执行脚本和排版，它不等于访客看见首屏的时间，也不是LCP。主机总体可访问，同样不代表每个图片地址都正确。

## 实际搜索效果：已有少量展示，尚不足以证明稳定获客

11月16日完整导出的搜索效果覆盖10月14日至11月13日：3次点击、73次展示，CTR为4.1%，平均展示位置28.3。它与收录报表的11月9日更新时间不同，分别保留。

| 时间段 | 点击 | 展示 | 比较边界 |
|---|---:|---:|---|
| 10月14日—27日 | 0 | 5 | 较早的完整14天 |
| 10月31日—11月13日 | 1 | 59 | 同为14天，中间相隔3天，不能称为相邻两周 |
| 10月31日—11月6日 | 0 | 19 | 最近相邻完整七天的前一段 |
| 11月7日—13日 | 1 | 40 | 最近相邻完整七天的后一段 |

展示已有增加，也开始有点击，但数量很小，不能证明已有稳定流量增长、LCP改善造成排名提升，或已经带来询盘。接下来持续看真实查询、落地页和后台保存成功的询盘；当前没有可靠证据给询盘增长归因。11月5日的旧复查仍保留在[历史记录](../effect-review-2026-11-05/README.zh-CN.md)，不与本次不同日期范围的数据混算。

原始CSV、截图、网址响应与日期保留在本机忽略目录`output/blog-direct-publication-20261116/search-before/`，未随文档提交。已核对`google-indexed-summary.json`、`google-crawled-summary.json`和`search-performance-periods.json`，并对照当天网址检查、`crawl-stats-nov13.png`及`image-validation-pending-five.png`。将“Google还有960个商品没收录”改为“旧汇总的960个网址中959个是图片，唯一商品当前已显示收录”，避免把网址数量和商品数量混为一谈。

SEARCH-1的Google首轮证据和修复前速度记录已保存，后续按同一网址清单复查网站与平台结果；Bing单网址已补查一个真实样本，可选通知和询盘归因仍分别推进。本模块不等所有工程完成。没有新授权不配置定时外部通知，不给客户群自动发测试消息。

## Bing本轮实际结果

11月16日使用既有网站账号查看Bing。建议列表有IndexNow设置、外部优质链接、2个重复标题和2个重复简介；这些建议不等于四篇商品正文出了故障。展开后，两组重复都指向 `https://www.supplychainsai.com/` 与 `http://supplychainsai.com/`，标题还保留旧公司名。当前www已真实301，主域HTTP仍需单独解决；不为了消除重复提示随意改首页主题或给副本造不同内容。

地图页面第一次加载提示暂时错误；一次刷新后成功。列表顶部“发现3”不能作为全站网址数，展开索引地图后实际显示11月7日处理成功、2份子地图：静态537、Blog3，合计540。11月16日分类分页交付前，公开地图为541；分页交付后为583。两者均不能写成Bing已经读取新版地图，未因这个差异重复提交地图。

搜索表现选中的三个月范围为8月15日至11月14日，显示0点击、0展示，关键词表无数据。Bing目前没有可报告的搜索流量提升；不能拿Google的73次展示套用到Bing。地图成功也不证明其中所有网址已经收录。原始页面截图保存在同一忽略目录，包含 `bing-duplicate-hosts.png`、`bing-sitemap-540.png` 和 `bing-performance-zero.png`。

补查与Google相同的商品 `p-01121e8b-9503-4095-a889-0742a14c7f4c`：Bing显示10月27日已发现、尚未抓取；11月16日实时检查成功，显示允许收录。它与Google已收录是两个平台各自的结果，不互相替代。实时检查还提示标题过长、简介过长或过短、7处图片alt缺失。独立HTTP解析确认标题135字符、唯一简介285字符且截断单词，因此本页实际问题是过长；未发现重复简介或过短证据。

同一HTML共有27个img，全部带alt属性；9个空alt是7个有文字标签的图库选择按钮内缩略图，加2个装饰品牌图。Bing的7处与缩略图数量吻合，但不据此宣称已证明它逐项命中的节点。主图和17张正文图均有alt；正文图说明仍比较模板化，未看图前不能声称描述完全准确。保留按钮与装饰图片的辅助阅读语义，不为清除提示机械添加重复关键词。

商品标题/简介生成缺少整串长度预算，已列入本轮窄修复；商品原名、H1、正文、URL和人工数据不改。65/160是本项目显示预算，不是Google收录硬门槛；Google说明标题与简介可按设备宽度截短，也可能自行选用其他文本。[标题说明](https://developers.google.com/search/docs/appearance/title-link)、[简介说明](https://developers.google.com/search/docs/appearance/snippet)。实时检查截图为本机忽略目录的 `bing-product-live-issues.png`，还不能当作修复后的验证。

上述为修复前记录。11月16日分类与元数据上线后，再次点击Bing的Live URL刷新：页面仍允许收录，原来的标题/简介两项错误均消失，从3项变为1项Notice，只剩7处图片alt提示。独立HTML核对的缩略图/装饰图语义仍如上所述，不为压低提示数量随意加关键词。随后只对这一个正式商品申请抓取，Bing显示“Indexing requested.”；尚不能说它已经进入Bing索引。新版截图为同目录 `bing-product-live-after-20261116.png` 和 `bing-product-indexing-requested-20261116.png`，Google的实时测试和申请回执另存，两个平台结果不混用。

## 一份网址清单，分四种结果

| 结果 | 保存证据 | 如何处理 |
|---|---|---|
| 网站侧正确 | 当前 HTTP、正文、canonical、robots、图片与 sitemap | 错误在对应模块修；正常参数重复页不强行索引 |
| 平台能访问 | Google/Bing 实时测试及读取时间 | 请求接受只是接受；失败记录原样保留 |
| 实际已收录 | 检查时的索引状态、平台抓取时间和选定 canonical | 与旧汇总日期分开；不按旧“3/7”判断今天全部页面 |
| 产生业务效果 | 按页/查询的展示、点击；可核对的自然搜索询盘 | 不用地图发现量代替收录量；不把两个点击说成获客成功 |

已有网址表是基础：[URL-LEDGER](../audit-2026-11-05/URL-LEDGER.zh-CN.md)。保留 OEM、Toys、历史 noindex 文章、代表商品、首页、分类及视频页的小样本跟进；新增正式页面按模块加入。全量技术检查可以自动跑，但不逐个向 Google 连续申请重抓 500 多页。

## 发现和通知链路

`实际已接受的公开变化 → 当前 sitemap 与真实 lastmod → 搜索引擎自行抓取`。

只有内容真实变化才更新 lastmod，不按构建时间全部改新。Google 已提交地图保持稳定；人工申请重抓只针对少量重要、已修复正式页，不使用不适用于普通商品/Blog 的 Google Indexing API。

Bing 可在现有已接受变化事件后接可选 IndexNow：合并同网址的短期变化，有界重试并保存回执；仅发送真实、已对外生效的变化，去重、不因纯代码恢复重报所有页面。它是通知，不保证收录，不作为发布成功的前置条件。服务失败不回滚已成功的客户文章；失败进入可重试记录，不丢任务。

Google 域名属性能覆盖 HTTP/www 等入口；当前 HTTPS 前缀属性不能代表所有入口。按现有账号权限核对后，通过域名设置邀请或必要 DNS 验证补齐，不索取共用密码。人工处罚、安全及面包屑当前没有对应报错，继续观察，不设计不存在的修复。

## 效果比较与决策

固定相邻完整七天，记录数据最后更新时间；分别看分类、商品、Blog、地区和设备。按实际搜索词判断内容是否相关。曝光增加但点击少时先看查询、排名和页面匹配，不用小样本 CTR 直接改标题；持续不能抓取先修错误；已抓取但未收录再审内容差异、重复和内链。

询盘归因先核对现有统计：最少只需来源类别、落地页类别、询盘成功事件和版本；不记录询盘正文、邮箱、电话、token 或带私人参数的完整 URL。已有统计可用就复用，没有时先交采集方案，确认后上线。由后台真实成功回执核对，不将点击“询盘”按钮等同于收到询盘。

## 验收与恢复

8A 维护网址及日期证据，8B 接真实变化的可选通知，8C 连接不含个人信息的业务统计。测试用假网址/隔离数据；正式通知不包含草稿和临时域名。密钥按现有私有渠道保存，不进仓库或网页。

报告分别写“已修复网站”“实时可访问”“已入索引”“有业务结果”。关闭通知或统计不应影响网站发布和访客功能；回退代码不倒退文章。完成标准是数据可核对、失败可重试、没有假结果，不是保证 Google/Bing 必须收录所有页面。

依据：[重新抓取说明](https://developers.google.com/search/docs/crawling-indexing/ask-google-to-recrawl)、[sitemap](https://developers.google.com/search/docs/crawling-indexing/sitemaps/overview)、[IndexNow 官方说明](https://www.indexnow.org/documentation)。

## 底层设计：证据表与变化通知

继续使用现有URL-LEDGER及效果报告，不在另一个后台新建SEO任务系统。新增证据记录仅含canonical URL、页面类型、当前HTTP/robots/schema结果、平台查询时间、平台最近抓取时间、选定canonical和索引状态。每个观察有来源和日期；平台汇总旧日期不能覆盖当日真实HTTP。

工程交付先检查当前页面技术条件，再对少量重要正式URL做Google/Bing实时检查。平台要求额外验证时保留具体失败，不循环申请。Google对普通商品和文章使用稳定sitemap和适度人工重抓，不调用专用于其它内容的Indexing API。日常不反复重新提交同一地图。

可选IndexNow发送器读取已经接受的公开变化记录，不绑定“构建开始”或“程序恢复开始”。去重键为canonical URL与实际内容revision；同URL待发送变化合并到最后一版，发送前再次确认它已对外生效。纯程序恢复若页面当前内容不变，不发通知；真实公开撤回则发送删除网址通知。失败不回滚网站，最多有限重试再留待办。正式密钥按现有私有环境注入，公开校验文件只放必要验证内容，不放凭证。

首次验收使用隔离发送适配测试请求格式，再经真实平台入口提交少量已验收正式URL；200只代表平台收到。普通一次交付默认新增通知调用为0，启用IndexNow后按实际变化合并为一批，10,000个URL/批为官方上限，不为了用满上限而扩大提交；限流/认证失败不自动无限重试。

## 底层设计：业务结果

比较相邻完整七天，分开分类、商品、文章与地区/设备。询盘以现有后台实际保存成功为依据，记录自然搜索来源及落地页类别，不存客户正文、邮箱、电话和token。先核对目前是否有可靠来源记录；没有则承认还不能归因，再设计必要的最小采集，不从按钮点击推算已收到询盘。

本模块与CWV只在按版本、页面类别比较时相连。流量增加不证明由LCP改进造成；必须说明同时发生的内容、链接及收录变化。两次点击或某页收录也不能代表稳定获客。

## 小任务与验收

| MIU | 结果 | 验证 | 依赖 |
|---|---|---|---|
| SEARCH-1 新鲜证据 | 固定正式URL清单及Google/Bing新一轮记录 | HTTP、实时可读、实际索引分列；历史原因不误记为新故障 | 任何修复前先采当前记录；交付后同清单复查 |
| SEARCH-2 真实变化通知 | 可选发送器仅消费已接受变化 | 重复投递、纯代码恢复、公开撤回、限流；少量真实平台回执 | 接口/授权具备后，非网站发布门禁 |
| SEARCH-3 询盘归因 | 现有统计可核对时复用，否则交最小采集方案 | 后台真实保存成功与来源对照；无个人信息；不能测量时明确缺口 | 与业务后台维护者核对 |

这三段可独立验收；关掉通知或效果采集不能影响商品、文章和询盘正常使用。

### 逐条检查报表里的 12 个网页

11 月 21 日用同一网站属性逐个打开 Google 的网址检查。11 月 16 日汇总里列为“已发现未收录”的 12 个正式网页中，10 个逐页状态仍是“已发现，尚未收录”，另有两个商品在逐页结果显示 Google 当前记录为“未知网址”。12 个都没有显示已收录。这些官网地址已在地图内，并且此前逐个实测直接返回 200、允许索引、正式网址指向自身。汇总和逐页结果的标签有差异，Google 没有在此次结果中给出两个商品的抓取记录；不能从差异猜测封禁原因。保留原地图和已发起的专项验证。 [12 个准确网址及 Google 当时的结果](evidence/remaining-thumbnail-and-main-photo-2026-11-21.json)

对两个显示“Google 未知”的商品又各运行一次 Google 实时测试，均显示网址可访问、页面允许收录。随后只给这两个正式商品发送了抓取申请，Google 均显示已受理。初次测试和申请都使用同一个官网属性。申请受理之后仍要由 Google 抓取和决定是否进入索引。其余十个和已有的五张图复查未重新提交。 [实时测试及受理回执](evidence/remaining-thumbnail-and-main-photo-2026-11-21.json) · [Google 重新抓取说明](https://developers.google.com/search/docs/crawling-indexing/ask-google-to-recrawl)

11 月 21 日在已登录的官网属性重新打开网页索引报表。数据日期仍是 11 月 16 日，529 已收录、989 未收录，其他 4xx 仍是 5 条且复查已开始。正式网站本轮已缩短七件待收录耳机商品的路径，并再次完整取回五张历史 4xx 图及一张旧 404 图。同次在抓取统计另读到数据更新至 11 月 18 日，近 90 天约 3,130 次抓取，其他 4xx 与 404 各低于 1%，没有主机可用性警报。这些是 Google 对整个时段抓取的统计。[检查记录](evidence/headphone-directory-2026-11-21.json)

再次打开抓取统计的“其他客户端错误”明细，显示 10 次请求。除已修的五张商品图外，还有两种网站小图标、耳机分类正式地址、它的一个筛选地址，以及一个商品详情。报表中这些额外例子发生在 11 月 8–9 日。逐个访问 Google 列出的完整地址，10 个全部直接返回 200。三个网页都含正文和正式网址，耳机筛选地址仍指向无参数的分类页。两种小图标和五张商品图片均取回完整、可辨识的文件。

腾讯云访问日志能查到当前的同路径请求，但在覆盖 11 月 8–9 日的历史范围内未返回这几个路径的记录。可以确认现在能读取，无法追溯另外五个历史请求为什么报 4xx。网页索引报表仍停在 11 月 16 日，图片复查仍为 Started。普通网页搜索数据仍截至 11 月 18 日，93 次展示、3 次点击。把“Google 有 10 个页面报错”写成“抓取统计记录 10 次历史请求，其中 7 次是图片或图标”，防止把抓取请求数与网页索引数混在一起。 [十个完整网址及读回](evidence/crawl-other-4xx-2026-11-21.json) · [Google 抓取统计说明](https://support.google.com/webmasters/answer/9679690)


### 11 月 21 日中午复查

读取同一个官网属性的网页、视频、搜索表现和 Core Web Vitals 报表。网页索引截止 11 月 16 日，仍是 529／989，五个其他 4xx 的复查仍显示 Started。搜索表现截至 11 月 18 日为 93 次展示、3 次点击。视频截至 11 月 19 日为零收录，手机和桌面的真实访客性能也都因样本不足而暂无结果。

从官网重新完整下载了五张历史 4xx 图片和一张旧 404 图片，六张都返回 200，文件摘要、格式和长度与修复后的版本相符。另用腾讯网关日志精确查看五张图及独立工厂视频页的六个地址。北京时间 09:27:31 至 11:02:07 内返回 18 条实际请求，全部 200。核对请求来源与 Google 公布的爬虫地址范围后，该窗口内没有确认到 Googlebot 的请求。数据说明这六个地址在这个时间窗口没有复现请求错误，Google 的实际复查结果还要继续跟踪。本次未重新提交地图或复查申请。 [官网回读与报表记录](evidence/catalog-copy-and-search-recheck-2026-11-21.json)

独立观看页仍有可抓取的视频入口，官网实际视频分段请求返回 206，地图、海报和网页中的信息一致。观看页处于已发现、尚未建立索引的状态。528 个商品页里有四件显示真实公开单价并提供相同的 Google 商品标记，其余不为商品增强展示填造价格。 [Google 视频收录条件](https://developers.google.com/search/docs/appearance/video) · [Google 商品价格字段](https://developers.google.com/search/docs/appearance/structured-data/product-snippet#offer)

### 11 月 21 日晚复查

五张历史 4xx 商品图的 Google 复查显示 11 月 16 日已开始，五张都待处理，目前零张复查失败。报表的网页数仍停在 11 月 16 日，为 529 已收录、989 未收录。搜索表现刷新到 11 月 19 日，为 95 次展示、3 次点击，比前一日截图多 2 次展示、点击数相同。这个变化还不足以判断近期改动是否带来了稳定增长。Core Web Vitals 截至 11 月 20 日仍缺足够的手机和桌面访客数据。

同一个 Google 账号的逐页检查里，耳机样品检查文章仍显示 Google 在 10 月 29 日读到禁止收录的响应头。这次在 11 月 21 日晚从官网直接取回全文，状态 200，响应头和网页均未禁止收录，正式网址指向自身，Blog 地图包含这篇文章。工厂观看页这次显示 Google 未知，而当天较早记录显示已发现。官网独立取回含视频的 HTML 和地图，视频可分段读取并返回 206，海报返回 200。Google 视频汇总截至 11 月 19 日仍是零收录，列出的两个旧地址仍为非观看页。将「官网已去掉禁止收录」和「Google 的旧抓取还没有更新」分别登记，避免把当前网站响应和历史索引结果当成同一项。

从腾讯网关分时段核对这两页、历史图片和近期受影响的地址，共 26 个。北京时间 20:02:52 至 21:17:00 间检索出 173 次请求，全部返回 200，各段均未触及日志的返回上限。这些记录中没有同时满足 Google 官方爬虫地址和 Googlebot 标识的请求。因此这段数据能验证官网交付状态，实际抓取是否更新继续以 Google 报表为准。 [分时段计数、正式网站回读及报表记录](evidence/search-evening-2026-11-21.json) · [识别 Google 爬虫](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests) · [Google 重新抓取说明](https://developers.google.com/search/docs/crawling-indexing/ask-google-to-recrawl)

晚一段继续按 19 个准确地址核对，范围包括五张历史 4xx 图、12 个已发现待收录的网页、样品检查文章和工厂观看页。北京时间 11 月 21 日 21:17:01 至 22:52:07，腾讯记录了 12 条实际请求，均返回 200，分段查询均低于日志上限。这些记录中仍未识别到已验证的 Googlebot 请求。网站随后发布图库新尺寸，五张历史图和另一张旧 404 图的完整字节再次读回通过。Google 的正式复查仍以平台回执为准，没有重复提交抓取申请。 [新时段及发布后读回证据](evidence/final-nine-large-gallery-2026-11-22.json)

### 11 月 22 日按已提交网址核对 Google，并重查 Bing

在同一个 Google 官网属性里，把「所有已知网页」切换到「所有已提交网页」。11 月 16 日的报告在后一范围内列出 528 已收录、13 未收录。13 条是 12 个已发现尚未收录的网址和一条文章的历史 noindex。此筛选下「已抓取但未收录」为零。公开地图后来已有 584 个网页地址，541 是上述历史索引报告所覆盖的网址数。针对 19 个关心的准确地址，腾讯北京时间 11 月 21 日 22:52–23:46 的后续日志共八次请求，全部 200，未识别到已验证的 Googlebot。

Bing 11 月 19 日成功处理两份地图，静态地图 580 个网址、Blog 地图四个网址，共 584 个。近三个月搜索统计仍为零展示、零点击。抽查已在 Google 收录的商品，Bing 仍显示它于 10 月 27 日被发现、尚未抓取。没有再次提交地图或抓取请求。 [平台读数和日志统计](evidence/search-submitted-sitemap-2026-11-22.json)

从 Google 下载「已提交网页」的全部 528 条索引明细，并逐条对照目前的 584 个地图地址。528 条都仍在地图内，其中 518 个商品页、Blog 首页、两篇文章及七个其他页面。十个商品页在旧报告里均列为当时已发现、尚未收录。另有 42 个分类分页和工厂观看页没出现在这份截至 11 月 16 日的导出里，不能据此判断它们现在都未收录。

逐一访问这 42 个分页及三个分类入口，全部返回 200，网页和响应头都允许收录。每页声明自身为正式网址，打开时有普通商品链接，从所属分类首页点一次即可到达。排除了目录分页因网站链接太深或当前无法读取而无法被发现这一组问题。Google 最新抓取和最终索引仍按平台记录核对。 [逐条比对与线上页回读](evidence/search-submitted-sitemap-2026-11-22.json)

### 11 月 22 日，584 个地图网址与两天 Google 抓取

从已登录的 Search Console 重新读取官网属性。Google 于 11 月 19 日已成功读取静态地图和总地图，分别识别出 580 个和 584 个网页地址。两个报表各计入同一个视频。所有已知网址的索引报表仍停在 11 月 16 日，为 529 个已收录、989 个未收录。按已提交网址筛选，同一日报表是 528 个已收录、13 个未收录。地图报告的 584 是 Google 读到的地址数。旧索引报表里的其他数字需要以更新后的索引记录判断。 [Google 网站地图报告说明](https://support.google.com/webmasters/answer/7451001)

用官网现在提供的静态地图和 Blog 地图逐条核对。580 份静态网页取自上次已接受的正式发布包。Blog 列表和三篇文章是这次从官网直接读取。584 页均有一个指向本页的正式网址声明和一个主标题，初始 HTML 没有禁止收录的标记。在这些网页里的普通链接逐页查找，每个地图网址可在从首页出发的三次点击内到达。初始 HTML 引用的 `/_astro/` 文件均存在于正式发布包。再从官网抽查首页、OEM、案例、玩具、耳机深分页、观看页、一件商品、两份静态 XML 和抓取规则，共 10 份，均返回 200，逐字节与正式包一致。该抽样还核对了正式分页、视频页、Blog 和公开图片在抓取规则中可访问，以及注册和后台仍禁止。 [正式发布](https://github.com/vibelingan/channel/actions/runs/44930233839)

北京时间 11 月 20 日 00:00 至 22 日 02:24，按官网域名从腾讯网关取日志，用 Google 公布的爬虫地址校验来源。九段查询都没有触及返回上限，共确认 270 次 Googlebot 请求，覆盖 115 个不同路径，全部返回 200。其中有 8 次商品详情、5 次商品图片、2 次 Blog 地址和 188 次网页样式或脚本请求。没有识别到五张历史 4xx 图片、样品检查文章或工厂观看页在这段时间被该爬虫请求。Google 的专项复查仍是 11 月 16 日启动，待处理 5、失败 0。普通搜索截至 11 月 19 日为 95 次展示、3 次点击。视频报告仍是零收录，真实访客性能仍缺足够样本。 [Google 验证爬虫身份的方法](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests) · [本次平台读数、网页清单和日志统计](evidence/sitemap-and-crawler-coverage-2026-11-22.json)

这次核查排除了当前网站地图遗漏和普通链接不可达。旧 4xx 的修复证据仍由原地址读回与发布回执证明。本轮记录用“确认的 270 次 Googlebot 请求均为 200”，具体到来源、时段和覆盖范围。没有重开 Google 已在处理的复查。下一次根据平台更新或出现实际失败地址判断是否需要改代码。

### 11 月 22 日，分页发布前再次查看 Search Console

官网属性的收录报表日期仍为 11 月 16 日。已收录 529，未收录 989，仍是八类原因。打开「其他 4xx」明细，Google 显示 11 月 16 日启动复查，五个旧地址仍列在项目里。本次从官网重新读回五张旧 4xx 图片及另一张曾返回 404 的图片，六张均为 200，摘要与修复后记录逐张一致。正式报表要以 Google 的复查回执为准。搜索表现截至 11 月 19 日仍为 95 次展示、3 次点击，平均位置 26.8。没有重复提交复查或抓取申请。

另外重新向四种首页地址发请求。带 www 的 HTTP、HTTPS 均以 301 跳到官网的 HTTPS 地址，带测试查询参数的目录地址也保留原路径和参数。不带 www 的 HTTP 仍返回 200，没有跳到 HTTPS。永久跳转和网站资源压缩的隔离测试尚需域名、证书和腾讯计费范围授权。 [核对结果](evidence/catalog-pagination-picture-origin-2026-11-22.json)

同一天再次打开 Google 图片错误的复查详情，仍有 5 条待处理、0 条失败，网页报告日期仍为 11 月 16 日。查腾讯网关北京时间 02:30–05:00 的日志，五张历史故障图、工厂观看页和样品检查文章七个地址共收到 43 次请求，均返回 200。用 Google 公布的爬虫地址范围核对后，该时间内这七个地址未找到可确认的 Googlebot 请求。 [复查与请求证据](evidence/catalog-first-card-preload-2026-11-22.json)

### 11 月 22 日，核对商品搜索摘要里的重复供应商介绍

在已登录的 Google 官网属性重新打开收录、图片错误复查、搜索表现、视频、HTTPS 和真实访客性能报表。网页汇总仍停在 11 月 16 日，529 个已收录、989 个未收录，五张旧故障图待复查、失败为零。搜索表现截至 11 月 19 日仍是 95 次展示、3 次点击。视频报告截至 11 月 19 日是 0 个已收录、2 个旧页面上的视频未收录，理由是视频所在页面的主要用途是其他业务。真实访客性能截至 11 月 20 日仍缺足量样本。HTTPS 报告截至 11 月 21 日覆盖 9 个 HTTPS 地址，未列出非 HTTPS 地址；实际用 HTTP 请求裸域的跳转仍待独立验收。另查北京时间 05:00–05:44 的腾讯日志，五张历史故障图、工厂观看页和样品检查文章七个地址收到 13 次请求，全部返回 200，未发现可确认的 Googlebot。 [本次报表和逐项证据](evidence/product-snippet-supplier-intro-2026-11-22.json)

检查该版官网的 528 件商品发现，337 件商品的公开正文开头用了同一段供应商介绍，其中包括旧收录报告里的 4 件商品。原生成器把商品名与正文开头拼在一起，于是把供应商介绍写进了这些页的搜索摘要。Google 可以自行从正文选摘要，网站提供的描述仍应该让采购者看出页面对应什么商品。 [Google 搜索结果摘要指南](https://developers.google.com/search/docs/appearance/snippet)

沿用商品页已有的规格选择。正文以这段已核实的供应商介绍开头时，优先把一项页面上已公开、无同名冲突的商品规格写进描述。例如，一件游戏耳机的描述现在会提供驱动单元尺寸 40 mm。找不到合适规格时，描述给出商品名和页面可查看的规格、照片及询价入口。原资料及详情正文继续由原来的商品快照提供。程序不读取新数据，也不根据供应商文案推断价格、认证或某个版本的功能。

回归测试先在旧代码中复现摘要仍用供应商介绍，调整后通过。用官网已验收的同一商品快照本地重建，逐份比较 589 个 HTML。只找到 337 件商品的描述变更，其中 172 个描述采用公开规格，另 165 个采用商品名称和页面用途。其余 191 个商品描述和 61 个其他页面的内容一致。网页标题、正式网址、正文、报价、图片、内链、地图与爬虫规则均通过对照。此处是部署前验收，正式发布和 Google 展示分别按回执记录。 [修改前后对照样例](evidence/product-snippet-supplier-intro-2026-11-22.json)

正式发布复核通过。生成程序先归档、读回校验，随后用同一份商品数据发布。由 GitHub 发起到官网接受耗时 17 分 53 秒，含上传回执和收尾的任务共 23 分 51 秒。再比较两个正式包的 589 个网页，确认 337 个商品摘要变更与本机候选相同。528 件商品的数据快照逐字节一致，图片尺寸清单也相同。线上从公开域名实际取回 5 个新版商品摘要、4 个 Blog 页面、6 张历史故障图，以及分类页、两份地图和抓取规则。Blog 和图片的完整文件摘要与发布前一致。商品自动更新已引用新程序，正式发布记录 52 项均通过，发布锁已释放，腾讯函数清单无本次临时函数。 [生成程序归档](https://github.com/vibelingan/channel/actions/runs/44954744376) · [官网发布](https://github.com/vibelingan/channel/actions/runs/44954895157) · [公开地址读回](evidence/product-snippet-supplier-intro-2026-11-22.json)

另外查到 528 个商品页都在预览标签里声明同一张工厂图。网页正文里的商品照片仍能正常看。131 页的初始 HTML 已引用自己商品的 640 或 1280 像素照片，其中有 2 页出现在旧报告的已发现清单。按这一候选范围抽查 10 张，均为官网 200 的完整 WebP，约 15–158 KB。下一轮可优先验证这些图适不适合作为商品自己的搜索和分享预览图，核对图片内容、尺寸及撤下后的公开权限。此处只完成调查。Google 最终选用的摘要和图片仍须观察。 [图片抽样](evidence/product-snippet-supplier-intro-2026-11-22.json) · [Google 选择预览图片的说明](https://developers.google.com/search/docs/appearance/google-images#specify-a-preferred-image-with-metadata)

### 11 月 22 日，商品页预览图采用自己的公开照片

旧版的 528 个商品页都把同一张工厂图填入供搜索引擎与分享平台读取的预览标签。已有商品图库可以直接提供更有代表性的图。本次只使用商品页初始图库里的首图，沿用初始规格和图库的排序规则，再从现有网页版本中选择 640 或 1280 档。候选必须为已发布商品的当前版本，图片地址属于官网既有公开图片接口，尺寸至少为 640×320 且长短边不相差超过三倍。不同商品名称共用的照片留在原图库，预览继续使用通用图。两档都合适时选更大的一档。缺少合适版本继续用厂图。Google 可以用这类标签选择页面的预览图，实际使用哪张由平台决定。 [Google 图片预览指南](https://developers.google.com/search/docs/appearance/google-images#specify-a-preferred-image-with-metadata)

第一版候选为 131 件商品使用 103 张不同照片，全部从真实官网取回，完整解码后尺寸一致。再按照片核对对应的商品名称时，发现有一张白色头戴式耳机照片，在一件头戴耳机和两件入耳耳机的图集中都排在第一张。从官网公开的商品详情接口确认，三个商品的首个规格都把这张照片排在第一位，三个商品的通用图库里都没有它。肉眼检查照片确认了它是头戴式耳机。现有证据追到了官网的规格图库，原始供应商列表是否也有同样的绑定尚未核实。第一版候选没有进入正式发布。新规则排除 61 个预览关系，剩余 70 件商品使用 67 张已完整读回的图片，458 件继续使用厂图。再次对照 589 份生产 HTML，网页正文、商品首图的实际加载地址、报价、正式网址、网站地图和爬虫规则均一致。 [逐项验证](evidence/catalog-social-preview-2026-11-22.json)

预览沿用现有公开图片入口。生成网页时直接使用已验收快照，访客加载网页不需要为预览再发请求。搜索或分享平台读图时，图片服务照常检查当前公开引用。用真实 HTTP 处理器和隔离数据验证了一张已有网页版本且读过的图片，把公开引用降为零后，160、640、1280 对应请求均返回 404，未再读取存储里的文件。仍被另一件公开商品引用的共享图继续按现有规则公开。这项回归没有下架线上商品。 [现场前置核对与访问规则](evidence/catalog-social-preview-2026-11-22.json)

官网发布已验收。从 GitHub 启动到官网确认新版生效，用了 8 分 05 秒。加上回执和收尾，整个任务用了 13 分 39 秒。逐份比较前后两个发布包的 589 个 HTML，70 页的变化均与本机候选一致。528 件商品的商品快照逐字节相同，图片尺寸信息相同。独立用公开官网读取 92 个地址并比较完整文件摘要，覆盖全部 70 个改过的商品页、4 个 Blog 地址、5 张旧 400 图、1 张旧 404 图、8 张本次预览图，以及分类页、网站地图和抓取规则。官网发布记录 7/7 项通过，发布锁已释放，商品自动更新已读取新生成程序，本次临时函数已从腾讯清单确认清理。 [生成程序归档](https://github.com/vibelingan/channel/actions/runs/44959424052) · [官网发布](https://github.com/vibelingan/channel/actions/runs/44959546480) · [完整验收记录](evidence/catalog-social-preview-2026-11-22.json)

实际公开包有 2,191 个文件，包含 1,437 个 JS、74 个 CSS、589 个 HTML。沿用之前逐路径和文本的检查，未发现测试或示例路径、开发服务器、热更新、React 开发版或源码映射标记。前后两版的 2,191 个公开文件路径完全相同，只有 70 份商品 HTML 的内容发生变化。文件总数包含为旧标签页和恢复保留的文件，访客只下载当前页面用到的资源。 [完整验收记录](evidence/catalog-social-preview-2026-11-22.json)

用只读接口追查那一张头戴耳机照片，官网的图片来源登记有两条 Alibaba 图片地址。三个商品留存于 9 月 3 日的供应商主图库记录均未包含这两个地址。直接请求原图的一批读回遇到 429，未完成与导入原件的字节对比。供应商规格是否挂错图、挂错发生在哪一次处理，现有证据仍不足。本次避免把错配继续写进预览，官网商品图库和原图未被重写。 [完整验收记录](evidence/catalog-social-preview-2026-11-22.json)

本次沿用 `feat/seo-foundation` 的官网静态交付入口。普通 Deploy Test 会从自己的提交重新构建网页，后续安排常规发布前应把本次已验收源码纳入发布来源，并逐页比较正式包，避免旧源码把新的网页预览覆盖。

另从外部用 GET 和 HEAD 发出 32 个请求，覆盖 4 个域名入口和 4 个页面路径。带 www 的 HTTP/HTTPS 共 16 个请求都一跳 301 到正式 HTTPS，路径参数一致。裸域 HTTP 的三个现有入口仍直接返回 200，缺失页仍 404。HTTPS 正式官网路径与 404 检查均通过。裸域 HTTP 的永久跳转和现网文本压缩仍待隔离子域试验，所需子域证书、DNS 权限及资源点计费用量另行确认。 [完整验收记录](evidence/catalog-social-preview-2026-11-22.json)


## 11 月 22 日，官网网络记录与 Google 存档再核对

北京时间 05:44 至 07:19，按五张历史 4xx 图片、12 个 Google 已发现的网址、样品检查文章和工厂观看页这 19 个地址检查腾讯网关。三段共读到 123 次请求，均为 HTTP 200，其中无同时匹配 Google 公布爬虫地址及 Googlebot 标识的记录。另逐份扫描当前正式包的 589 份 HTML。站内静态引用均能在发布包找到，唯一例外是自定义错误页自己声明的 `/404/`，这是错误页入口。Blog 与 API 按各自服务路由识别，没有把这类动态地址算成丢失的静态文件。 [网关与发布包证据](evidence/site-performance-and-watch-2026-11-22.json) · [Google 核验爬虫身份](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests)

重新在已登录的官网属性读取 Search Console。网页汇总仍截至 11 月 16 日，529 个地址已收录、989 个排除。五张图仍为待查 5、失败 0，表内最后抓取日期为 11 月 3–7 日。视频汇总仍以 11 月 19 日为截止日，收录 0、排除 2。独立工厂观看页已出现在 Google 的发现记录中，Google 显示尚未收录，最后抓取仍为空。真实访客报告截至 11 月 20 日，手机和桌面都缺样本。普通网页搜索截至 11 月 19 日，为 95 次展示、3 次点击。 [Google 复查详情](https://search.google.com/search-console/index/validation?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&item_key=CAMYNCAC) · [Google 视频收录](https://developers.google.com/search/docs/appearance/video)

## 11 月 22 日，复查玩具目录与官网图片

在官网 Search Console 属性里分别打开玩具目录的索引记录和实时检查。索引记录显示 Google 已发现 `/toys/`，没有抓取日期。11 月 22 日的实时试验可以读取它、允许收录，并识别一项有效的面包屑导航。Google 已接收过对此网址的索引申请。保留这条申请，等索引记录更新后再判断。列表里的商品应以各自的逐网址结果判断。当前网站的 12 个已发现清单样本均完整返回 200、有本页的正式地址、允许抓取、出现在地图。十件商品每件都可从至少一个分类页面进入。 [玩具目录](https://supplychainsai.com/toys/) · [Google 网址检查说明](https://support.google.com/webmasters/answer/9012289)

网页索引汇总仍截至 11 月 16 日，529 个已收录、989 个排除。已逐条确认至少 966 个排除地址是图片，其中 960 个是已抓取但未收录的图片，另有五张旧 400 图和一张旧 404 图。五张旧故障图本轮完整下载均返回 200、格式为 WebP，抓取规则与响应都允许 Google 读取。Google 的正式复查仍为待处理 5、失败 0。普通网页搜索截至 11 月 19 日共有 95 次展示和 3 次点击。对照前一日增加 2 次展示，现有量太小，尚不能判断流量提升是否稳定。 [逐类归因和图片域名取舍](RELEASE-PACKAGE-SEARCH-2026-11-20.zh-CN.md#3-google-的-988-个未收录是什么) · [商品简介上线与完整照片读回](04-product-results.zh-CN.md#11-月-22-日商品搜索简介改用实际规格)

11 月 22 日官网目录筛选修复上线后，再次完整读取六张历史故障图片。五张曾返回 400 的图片与一张曾返回 404 的图片均为 200，完整文件摘要与上次验收一致。四个公开 Blog 页面、网站地图和抓取规则对照正常。当天刷新 Search Console，五条旧 4xx 仍是待验证，失败为零。页面索引汇总仍以 11 月 16 日为准。搜索表现统计到 11 月 19 日，共 95 次展示、3 次点击，平均位置 26.8。官网读回能确认图片可用，Google 是否已将旧错误划为通过以复查明细为准。 [官网发布及完整读回](evidence/catalog-checkbox-and-quote-loading-2026-11-22.json) · [Google 复查详情](https://search.google.com/search-console/index/validation?resource_id=https%3A%2F%2Fsupplychainsai.com%2F&item_key=CAMYNCAC)

11 月 22 日北京时间 07:19–15:51，腾讯网关有 29 次可确认的 Googlebot 请求，覆盖 25 个不同路径，全部为 200。来源按 Google 公布的爬虫地址核对，这段没有五张历史 400 图片的请求。直接从官网下载六张历史报错图，均为 200，内容与修复后的版本逐一相同。当天再看 Google 复查，五条仍在待处理，失败为零。收录和搜索表现的报告日期没有更新。 [日志覆盖和逐图结果](evidence/googlebot-and-detail-request-timing-2026-11-22.json) · [Google 验证爬虫请求的方法](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests)
