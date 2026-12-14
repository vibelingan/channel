#!/usr/bin/env python3
"""A-1 文案包生成器规则回归测试。

运行: python3 docs/site-improvement-v1.1/data/test_a1_pack_rules.py
对应 PR #95 评审第 1 条: 撤统一新增定制承诺、Wirelesss/Hot selling/
阿里引流语/iPhone 残留清零、缺据逐款标待核。
"""
import importlib.util
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('gen_a1_pack', os.path.join(HERE, 'gen-a1-pack.py'))
gen = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gen)


class TypoTests(unittest.TestCase):
    def test_wirelesss_and_headphoone(self):
        self.assertEqual(gen.fix_typos('Wirelesss Headset'), 'Wireless Headset')
        self.assertEqual(gen.fix_typos('hot headphoones'), 'hot headphones')

    def test_blue_tooth_variants_all_converge(self):
        self.assertEqual(gen.fix_typos('Blue tooth V5.0'), 'Bluetooth V5.0')
        self.assertEqual(gen.fix_typos('BLUE-TOOTH V5.0'), 'Bluetooth V5.0')
        # 正当连写保持不变(幂等)
        self.assertEqual(gen.fix_typos('Bluetooth V5.0'), 'Bluetooth V5.0')

    def test_avaliable(self):
        self.assertEqual(gen.fix_typos('Avaliable'), 'Available')


class NameTests(unittest.TestCase):
    def test_hot_selling_variants_removed(self):
        for raw in [
            'Hot-Selling Over-Ear for Bluetooth Headphones',
            'M15-Hotsale New Product M15 Active Noise Headset',
            'WH5 Hot for Mobile Phones Over Ear Headset',
            'Hot Sale Wireless Earbuds',
        ]:
            name, flags = gen.clean_name(raw)
            self.assertIsNone(gen.VERIFY_PATTERNS[0][0].search(name), raw)

    def test_iphone_removed_with_flag(self):
        name, flags = gen.clean_name('Factory Wholesale S Price I Phone Beat Headset')
        self.assertNotRegex(name, r'i[\s_-]?phones?', name)
        self.assertTrue(any('A-2' in f for f in flags))
        name2, flags2 = gen.clean_name('Stereo HiFi Earphones for iphone Headset')
        self.assertNotRegex(name2, r'i[\s_-]?phones?')
        self.assertTrue(any('A-2' in f for f in flags2))

    def test_iphone_plural_removed_no_residue_s(self):
        # 评审复算 87b9b584: 复数 "Iphones" 曾漏检且剥离残留单个 s 拼成 "Wirelesss"
        name, flags = gen.clean_name(
            'Business Noise-Canceling Microphone  Headset Long-Lasting Wireless Iphones Headphones'
        )
        self.assertEqual(
            name,
            'Business Noise-Canceling Microphone Headset Long-Lasting Wireless Headphones',
        )
        self.assertNotRegex(name, r'i[\s_-]?phones?')
        self.assertTrue(any('A-2' in f for f in flags))

    def test_hifi_phone_not_false_positive(self):
        name, flags = gen.clean_name('HIFI Phone Headsets Stereo')
        self.assertIn('HIFI Phone', name)
        self.assertFalse(any('A-2' in f for f in flags))
        # 复数形态同样不得误删("HIFI Phones" 词中的 I 不作 iPhone 起点)
        name2, flags2 = gen.clean_name('Subwoofer HIFI Phones Stereo Headsets')
        self.assertIn('HIFI Phones', name2)
        self.assertFalse(any('A-2' in f for f in flags2))


