"""Independently specified grapheme and byte cuts through the actual broker."""

import base64
import hashlib
from unittest.mock import patch

from project_memory.graphemes import aligned
from support import Case


class TextRanges(Case):
    def setUp(self):
        super().setUp()
        self.actor = self.writer()

    def save(self, text):
        return self.call(self.actor, "capture", kind="message", text=text)["ref"]

    def read(self, ref, lo, hi, encoding="text"):
        return self.call(self.actor, "read", ref=ref, lo=lo, hi=hi, encoding=encoding)["items"][0]

    def invalid(self, ref, lo, hi):
        self.rejects("BYTE_BOUNDARY", self.actor, "read", ref=ref, lo=lo, hi=hi, encoding="text")

    def test_split_scalar_before_and_after_combining_mark_and_valid_empty_ranges(self):
        prefix = "a " * 32767 + "!"
        tail = "€e\u0301🙂"
        raw = (prefix + tail).encode()
        ref = self.save(prefix + tail)
        self.invalid(ref, 65535, 65536)
        self.invalid(ref, 65536, 65538)
        self.invalid(ref, 65536, 65536)
        self.invalid(ref, 65538, 65539)
        self.invalid(ref, 65539, 65541)
        self.invalid(ref, 65539, 65539)
        self.rejects("BYTE_BOUNDARY", self.actor, "read", ref=ref, encoding="text")
        for at in (0, 65535, 65538, 65541, len(raw)):
            item = self.read(ref, at, at)
            self.assertEqual((item["range"], item["value"]), ([at, at], ""))
            self.assertEqual(item["rangeDigest"], hashlib.sha256(b"").hexdigest())
        cut = self.read(ref, 65535, len(raw))
        self.assertEqual((cut["value"], cut["nbytes"]), (tail, len(raw)))
        self.assertEqual(cut["digest"], hashlib.sha256(raw).hexdigest())
        self.assertEqual(cut["rangeDigest"], hashlib.sha256(tail.encode()).hexdigest())
        pieces = [(0, 65536), (65536, 65539), (65539, 65543), (65543, len(raw))]
        self.assertEqual(
            raw, b"".join(base64.b64decode(self.read(ref, i, j, "base64")["value"]) for i, j in pieces)
        )
        self.assertEqual("", self.read(ref, 65536, 65536, "base64")["value"])

    def test_multi_scalar_sequences_are_atomic_in_both_directions(self):
        # Each literal below is one character for the purposes of the text API.
        for cluster, cut in [
            ("👩🏽‍🔧", "👩🏽‍"),
            ("👍🏾", "👍"),
            ("🇨🇦", "🇨"),
            ("1️⃣", "1"),
            ("\r\n", "\r"),
            ("각", "가"),
            ("क्ष", "क्"),
            ("a\u0301\u0323", "a\u0301"),
        ]:
            with self.subTest(cluster=cluster):
                prefix = "⛵!"
                text = prefix + cluster + "?"
                ref = self.save(text)
                lo = len(prefix.encode())
                mid, hi = lo + len(cut.encode()), lo + len(cluster.encode())
                self.assertEqual(cluster, self.read(ref, lo, hi)["value"])
                self.invalid(ref, lo, mid)
                self.invalid(ref, mid, hi)
                self.invalid(ref, mid, mid)

    def test_all_offsets_including_regional_indicator_parity_and_long_cluster(self):
        clusters = ["🇮🇳", "🇨🇦", "🇦", " ", "🧑🏻‍🚀", "e\u0301", "\r\n", "한"]
        text = "".join(clusters).encode()
        edges = {0}
        for group in clusters:
            edges.add(max(edges) + len(group.encode()))
        requests = [(text, i, j) for i in range(len(text) + 1) for j in range(i, len(text) + 1)]
        for (_, lo, hi), result in zip(requests, aligned(requests), strict=True):
            self.assertEqual(result == (lo, hi), lo in edges and hi in edges, (lo, hi))
        # No fixed amount of lookbehind can establish this boundary.
        long_cluster = "g" + "\u0301" * 32768
        ref = self.save(long_cluster + "ok")
        self.invalid(ref, 65535, 65537)
        self.invalid(ref, 65535, 65535)
        self.assertEqual("ok", self.read(ref, 65537, 65539)["value"])

    def test_previews_are_aligned_for_the_exact_reader(self):
        # Byte 256 splits a decomposed accent and byte 512 splits a joined emoji.
        text = "needle " + "a " * 124 + "e\u0301" + " " * 250 + "👩‍🔧" + " tail"
        ref = self.save(text)
        hit = self.call(self.actor, "search", terms=["needle"])["items"][0]
        self.assertEqual([0, 255], hit["range"])
        self.assertEqual(hit["snippet"], self.read(ref, *hit["range"])["value"])
        sql = self.call(self.actor, "query", sql="SELECT ref,text,fidelity FROM events")["items"][0]
        self.assertEqual((sql["fidelity"], len(sql["text"].encode())), ("excerpt", 508))
        self.assertEqual(sql["text"], self.read(ref, 0, 508)["value"])
        # A search window starting exactly between base and accent must trim the whole leading cluster.
        second = self.save("e\u0301" + " " * 78 + "target")
        hit = self.call(self.actor, "search", terms=["target"])["items"][0]
        self.assertEqual(hit["range"][0], 3)
        self.assertEqual(hit["snippet"], self.read(second, *hit["range"])["value"])

    def test_no_authority_or_implicit_fallback_when_text_validation_is_unavailable(self):
        ref = self.save("e\u0301")
        outsider = self.grant("visitor", "reader")
        with patch("project_memory.graphemes.NODE", None):
            self.rejects("UNAVAILABLE", self.actor, "read", ref=ref, lo=0, hi=1, encoding="text")
            self.rejects("UNAVAILABLE", outsider, "read", ref=ref, lo=0, hi=1, encoding="text")
            self.assertEqual(b"e", base64.b64decode(self.read(ref, 0, 1, "base64")["value"]))
        self.call(self.actor, "withdraw", ref=ref)
        self.rejects("UNAVAILABLE", self.actor, "read", ref=ref, lo=0, hi=1, encoding="text")
