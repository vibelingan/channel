#!/usr/bin/env python3
# A-1 商品文案清洗包生成器: 528 款 before/after + 复核标记
# 规则依据 V1.1 方案 A-1/A-2 + 2026-12-14 PR #95 评审意见:
#   1) 撤回统一新增的印标/包装/颜色材料定制承诺——定制能力只按源文证据保留,
#      无逐款证据的不写承诺、逐款标待核;
#   2) 处理 Wirelesss / Hot selling 变体 / 阿里引流语 / iPhone 残留;
#   3) 资料不足的逐款标待核。
# 数据与产物路径默认在仓库外(AGENTS.md: 批量导出不入仓), 可用参数覆盖。
import json, re, csv, sys, os

DEFAULT_SRC = os.path.expanduser('~/v11-audit-archive/products-live.json')
DEFAULT_OUT_DIR = os.path.abspath(os.path.join(
    os.path.dirname(__file__), '../../..', 'output', 'site-improvement-v1.1'
))

# 评审后: 移除 "Customization Options" 三行承诺(印标/包装/颜色材料)。
# Lead Time & Ordering 两行为非承诺口径(均 confirm 措辞), 保留。
STD_BLOCK = (
    '\n\nLead Time & Ordering\n'
    '- Sample availability and lead time: confirmed by our sales team with your enquiry\n'
    '- Bulk production lead time: confirmed with your quotation\n'
)

# 促销词变体: Hot Sale / Hot-Selling / Hotsale / Hot sell / hot on sale / Hot for
HOT_PAT = re.compile(
    r'\bHot[ -]?Selling\b|\bHot\s?Sale\b|\bHotsale\b|\bHot\s?sell(?:ing)?\b'
    r'|\bhot on sale\b|\bHot for\b|\bNew Product\b',
    re.I,
)
# iPhone 家族表述(词边界防 "HIFI Phone"/"Cell Phone" 假阳性;
# phones? 覆盖复数 "Iphones" —— 评审复算: 单数词边界曾漏 87b9b584,
# 剥离后残留单个 s 拼成 "Wirelesss")
IPHONE_PAT = re.compile(r'\bi[\s_-]?phones?\b', re.I)
# \b 起界: "HIFI Phones" 词中的 I 不作起点(否则吃掉尾部留 "HIF" 残段)
IPHONE_STRIP_PAT = re.compile(r'\s*(with |for )?(Apple\s+)?\bi[\s_-]?phones?(?: beat)?', re.I)
# 只识别原文明确说明支持的项目。包装清单、品牌名或单独的 OEM 标签不足以免审。
_CUSTOM_SERVICE = (
    r'(?:custom(?:i[sz]ed)?\s+(?:logo(?:\s+printing)?|packaging|colou?rs?|materials?)'
    r'|(?:OEM|ODM)(?:\s*(?:&|and|/)\s*(?:OEM|ODM))?(?:\s+(?:orders?|services?))?)'
)
CUSTOM_EVIDENCE = re.compile(
    rf'\b{_CUSTOM_SERVICE}\s*:?\s+(?:(?:is|are)\s+)?(?:supported|available|accepted|acceptable)\b'
    rf'|\b(?:we\s+(?:offer|support|accept)|supports?)\s+{_CUSTOM_SERVICE}\b'
    r'|\bfull OEM\s*(?:and|&)\s*ODM support including\b',
    re.I,
)


def has_customization_evidence(text: str) -> bool:
    # 模糊、否定或询问语句保留人工复核。命中只说明有原文，不能据此新增承诺。
    for clause in re.split(r'[.;!|]', text):
        if re.search(r"\?|\b(?:not|no|never|without|cannot|unsupported|unavailable)\b|n['’]t\b", clause, re.I):
            continue
        if CUSTOM_EVIDENCE.search(clause):
            return True
    return False


# 阿里页尾引流块: 以明确的引流锚点判定, 再向左扩展吸收相邻页尾单元格
FOOTER_ANCHORS = (
    'Please feel free to contact us',
    'Welcome to visit our website',
    'Welcome to contact us',
)
FOOTER_HEAD = ('Related Products', 'WHY US', 'Why Choose Us', 'FAQ')