class DescriptionTests(unittest.TestCase):
    def test_experienced_template_has_no_customization_promise(self):
        p = {
            'name': 'ANC BT Headset',
            'moq': 10,
            'description': (
                'Experienced Headphones Manufacturer\n'
                'Channel Technology Ltd is engaged in research.\n'
                'Product Description\n'
                '1. Category: wireless ANC headset\n'
                '2. Battery: 30h\n'
                'Company Introduction\n4,000m2 Factory\nline\nline\n'
            ),
        }
        desc, flags = gen.clean_description(p)
        self.assertIn('Lead Time & Ordering', desc)
        self.assertIn('MOQ: 10 units', desc)
        self.assertNotIn('Customization Options', desc)
        self.assertNotIn('Logo printing', desc)
        self.assertNotIn('Retail packaging', desc)
        self.assertNotIn('Custom colors', desc)
        self.assertNotIn('4,000', desc)

    def test_experienced_template_empty_spec_flagged(self):
        p = {
            'name': 'X Headset', 'moq': 100,
            'description': (
                'Experienced Headphones Manufacturer\n'
                'Channel Technology Ltd is engaged in research.\n'
                'Product Description\n'
                'Related Products\nCompany Introduction\n4,000m2 Factory\nx\ny\n'
            ),
        }
        desc, flags = gen.clean_description(p)
        self.assertEqual(desc.strip(), '')
        self.assertTrue(any('未找到规格块' in f for f in flags))

    def test_alibaba_footer_tail_stripped_spec_kept(self):
        p = {
            'name': 'N Headset', 'moq': 50,
            'description': (
                '1. Driver: 40mm | 2. Impedance: 32ohm\n'
                'Related Products | WHY US | FAQ | Please feel free to contact us for any inquiry! | '
                'Welcome to visit our website: https://example.com/x'
            ),
        }
        desc, flags = gen.clean_description(p)
        self.assertIn('40mm', desc)
        self.assertNotIn('Related Products', desc)
        self.assertNotIn('feel free to contact us', desc)
        self.assertNotIn('Welcome to visit', desc)

    def test_en_alibaba_platform_line_removed(self):
        p = {
            'name': 'Y Headset', 'moq': 100,
            'description': '2. Impedance: 32ohm\nWHY US\nFAQen.alibaba.com to find more products.',
        }
        desc, flags = gen.clean_description(p)
        self.assertNotIn('en.alibaba.com', desc)
        self.assertIn('32ohm', desc)

    def test_midtext_discount_sentence_removed_rest_kept(self):
        p = {
            'name': 'Z Headset', 'moq': 100,
            'description': 'Immersive Wireless HeadsetsWelcome to contact us for a bigger discount for delivery. | BT version | V5.0',
        }
        desc, flags = gen.clean_description(p)
        self.assertNotIn('Welcome to contact us', desc)
        self.assertNotIn('bigger discount', desc)
        self.assertIn('BT version', desc)
        self.assertIn('V5.0', desc)

    def test_iphone_compatibility_removed_and_flagged(self):
        p = {
            'name': 'W Wired Headphone', 'moq': 100,
            'description': 'free wired control/mic 3.5mm wired headphones for iphone | Drivers Size | 40mm',
        }
        desc, flags = gen.clean_description(p)
        self.assertNotRegex(desc, r'i[\s_-]?phones?')
        self.assertIn('Drivers Size', desc)
        self.assertTrue(any('A-2' in f for f in flags))

    def test_iphone_plural_compatibility_removed(self):
        # 复数兼容表述("for iphones")同样移除并标待核, 不残留单个 s
        p = {
            'name': 'V Wireless Headset', 'moq': 100,
            'description': 'BT 5.0 stable connection for iphones and tablets | Driver | 40mm',
        }
        desc, flags = gen.clean_description(p)
        self.assertNotRegex(desc, r'i[\s_-]?phones?')
        self.assertNotIn('for s', desc)
        self.assertIn('Driver', desc)
        self.assertTrue(any('A-2' in f for f in flags))

    def test_cell_phone_word_not_false_positive(self):
        # "Cell Phone"/"to Phones" 是普通电话表述, 不是 Apple iPhone 兼容
        p = {
            'name': 'C Cell Phone Headset', 'moq': 100,
            'description': 'BT connections to Phones, Tablets, TV and PC | Driver | 40mm',
        }
        desc, flags = gen.clean_description(p)
        self.assertIn('Phones, Tablets', desc)
        self.assertFalse(any('A-2' in f for f in flags))

    def test_customization_pending_flag_only_without_evidence(self):
        p_no_ev = {'name': 'A Headset', 'moq': 10,
                   'description': '1. Driver: 40mm\n2. Impedance: 32ohm'}
        _, flags = gen.clean_description(p_no_ev)
        self.assertTrue(any('定制能力缺逐款资料' in f for f in flags))
        p_ev = {'name': 'A Headset', 'moq': 10,
                'description': '1. Driver: 40mm\nOEM and ODM orders supported for this model'}
        _, flags2 = gen.clean_description(p_ev)
        self.assertFalse(any('定制能力缺逐款资料' in f for f in flags2))

    def test_included_packaging_and_keywords_are_not_customization(self):
        for text in (
            'Package / With packaging, power Cable and Aux cable',
            'Package contents: cable, customer manual and logo sticker',
            'Branding / Logo / OEM / ODM', 'Custom Wireless Headset',
            'Custom packaging is not available', 'No custom logo printing available',
            'We do not support custom packaging', 'Battery: 380 mAh customizable',
        ):
            with self.subTest(text=text):
                cleaned, flags = gen.clean_description({'description': text})
                self.assertEqual(cleaned, text)
                self.assertTrue(any('定制能力缺逐款资料' in f for f in flags))

    def test_explicit_source_claims_can_be_identified(self):
        for text in (
            'Custom Logo Supported', 'Custom logo printing available',
            'We support custom packaging', 'Custom colours are available',
            'Full OEM & ODM support including branded packaging',
        ):
            with self.subTest(text=text):
                _, flags = gen.clean_description({'description': text})
                self.assertFalse(any('定制能力缺逐款资料' in f for f in flags))

    def test_hot_sell_in_description_removed(self):
        p = {'name': 'H Headset', 'moq': 10,
             'description': 'Hot sell adjustable head band BT5.0 wireless headphoones with mic'}
        desc, _flags = gen.clean_description(p)
        self.assertNotRegex(desc, r'hot sell|headphoone', desc)


