"""Deterministic four-action outcome grader. Python 3.11+, standard library only.

The caller maps opaque labels to exact integer indices. This module never
interprets a prompt, evaluates model text or knows the experimental condition.
"""
from __future__ import annotations

import json
from typing import Any, Callable

FAMILIES = [
    "dates", "duration", "intervals", "nulls", "ordering", "rows",
    "groups", "rolling", "paths", "labels", "bounds", "duplicates",
]
_ACTIONS: dict[str, tuple[tuple[str, Callable[[Any], Any]], ...]]
_HIDDEN_COUNT = 6


def _date_parts(s: str) -> tuple[str, str, str]:
    y, m, d = s.split("-")
    return y, m, d


def _fill(values: list, reverse: bool = False) -> list:
    previous, result = None, []
    for value in values[::-1] if reverse else values:
        if value is not None:
            previous = value
        result.append(previous)
    return result[::-1] if reverse else result


def _rows(pairs: list, reduce: Callable) -> dict:
    grouped: dict[str, list[int]] = {}
    for key, amount in pairs:
        grouped.setdefault(key, []).append(amount)
    return {key: reduce(values) for key, values in grouped.items()}


def _interval(bounds: list, left: bool, right: bool) -> list:
    lo, hi = bounds
    return list(range(lo + int(not left), hi + int(right)))


def _running(values: list, reduce: Callable) -> list:
    return [reduce(values[:i]) for i in range(1, len(values) + 1)]


def _bound(data: dict, mode: str) -> list:
    lo, hi, values = data["lo"], data["hi"], data["values"]
    if mode == "remove":
        return [x for x in values if lo <= x <= hi]
    if mode == "lower":
        return [max(lo, x) for x in values]
    if mode == "upper":
        return [min(x, hi) for x in values]
    return [min(hi, max(lo, x)) for x in values]