def fix_typos(t: str) -> str:
    def _case_keep(m, word):
        src = m.group(0)
        if src.isupper():
            return word.upper()
        if src[0].isupper():
            return word[0].upper() + word[1:]
        return word
    t = re.sub(r'\bavaliable\b', lambda m: _case_keep(m, 'available'), t, flags=re.I)
    # 覆盖空格/连字符/下划线/连写形态; 连写(Bluetooth)替换为等值原词, 无副作用
    t = re.sub(r'\bBlue[\s_-]?tooth\b', 'Bluetooth', t, flags=re.I)
    t = re.sub(r'\bWirelesss\b', 'Wireless', t, flags=re.I)
    t = re.sub(r'\bheadphoone\b', 'headphone', t, flags=re.I)
    t = re.sub(r'\bheadphoones\b', 'headphones', t, flags=re.I)
    return t


def strip_promo(t: str) -> str:
    """Hot selling 系促销词与拼写修正, 名称与描述通用。"""
    t = HOT_PAT.sub(' ', t)
    t = fix_typos(t)
    t = re.sub(r'\s{2,}', ' ', t)
    return t


def strip_nav_tail(d: str) -> str:
    while True:
        new = re.sub(r'\n?\s*Product Description\s*\n?\s*Related Products\s*\n?\s*Why Choose Us\s*\n?\s*FAQ\s*$', '', d)
        if new == d:
            return d.rstrip()
        d = new


def strip_alibaba_footer(d: str) -> str:
    """以引流锚点判定页尾并截断到文末, 向左扩展吸收相邻页尾单元格。

    嵌在正文中间的引流句已由调用方先行按句移除, 到达此处的锚点
    (Welcome to visit our website URL 页尾等)总在文末, 截断不伤正文。
    """
    anchor = -1
    for a in FOOTER_ANCHORS:
        i = d.find(a)
        if i != -1 and (anchor == -1 or i < anchor):
            anchor = i
    if anchor == -1:
        return d
    cut = anchor
    lo = max(0, anchor - 150)
    window = d[lo:anchor]
    for mark in FOOTER_HEAD:
        i = window.find(mark)
        if i != -1:
            cut = min(cut, lo + i)
    return d[:cut].rstrip(' |,-\n').rstrip()


def strip_blocks(d: str) -> str:
    # 供应商简介开头(Experienced ... to the US and Europe.)
    d = re.sub(r'^Experienced Headphones Manufacturer\s*\nChannel Technology Ltd is engaged in[^\n]*\nEstablished in 2004[^\n]*\n?', '', d)
    # Hot Sale 标题 + ♥ Our services 三行(任意位置出现的变体,♥ 或 &hearts;)
    d = re.sub(r'\n?Hot Sale [^\n]*\n(?:♥|&hearts;) Our services\n1\. Sample can be provided\.\n2\. Small volume orders accepted\.\n3\. OEM and ODM are welcome\.\n?', '', d)
    # 通用: 残留 ♥ Our services 块(标题行不同但结构相同)
    d = re.sub(r'\n?(?:♥|&hearts;) Our services\n1\. Sample can be provided\.\n2\. Small volume orders accepted\.\n3\. OEM and ODM are welcome\.\n?', '', d)
    # Company Introduction 4,000m2 整块(到 Select your favorite 或文末)
    d = re.sub(r'Company Introduction\n4,000m2 Factory\n[^\n]*\n[^\n]*\n?', '', d)
    # 其余供应商营销块(Select your favorite ... 到结尾)
    d = re.sub(r'\n?Select your favorite Retail Boxes\n?[^\n]*\n?[^\n]*\n?[^\n]*\n?Participate the Trade Shows\n?[^\n]*\n?High Reputation from Clients\n?[^\n]*\n?$', '', d)
    d = re.sub(r'\n?Select your favorite Retail Boxes[\s\S]*$', '', d)
    return d


def clean_name(name: str) -> tuple[str, list[str]]:
    flags: list[str] = []
    n = name
    n = re.sub(r'^(hot selling|hot sale|new arrival|best[- ]seller|2024 new|2025 new|latest|hot|new)\s+', '', n, flags=re.I)
    # A-2: iPhone 家族表述一律自名称移除, 资料不足逐款标待核
    if IPHONE_PAT.search(n):
        wireless = bool(re.search(r'wireless|bluetooth|\bbt\b', n, re.I))
        n = IPHONE_STRIP_PAT.sub('', n)
        n = re.sub(r'\s+(for|with|to)$', '', n, flags=re.I)
        n = re.sub(r'\s{2,}', ' ', n).strip(' -,&.')
        flags.append(
            'A-2:移除 iPhone/Beat 表述(适用机型资料待核,按参数页核对)'
            if wireless else
            'A-2:移除名称中 iPhone 表述(适用机型资料待核,需人工复核)'
        )
    # 促销词变体与拼写(Hot-Selling/Hotsale/Wirelesss 等)
    n = strip_promo(n)
    # BT 缩写仅在后接产品词时展开为 Bluetooth
    n = re.sub(r'\bBT (?=(Headset|Headphone|Earphone|Speaker))', 'Bluetooth ', n)
    n = re.sub(r'\s{2,}', ' ', n).strip(' -,.&')
    return n, flags


