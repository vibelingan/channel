#!/usr/bin/env python3
# A-1 商品文案清洗包生成器: 528 款 before/after + 复核标记
# 规则依据 V1.1 方案 A-1/A-2: 去供应商模板/促销套话, 修正拼写, 仅保留有资料支持的兼容声明
import json, re, csv, sys

SRC = '/tmp/v11-audit/products-live.json'
OUT_CSV = '/tmp/v11-audit/a1-copy-pack.csv'
OUT_JSON = '/tmp/v11-audit/a1-copy-pack.json'

NAV_JUNK = re.compile(
    r'\n?\s*(Product Description|Related Products|Why Choose Us|FAQ)\s*$',
)
NAV_TAIL = 'Product Description\nRelated Products\nWhy Choose Us\nFAQ'

STD_BLOCK = (
    '\n\nCustomization Options\n'
    '- Logo printing and custom branding (OEM/ODM)\n'
    '- Retail packaging: choose existing designs or custom artwork\n'
    '- Custom colors and materials on request\n'
    '\nLead Time & Ordering\n'
    '- Sample availability and lead time: confirmed by our sales team with your enquiry\n'
    '- Bulk production lead time: confirmed with your quotation\n'
)

def strip_nav_tail(d: str) -> str:
    while True:
        new = re.sub(r'\n?\s*Product Description\s*\n?\s*Related Products\s*\n?\s*Why Choose Us\s*\n?\s*FAQ\s*$', '', d)
        if new == d:
            return d.rstrip()
        d = new

def fix_typos(t: str) -> str:
    t = re.sub(r'\bavaliable\b', 'available', t, flags=re.I)
    t = re.sub(r'\bBlue ?tooth\b', 'Bluetooth', t, flags=re.I)
    return t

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
    flags = []
    n = name
    n = re.sub(r'^(hot selling|hot sale|new arrival|best[- ]seller|2024 new|2025 new|latest|hot|new)\s+', '', n, flags=re.I)
    # 品牌兼容表述(A-2): iPhone 家族
    if re.search(r'i\s*phone', n, re.I):
        if re.search(r'wireless|bluetooth|\bbt\b', n, re.I):
            n = re.sub(r'\s*(with |for )?(Apple\s+)?i\s*phone( beat)?', '', n, flags=re.I)
            n = re.sub(r'\s+(for|with|to)$', '', n, flags=re.I)
            n = re.sub(r'\s{2,}', ' ', n).strip(' -,&')
            flags.append('A-2:移除 iPhone/Beat 表述(无线产品改为按参数页核对机型);需甲方补充资料支持的适用机型')
        else:
            flags.append('A-2:含 iPhone 类表述但非无线产品,需人工改写')
    # BT 缩写仅在后接产品词时展开为 Bluetooth
    n = re.sub(r'\bBT (?=(Headset|Headphone|Earphone|Speaker))', 'Bluetooth ', n)
    n = fix_typos(n)
    n = re.sub(r'\s{2,}', ' ', n).strip()
    return n, flags

def transform(p: dict) -> dict:
    flags = []
    d = p.get('description') or ''
    family = p.get('productFamily') or ''
    name_b = p.get('name') or ''
    name_a, name_flags = clean_name(name_b)
    flags.extend(name_flags)
    moq = p.get('moq')

    if d.startswith('Experienced Headphones Manufacturer'):
        # 提取 Product Description.. 到 Hot Sale 头 之间的规格块
        m = re.search(r'Product Description\n([\s\S]*?)(?=\nHot Sale |\n♥ Our services|\nCompany Introduction|$)', d)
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
        desc_a = fix_typos(desc_a)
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
    # 通用: 拼写修正落在最终文
    desc_a = fix_typos(desc_a)
    # iPhone 表述出现在描述里的(A-2)
    if re.search(r'i\s*phone', desc_a, re.I):
        flags.append('A-2:描述含 iPhone 表述,需核对适用机型')
    return {
        '_id': p.get('_id'),
        'url': f"https://supplychainsai.com/products/p-{p.get('_id')}/",
        'family': family,
        'moq': moq,
        'name_before': name_b,
        'name_after': name_a,
        'name_changed': name_b != name_a,
        'description_before': d,
        'description_after': desc_a,
        'description_changed': d != desc_a,
        'review_flags': '; '.join(flags),
    }

def main():
    prods = json.load(open(SRC))
    rows = [transform(p) for p in prods]
    fields = ['_id','url','family','moq','name_before','name_after','name_changed',
              'description_before','description_after','description_changed','review_flags']
    with open(OUT_CSV, 'w', newline='', encoding='utf-8-sig') as f:
        w = csv.DictWriter(f, fieldnames=fields)
        w.writeheader()
        for r in rows: w.writerow(r)
    json.dump(rows, open(OUT_JSON,'w'), ensure_ascii=False, indent=1)
    # 统计
    n_name = sum(1 for r in rows if r['name_changed'])
    n_desc = sum(1 for r in rows if r['description_changed'])
    n_flag = sum(1 for r in rows if r['review_flags'])
    n_empty_after = sum(1 for r in rows if not r['description_after'].strip())
    print(f'共 {len(rows)} 款')
    print(f'名称改动: {n_name} | 描述改动: {n_desc} | 带复核标记: {n_flag} | 清洗后空描述: {n_empty_after}')
    # 残留检测
    for pat, label in [(r'Hot Sale', 'Hot Sale'), (r'avaliable', 'avaliable'), (r'4,000', '4,000'),
                       (r'Company Introduction', 'Company Introduction'), (r'♥', '♥')]:
        left = sum(1 for r in rows if re.search(pat, r['description_after'], re.I))
        print(f'  残留 {label}: {left}')
if __name__ == '__main__':
    main()
