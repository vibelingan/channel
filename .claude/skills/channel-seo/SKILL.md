---
name: channel-seo
description: Audit SupplyChainsAI / Channel SEO, explain Google Search Console or Bing results, verify sitemaps, IndexNow, CloudBase redirects and web performance, and turn OEM search demand into measurable inquiry experiments. Use for Channel SEO handoffs, weekly reviews and release checks.
---

# Channel 官网 SEO 复查

从 Channel 仓库根目录执行。先确认工作树、网站、任务日期及最近已发布版本。写下这轮要回答的业务问题和什么结果会改变下一步。网站、搜索平台、询盘系统各自保留日期和证据。没有新报表时展示上次记录的日期。

首次接手、换电脑或做性能实验时，先按[技能安装、故障分流和多端复测](references/quality-program.md)核对运行版本。若静态页面可读，动态入口却报错，先处理可用性。不要拿错误响应比较速度，也不要把暂时读不到的文章当成下架。

## 先回答买家在哪里流失

1. 取 Google Search Console 的 HTTPS 网址前缀资源。先看网页搜索的全站图表，再看查询、页面、国家和设备。按完整日比较同长度窗口，单列暂定日期。按日导出的文件只在本地读取。命令里的变量来自实际导出和上次核对日期。
   ```sh
   python3 scripts/seo-opportunities.py --daily "$DAILY" --start "$START" --end "$END" --previous-end "$LAST_END"
   ```
   首次没有上次截止日时省略最后一个参数。缺日期先补导出。用真实的查询与页面组合导出传给 `--query-pages`，或者在平台选中一个词再看网页。独立的两个排行榜无法证明词与页面的对应关系。全站用图表总数，页面有重叠，匿名词没有访客身份。
2. 审核工厂、OEM、打样、报价、成本与耳机采购词。服务页没展示先找真实承接页。已靠前但没人点，检查标题、摘要与买家意图。成交需求与学习报价的需求分开。有点击后按着陆页对照去重询盘及业务确认有效的数量。每次优先选择一个可对照的改变，在第 7、28 天复查。不从少量曝光推断买家拒绝原因。未经业务确认不合并同名文章，不编价格、认证或评价。
3. 在 Bing Webmaster Tools 复核搜索表现、AI 引用、站点地图、Site Explorer、扫描、建议、入站链接及 IndexNow。把 `site:` 查站单列。按目录核对警告的具体地址、类型与日期，无法对账的差额保留。用[复查清单](references/verification.md)逐项验收。

## 核实网站现状

- `python3 .claude/skills/channel-seo/scripts/readback.py` 以游客身份检查五页首份 HTML、两份子地图和主域跳转。输出出现错误会返回非零。临时域名路由在用时加 `--pilot`。对应商品下架时保留原样本历史，再选替代商品并标清更换日期。
- 在 Google 网址检查中逐页读取已收录状态、最近抓取、用户声明网址和 Google 所选网址。实时可抓取、已要求重抓、实际收录、富媒体展示分开。继续检查索引原因、视频、增强项、HTTPS、手动处置、安全、链接、抓取统计和体验报告。平台没有样本时写缺失。
- 站点使用 `/sitemap-index.xml`，收录商品与文章的两份子地图各有独立来源。检查 robots 指向、XML、最近变化的 URL 和下架排除。站内更新、平台最后读取、主动通知和实际收录分别留证。只读预览见清单。
- 分析体验时调用 `web-performance-audit`，通用索引规则调用 `technical-seo-audit`。缺少通用插件时按清单和平台官方文档继续。上游建议与本站观察不一致时，先做小范围对照，记录采纳条件、反例和验证日期。

## 交付

先给客户能理解的结论，附时段、分母、页面、改动和结果。区分已写代码、已上线、平台重抓和业务结果。将后续行动按模块更新到已授权的辰际 Channel 项目，先查重并记录验收标准。保持客户数据、原始导出、凭据与后台链接私密。发版先查远端分支和活动任务，避免重复触发 Actions。当前任务未授权发布时仅复查。

仓库记录在 `docs/seo/continuation/next-phase-design-2026-11-05/`。先查 08 月度复查与 03 域名记录，再按问题看 04 商品搜索、06 性能和 EXECUTION 的发布证据。不要把旧记录当作本轮实测。
