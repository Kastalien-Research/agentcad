"""Independent hand-computed checks plus generative validation of the frozen oracle."""
import json
import sys
import unittest
from copy import deepcopy
from unittest.mock import patch

import oracle as o


def canon(v):
    return json.dumps(v, sort_keys=True, allow_nan=False, separators=(",", ":"))


GOLDEN = {
    "dates": ("2018-02-09", ["09/02/2018", "02/09/2018", "20180209", "2018-02"]),
    "duration": (90077, [1501, 25, 1, 17]),
    "intervals": ([-1, 2], [[-1, 0, 1, 2], [-1, 0, 1], [0, 1, 2], [0, 1]]),
    "nulls": ([7, None, None, 8], [[7, 0, 0, 8], [7, 8], [7, 7, 7, 8], [7, 8, 8, 8]]),
    "ordering": (["5", "10", "4"], [["4", "5", "10"], ["10", "5", "4"], ["10", "4", "5"], ["5", "4", "10"]]),
    "rows": ([["x", 4], ["y", 2], ["y", 3], ["x", 1]], [
        {"x": 4, "y": 2}, {"x": 1, "y": 3}, {"x": 1, "y": 2}, {"x": 4, "y": 3}]),
    "groups": ([[4, 5], [2, 3, 4]], [[9, 9], [2, 3], [4, 2], [5, 4]]),
    "rolling": ([4, 3, 6], [[4, 7, 13], [4, 4, 6], [-1, 3], [7, 9]]),
    "paths": ("src/old/archive.tar.gz", ["src/old", "archive.tar.gz", "archive.tar", "gz"]),
    "labels": ("Green Tea 7", ["green_tea_7", "green-tea-7", "GREEN_TEA_7", "greenTea7"]),
    "bounds": ({"lo": 3, "hi": 5, "values": [1, 3, 4, 5, 7]}, [
        [3, 3, 4, 5, 7], [1, 3, 4, 5, 5], [3, 3, 4, 5, 5], [3, 4, 5]]),
    "duplicates": ([1, 2, 3, 1], [[1, 2, 3], [2, 3, 1], [2, 3], [1]]),
}

# Deterministic, including negative and very large seed values.
SEEDS = [-19, -1, *range(128), 10007, 2**64+37]


class OracleTests(unittest.TestCase):
    def test_manual_actions(self):
        self.assertEqual(o.FAMILIES, list(GOLDEN))
        self.assertEqual(len(set(o.FAMILIES)), 12)
        for family, (sample, expected) in GOLDEN.items():
            descriptions = o.options(family)
            self.assertEqual(len(set(descriptions)), 4)
            self.assertTrue(all(type(s) is str and 1 <= len(s) < 80 for s in descriptions))
            descriptions.clear()
            self.assertEqual(len(o.options(family)), 4)
            for i in range(4):
                with self.subTest(family=family, action=i):
                    self.assertEqual(canon(o.apply(family, i, sample)), canon(expected[i]))

    def test_distinct_examples_and_all_choices(self):
        for family in o.FAMILIES:
            public, private = set(), set()
            for seed in SEEDS:
                inputs = [o._input(family, seed, i) for i in range(7)]
                self.assertEqual(len(set(map(canon, inputs))), 7)
                public.add(canon(inputs[0]))
                private.update(map(canon, inputs[1:]))
                for v in inputs:
                    prior = deepcopy(v)
                    outs = [o.apply(family, i, v) for i in range(4)]
                    self.assertEqual(len(set(map(canon, outs))), 4, (family, seed, v, outs))
                    self.assertEqual(v, prior)
                    self.assertTrue(all(len(canon([v, out])) <= 125 for out in outs))
                for target in range(4):
                    e = o.example(family, target, seed)
                    self.assertEqual(e, o.example(family, target, seed))
                    self.assertEqual(e, (inputs[0], o.apply(family, target, inputs[0])))
                    for choice in range(4):
                        self.assertIs(o.grade(family, target, choice, seed), choice == target)
            self.assertFalse(public.intersection(private))

    def test_grade_executes_six_distinct_hidden_values(self):
        for family in o.FAMILIES:
            for choice in [0, 2]:
                with patch.object(o, "apply", wraps=o.apply) as called:
                    result = o.grade(family, 0, choice, 53)
                self.assertIs(result, choice == 0)
                self.assertEqual(called.call_count, 12)
                pairs = [c.args for c in called.call_args_list]
                self.assertEqual([i for _, i, _ in pairs], [0, choice]*6)
                self.assertEqual({canon(v) for _, _, v in pairs},
                                 {canon(o._input(family, 53, k)) for k in range(1, 7)})

    def test_outcomes_control_grade(self):
        # If a second implementation is behaviorally equivalent, outcome grading must pass.
        old = o.apply
        def equivalent(family, index, value):
            return old(family, 1, value)
        with patch.object(o, "apply", equivalent):
            self.assertTrue(o.grade("duration", 1, 2, 7))
        # JSON booleans must not pass as integers through Python equality.
        with patch.object(o, "apply", lambda f, i, v: True if i else 1):
            self.assertFalse(o.grade("duration", 0, 1, 7))

    def test_reject_invalid_inputs(self):
        for choice in [False, True, None, -1, 4, 1.0, "1", [], {}, "an arbitrary response"]:
            self.assertFalse(o.grade("groups", 1, choice, 7))
            with self.assertRaises((TypeError, ValueError)):
                o.apply("groups", choice, [[1]])
        with self.assertRaises(ValueError):
            o.options("missing")
        with self.assertRaises(TypeError):
            o.example("dates", 2, False)
        with self.assertRaises(ValueError):
            o.grade("dates", 4, 0, 1)


if __name__ == "__main__":
    unittest.main()