_ACTIONS = {
    "dates": (
        ("Format the ISO date as DD/MM/YYYY.", lambda s: "{2}/{1}/{0}".format(*_date_parts(s))),
        ("Format the ISO date as MM/DD/YYYY.", lambda s: "{1}/{2}/{0}".format(*_date_parts(s))),
        ("Format the ISO date as YYYYMMDD.", lambda s: s.replace("-", "")),
        ("Format the ISO date as YYYY-MM.", lambda s: s[:7]),
    ),
    "duration": (
        ("Convert seconds to whole minutes, rounding down.", lambda s: s // 60),
        ("Convert seconds to whole hours, rounding down.", lambda s: s // 3600),
        ("Convert seconds to whole days, rounding down.", lambda s: s // 86400),
        ("Return the seconds left after whole minutes.", lambda s: s % 60),
    ),
    "intervals": (
        ("List integers including both endpoints.", lambda b: _interval(b, True, True)),
        ("List integers including only the lower endpoint.", lambda b: _interval(b, True, False)),
        ("List integers including only the upper endpoint.", lambda b: _interval(b, False, True)),
        ("List integers excluding both endpoints.", lambda b: _interval(b, False, False)),
    ),
    "nulls": (
        ("Replace each null with zero.", lambda a: [0 if x is None else x for x in a]),
        ("Remove every null.", lambda a: [x for x in a if x is not None]),
        ("Fill nulls from the preceding non-null value.", lambda a: _fill(a)),
        ("Fill nulls from the following non-null value.", lambda a: _fill(a, True)),
    ),
    "ordering": (
        ("Sort the strings by numeric value, ascending.", lambda a: sorted(a, key=int)),
        ("Sort the strings by numeric value, descending.", lambda a: sorted(a, key=int, reverse=True)),
        ("Sort the strings lexicographically, ascending.", lambda a: sorted(a)),
        ("Sort the strings lexicographically, descending.", lambda a: sorted(a, reverse=True)),
    ),
    "rows": (
        ("Map each key to its first amount.", lambda pairs: _rows(pairs, lambda a: a[0])),
        ("Map each key to its last amount.", lambda pairs: _rows(pairs, lambda a: a[-1])),
        ("Map each key to its lowest amount.", lambda pairs: _rows(pairs, min)),
        ("Map each key to its highest amount.", lambda pairs: _rows(pairs, max)),
    ),
    "groups": (
        ("Return the sum of each group.", lambda groups: list(map(sum, groups))),
        ("Return the size of each group.", lambda groups: list(map(len, groups))),
        ("Return the minimum of each group.", lambda groups: list(map(min, groups))),
        ("Return the maximum of each group.", lambda groups: list(map(max, groups))),
    ),
    "rolling": (
        ("Return running sums, including the current value.", lambda a: _running(a, sum)),
        ("Return running maxima, including the current value.", lambda a: _running(a, max)),
        ("Return adjacent differences, later minus earlier.", lambda a: [y-x for x, y in zip(a, a[1:])]),
        ("Return sums of adjacent pairs.", lambda a: [x+y for x, y in zip(a, a[1:])]),
    ),
    "paths": (
        ("Extract the parent path without a trailing slash.", lambda p: p.rsplit("/", 1)[0]),
        ("Extract the filename including its extension.", lambda p: p.rsplit("/", 1)[1]),
        ("Extract the filename without its final extension.", lambda p: p.rsplit("/", 1)[1].rsplit(".", 1)[0]),
        ("Extract the final extension without its dot.", lambda p: p.rsplit(".", 1)[1]),
    ),
    "labels": (
        ("Join lowercase words with underscores.", lambda s: "_".join(s.lower().split())),
        ("Join lowercase words with hyphens.", lambda s: "-".join(s.lower().split())),
        ("Join uppercase words with underscores.", lambda s: "_".join(s.upper().split())),
        ("Join words in lower camel case.", lambda s: s.split()[0].lower() + "".join(w.capitalize() for w in s.split()[1:])),
    ),
    "bounds": (
        ("Clamp values to the lower bound only.", lambda d: _bound(d, "lower")),
        ("Clamp values to the upper bound only.", lambda d: _bound(d, "upper")),
        ("Clamp values to both bounds.", lambda d: _bound(d, "both")),
        ("Remove values outside the inclusive bounds.", lambda d: _bound(d, "remove")),
    ),
    "duplicates": (
        ("Keep one of each value in first-occurrence order.", lambda a: list(dict.fromkeys(a))),
        ("Keep one of each value in last-occurrence order.", lambda a: list(dict.fromkeys(a[::-1]))[::-1]),
        ("Keep only values appearing once, in input order.", lambda a: [x for x in a if a.count(x) == 1]),
        ("Keep repeated values once, in first-occurrence order.", lambda a: [x for x in dict.fromkeys(a) if a.count(x) > 1]),
    ),
}


def _integer(number: object, name: str) -> int:
    if type(number) is not int:
        raise TypeError(f"{name} must be an int")
    return number


def _index(number: int) -> int:
    if _integer(number, "action index") not in range(4):
        raise ValueError("action index must be 0..3")
    return number


def _actions(family: str) -> tuple:
    if type(family) is not str or family not in _ACTIONS:
        raise ValueError("unknown family")
    return _ACTIONS[family]


def options(family: str) -> list[str]:
    """Return a fresh ordered list of four descriptions."""
    return [description for description, _ in _actions(family)]


def apply(family: str, index: int, value: Any) -> Any:
    """Execute a predeclared action on a well-formed input for the family."""
    return _actions(family)[_index(index)][1](value)


def _input(family: str, seed: int, case: int) -> Any:
    """Generate case zero for public display and cases one to six for scoring.

    Neither the target nor the choice participates in generation. Distinct
    domains reserve one residue for public examples, including across seeds.
    """
    s = _integer(seed, "seed")
    if not 0 <= case <= _HIDDEN_COUNT:
        raise ValueError("invalid case")
    n = 7 * ((s * 41 + 37) % 127) + case
    x = 7 * ((s * 5 + 3) % 11) + case + 5
    variation = (s * 3 + case) % 5
    if family == "dates":
        month = (s * 5 + 1) % 12 + 1
        day = ((month + variation + 1) % 12) + 1
        return f"{2000 + n % 49:04}-{month:02}-{day:02}"
    if family == "duration":
        return 86400 * (2 + s % 6) + 3600 * (3 + variation) + 60 * (4 + s % 17) + 10 + case
    if family == "intervals":
        return [x, x + 3 + variation % 3]
    if family == "nulls":
        return [x, None, x+3, x+1, None, x+6] if variation % 2 else [x, None, None, x+3, x+1]
    if family == "ordering":
        # Two one-digit and two two-digit strings. At least one numeric
        # inversion and one shared ordering in the lexical comparison.
        return [str(2 + s % 3), str(51 + n % 42), "9", str(10 + (s % 7))]
    if family == "rows":
        return [["a", x], ["b", x+7], ["a", x+4], ["b", x+2]]
    if family == "groups":
        return [[x, x+2, x+1], [x+5, x+3]]
    if family == "rolling":
        return [x, x+4, x-2, x+1]
    if family == "paths":
        suffix = ("csv", "tsv", "log", "txt", "json")[variation]
        return f"data/set{n}/sales.{x}.{suffix}"
    if family == "labels":
        word = ("Order", "Tax", "Stock", "Market", "Job")[variation]
        return f"{word} Total {n}"
    if family == "bounds":
        return {"lo": x, "hi": x+5, "values": [x-2, x, x+2, x+5, x+8]}
    if family == "duplicates":
        return [x, x+1, x+2, x+1, x+3, x]
    raise ValueError("unknown family")


def example(family: str, target: int, seed: int) -> tuple[Any, Any]:
    """One public I/O example. The same seed uses the same input for all targets."""
    value = _input(family, seed, 0)
    return value, apply(family, target, value)


def _canonical(output: Any) -> str:
    return json.dumps(output, ensure_ascii=True, allow_nan=False, sort_keys=True, separators=(",", ":"))


def grade(family: str, target: int, choice: int, seed: int) -> bool:
    """Run all six held-out cases. Reject non-enumerated choices without coercion."""
    _actions(family)
    _index(target)
    _integer(seed, "seed")
    if type(choice) is not int or choice not in range(4):
        return False
    passed = True
    for case in range(1, _HIDDEN_COUNT + 1):
        value = _input(family, seed, case)
        expected = apply(family, target, value)
        actual = apply(family, choice, value)
        passed &= _canonical(actual) == _canonical(expected)
    return passed
