"""Unit tests for pure-Python Surplife IOTBT Segment protocol codec."""

import os
import sys
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import surplife_protocol as proto


class SurplifeProtocolTests(unittest.TestCase):
    def test_wrap_command_header_and_seq_rollover(self):
        pkt = proto.wrap_command(b"\xEA\x81\x8A\x8B", cmd_family=0x0A, seq=257)
        self.assertEqual(len(pkt), 12)
        self.assertEqual(list(pkt[:8]), [0x00, 0x01, 0x80, 0x00, 0x00, 0x04, 0x05, 0x0A])
        self.assertEqual(bytes(pkt[8:]), b"\xEA\x81\x8A\x8B")

    def test_segment_command_single_and_multi_chunk(self):
        short_pkts = proto.segment_command(b"\x01\x02\x03", cmd_family=0x0B, seq=5, max_segment=182)
        self.assertEqual(len(short_pkts), 1)
        self.assertEqual(short_pkts[0][0], 0x00)

        payload = bytes(range(40))
        chunks = proto.segment_command(payload, cmd_family=0x0B, seq=9, max_segment=20)
        self.assertGreater(len(chunks), 2)
        for ch in chunks:
            self.assertLessEqual(len(ch), 20)
            self.assertEqual(ch[0], 0x40)
            self.assertEqual(ch[1], 9)
        self.assertEqual(chunks[0][2:4], bytearray([0x00, 0x00]))
        self.assertEqual((chunks[0][4] << 8) | chunks[0][5], len(payload))
        self.assertEqual(chunks[0][7], 0x0B)
        self.assertEqual(chunks[-1][2] & 0x80, 0x80)
        reassembled = bytes(chunks[0][8:]) + b"".join(bytes(c[5:]) for c in chunks[1:])
        self.assertEqual(reassembled, payload)

    def test_power_and_brightness_checksums_and_clamping(self):
        on_pkt = proto.build_power_command(True, seq=2, delay=0x14)
        raw_on = on_pkt[8:]
        self.assertEqual(len(raw_on), 13)
        self.assertEqual(raw_on[0], 0x3B)
        self.assertEqual(raw_on[1], 0x23)
        self.assertEqual(raw_on[-1], sum(raw_on[:-1]) & 0xFF)

        off_pkt = proto.build_power_command(False, seq=3)
        self.assertEqual(off_pkt[8 + 1], 0x24)

        bri_hi = proto.build_brightness_command(150, seq=4)
        self.assertEqual(bri_hi[8 + 4], 100)
        self.assertEqual(bri_hi[8 + 6], 100)
        self.assertEqual(bri_hi[-1], sum(bri_hi[8:-1]) & 0xFF)

        bri_lo = proto.build_brightness_command(-5, seq=4)
        self.assertEqual(bri_lo[8 + 4], 0)

    def test_pack_hue_saturation_known_vector(self):
        # Hue 151, Sat 100 -> 0x4B, 0xE4
        hs_hi, hs_lo = proto.pack_hue_saturation(151, 100)
        self.assertEqual((hs_hi, hs_lo), (0x4B, 0xE4))

    def test_solid_color_payload_structure(self):
        payload = proto.build_solid_color_payload(255, 0, 0, brightness_pct=80, segment_count=20)
        self.assertEqual(len(payload), 7 + 20 * 4)
        self.assertEqual(list(payload[:7]), [0xE1, 0x03, 0x00, 20, 0x00, 0x00, 20])
        self.assertEqual(list(payload[7:11]), [0xA1, 0x00, 100, 80])

    def test_all_effect_scenes_build_valid_packets(self):
        for idx, name in enumerate(proto.EFFECT_SCENES.keys()):
            pkts = proto.build_scene_packets(name, brightness_pct=90, seq=idx, max_segment=182)
            self.assertEqual(len(pkts), 1)
            raw = pkts[0][8:]
            self.assertEqual(raw[0], 0xE1)
            self.assertEqual(raw[1], 0x01)
            self.assertEqual(raw[3], 90)
            palette_len = raw[14]
            self.assertEqual(len(raw), 15 + palette_len * 4)

    def test_parse_state_response_with_header(self):
        frame = bytearray([
            0x00, 0x01, 0x80, 0x00, 0x00, 0x12, 0x13, 0x0A,
            0xEA, 0x81, 0x01, 0x00, 0x56, 0x09, 0x23, 0x24,
            0x01, 0x32, 0x00, 0x4B, 0xE4, 0x64, 0x00, 0x50,
        ])
        parsed = proto.parse_state_response(frame)
        self.assertIsNotNone(parsed)
        self.assertTrue(parsed["on"])
        self.assertEqual(parsed["mode"], "static")
        self.assertEqual(parsed["hue"], 151)
        self.assertEqual(parsed["saturation"], 100)
        self.assertEqual(parsed["value"], 100)
        self.assertEqual(parsed["white_brightness"], 80)

    def test_parse_state_response_json_wrapped_hex(self):
        hdr = bytearray([0x04, 0x04, 0x80, 0x00, 0x00, 0x4D, 0x4E, 0x0C])
        body = b'{"code":0,"payload":"EA810100AA082424013CF004644E00000100240001000003000001"}'
        parsed = proto.parse_state_response(hdr + body)
        self.assertIsNotNone(parsed)
        self.assertFalse(parsed["on"])
        self.assertEqual(parsed["mode"], "static")
        self.assertEqual(parsed["speed"], 60)
        self.assertEqual(parsed["hue"], 8)
        self.assertEqual(parsed["saturation"], 100)
        self.assertEqual(parsed["value"], 78)


if __name__ == "__main__":
    unittest.main()