def clean_description(p: dict) -> tuple[str, list[str]]:
    flags: list[str] = []
    d = p.get('description') or ''
    moq = p.get('moq')

    if d.startswith('Experienced Headphones Manufacturer'):
        # 提取 Product Description.. 到页尾/促销头 之间的规格块
        # (规格块本就为空的模板行, 停止位含 Related Products, 避免把页尾当规格)
        m = re.search(r'Product Description\n([\s\S]*?)(?=\nHot Sale |\n♥ Our services|\n?Related Products|\nCompany Introduction|$)', d)
        spec = m.group(1).strip() if m else ''
        desc_a = spec + STD_BLOCK + f'- MOQ: {moq} units\n' if spec else ''
        if not spec:
            flags.append('未找到规格块,需人工补写')
            desc_a = ''
    elif d.startswith('Hot Sale'):
        desc_a = strip_blocks(d)
        desc_a = strip_nav_tail(desc_a)
        if 'Our services' in desc_a:
            flags.append('促销块残留,需复核')
        if not desc_a:
            flags.append('清洗后为空,需人工补写')
    elif d.startswith('Research & Development'):
        desc_a = strip_nav_tail(strip_blocks(d))
        flags.append('R&D 模板含竞品对比(Fiverr/Upwork)与超范围产品线,需人工重写为产品级文案')
    elif d == '':
        desc_a = ''
        flags.append('原描述为空,需按原始资料补写')
    else:
        desc_a = strip_nav_tail(strip_blocks(d))
        # Product Description/1. Features 家族为人工精选内容,仅修拼写

    # 阿里页尾引流: 先按句移除嵌在正文中间的引流句(其后的真实规格保留),
    # 再做 URL 锚点式页尾截断, 最后剥掉残留的页尾单元格
    # ([^.|\n]* 不跨单元格/换行, 防止吞掉句点后残段或误伤锚点)
    desc_a = re.sub(r'\s*Please feel free to contact us[^.|\n]*\.?', '', desc_a, flags=re.I)
    desc_a = re.sub(r'\s*Welcome to contact us[^.|\n]*\.?', '', desc_a, flags=re.I)
    desc_a = strip_alibaba_footer(desc_a)
    # 平台引流行: 含 en.alibaba.com 的行/单元格整体删除(绝不属于产品内容)
    desc_a = re.sub(r'[^\n|]*en\.alibaba\.com[^\n|]*\.?', '', desc_a)
    while True:
        new = re.sub(r'[\s|]*\s*(Related Products(?:\s*new)?|WHY US|Why Choose Us|FAQ|Product Description)\s*[\s|]*$', '', desc_a)
        if new == desc_a or not new.strip():
            break
        desc_a = new
    # 导入残留: 整表以 "Related Products" 单元格开头的去掉该单元格
    desc_a = re.sub(r'^\s*Related Products\s*[|…\n]+\s*', '', desc_a)
    # 促销词变体与拼写(Hot sell/Hot Selling/hot on sale/Wirelesss 等)
    desc_a = strip_promo(desc_a)
    # A-2: 描述中 iPhone 兼容表述移除, 资料不足标待核
    if IPHONE_PAT.search(desc_a):
        desc_a = re.sub(r'\s*\b(?:for|with|to)\s+i[\s_-]?phones?\b', '', desc_a, flags=re.I)
        desc_a = re.sub(r'\s*,?\s*\bi[\s_-]?phones?\b', '', desc_a, flags=re.I)
        desc_a = re.sub(r'[ \t]{2,}', ' ', desc_a)
        flags.append('A-2:移除描述中 iPhone 表述,适用机型资料待核')
    # 评审要求: 源文无定制证据的, 不新增定制承诺并逐款标待核
    if desc_a.strip() and not has_customization_evidence(desc_a):
        flags.append('定制能力缺逐款资料:统一新增的印标/包装/颜色材料承诺已撤回,待甲方逐款确认(待核)')
    # 清洗后为空的(原描述非空)统一补人工标记
    if not desc_a.strip() and d.strip() and not any('补写' in f for f in flags):
        flags.append('清洗后为空,需人工补写')
    return desc_a, flags