class TransformVerifyTests(unittest.TestCase):
    def test_transform_schema(self):
        r = gen.transform({'_id': 'x1', 'name': 'Hot Sale Earbuds', 'moq': 5,
                           'description': 'Simple description', 'productFamily': 'headphones'})
        for key in ('_id', 'url', 'family', 'moq', 'name_before', 'name_after', 'name_changed',
                    'description_before', 'description_after', 'description_changed', 'review_flags'):
            self.assertIn(key, r)
        self.assertTrue(r['url'].endswith('/products/p-x1/'))

    def test_verify_rows_detects_residue(self):
        # 手工构造脏行: transform 会先清洗, 不能用它造残留样本
        bad = {'name_after': 'Clean Name', 'description_after': 'Still says Wirelesss here'}
        counts = dict(gen.verify_rows([bad]))
        self.assertEqual(counts['Wirelesss'], 1)
        good = {'name_after': 'Clean Name', 'description_after': 'Wireless headset with 40mm driver, OEM supported'}
        counts2 = dict(gen.verify_rows([good]))
        self.assertTrue(all(v == 0 for v in counts2.values()), counts2)

    def test_verify_rows_detects_iphone_plural(self):
        # 复数 "Iphones" 残留必须被自检逮住(本轮漏检根因: verify 词边界单数)
        bad = {'name_after': 'Long-Lasting Wireless Iphones Headphones', 'description_after': ''}
        counts = dict(gen.verify_rows([bad]))
        self.assertEqual(counts['iPhone'], 1)
        ok = {'name_after': 'Long-Lasting Wireless Headphones', 'description_after': 'for Cell Phones'}
        counts2 = dict(gen.verify_rows([ok]))
        self.assertEqual(counts2['iPhone'], 0)


if __name__ == '__main__':
    unittest.main(verbosity=2)