def transform(p: dict) -> dict:
    flags: list[str] = []
    name_b = p.get('name') or ''
    name_a, name_flags = clean_name(name_b)
    flags.extend(name_flags)
    desc_b = p.get('description') or ''
    desc_a, desc_flags = clean_description(p)
    flags.extend(desc_flags)
    return {
        '_id': p.get('_id'),
        'url': f"https://supplychainsai.com/products/p-{p.get('_id')}/",
        'family': p.get('productFamily') or '',
        'moq': p.get('moq'),
        'name_before': name_b,
        'name_after': name_a,
        'name_changed': name_b != name_a,
        'description_before': desc_b,
        'description_after': desc_a,
        'description_changed': desc_b != desc_a,
        'review_flags': '; '.join(flags),
    }


# 产物自检: *_after 字段不得残留的模式(评审第 1 条)
VERIFY_PATTERNS = [
    (re.compile(r'Hot[ -]?Selling|Hot\s?Sale[d]?|Hotsale|hot on sale', re.I), 'Hot selling 变体'),
    (re.compile(r'\bavaliable\b', re.I), 'avaliable'),
    # 要求分隔符: 正当连写 Bluetooth 不匹配, 只抓 Blue tooth/Blue-Tooth 类残留
    (re.compile(r'\bBlue[\s_-]tooth\b', re.I), 'Blue tooth 变体'),
    (re.compile(r'\bWirelesss\b', re.I), 'Wirelesss'),
    (re.compile(r'\bheadphoone\b', re.I), 'headphoone'),
    (re.compile(r'\bi[\s_-]?phones?\b', re.I), 'iPhone'),
    (re.compile(r'feel free to contact us|Welcome to (visit|contact)|WHY US', re.I), '阿里引流语'),
    (re.compile(r'Company Introduction'), 'Company Introduction'),
    (re.compile(r'4,000'), '4,000'),
    (re.compile(r'♥|&hearts;'), '♥'),
    (re.compile(r'Customization Options'), '统一新增定制块'),
]


def verify_rows(rows: list[dict]) -> list[tuple[str, int]]:
    """返回 [(残留模式标签, 款数)], 全零为过。"""
    out = []
    for pat, label in VERIFY_PATTERNS:
        n = sum(1 for r in rows if pat.search(r['name_after'] or '') or pat.search(r['description_after'] or ''))
        out.append((label, n))
    return out


def main(argv: list[str]) -> int:
    paths = [arg for arg in argv[1:] if arg != '--verify']
    src = paths[0] if paths else DEFAULT_SRC
    out_dir = paths[1] if len(paths) > 1 else DEFAULT_OUT_DIR
    os.makedirs(out_dir, exist_ok=True)
    prods = json.load(open(src, encoding='utf-8'))
    rows = [transform(p) for p in prods]
    out_csv = os.path.join(out_dir, 'a1-copy-pack.csv')
    out_json = os.path.join(out_dir, 'a1-copy-pack.json')
    fields = ['_id', 'url', 'family', 'moq', 'name_before', 'name_after', 'name_changed',
              'description_before', 'description_after', 'description_changed', 'review_flags']
    with open(out_csv, 'w', newline='', encoding='utf-8-sig') as f:
        w = csv.DictWriter(f, fieldnames=fields)
        w.writeheader()
        for r in rows:
            w.writerow(r)
    json.dump(rows, open(out_json, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)

    n_name = sum(1 for r in rows if r['name_changed'])
    n_desc = sum(1 for r in rows if r['description_changed'])
    n_flag = sum(1 for r in rows if r['review_flags'])
    n_empty = sum(1 for r in rows if not r['description_after'].strip())
    n_custom_pending = sum(1 for r in rows if '定制能力缺逐款资料' in r['review_flags'])
    print(f'共 {len(rows)} 款')
    print(f'名称改动: {n_name} | 描述改动: {n_desc} | 带复核标记: {n_flag} | 清洗后空描述: {n_empty}')
    print(f'定制缺据待核: {n_custom_pending} (统一新增定制承诺已全部撤回)')
    violations = verify_rows(rows)
    bad = 0
    for label, n in violations:
        print(f'  残留 {label}: {n}')
        bad += n
    print(f'CSV: {out_csv}')
    if bad and '--verify' in argv:
        print(f'FAIL: {bad} 款残留未清零')
        return 1
    print('VERIFY_OK' if not bad else f'WARN: {bad} 款残留需人工处理')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
