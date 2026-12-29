import base64
from contextlib import closing

from project_memory.authority import Authority
from project_memory.events import LAYOUT, Vault
from project_memory.validation import CHUNK, opaque
from support import Case


class TurnPages(Case):
    def setUp(self):
        super().setUp()
        self.actor = self.writer()

    def admit(self, messages):
        # Exercise real admission in one transaction for the long histories.
        with closing(Authority(self.state, self.actor["token"], self.root, lambda: self.now)) as auth:
            auth.attach("local", LAYOUT)
            auth.begin()
            vault = Vault(auth, "local")
            refs = [
                vault.append(dict(kind="message", turn=turn, text=text), opaque(), "observer")["ref"]
                for turn, text in messages
            ]
            auth.commit()
        return refs

    def session(self):
        return self.call(self.actor, "sessions")["items"][0]["session_ref"]

    def test_long_session_all_pages_and_exact_single_turns(self):
        messages = [(f"turn{i}", f"pears batch{i} " + "ripening " * 16) for i in range(1, 2002)]
        refs = self.admit(messages)
        sid = self.session()
        self.assertEqual(refs[-1], self.call(self.actor, "search", terms=["batch2001"])["items"][0]["ref"])
        for i in (1, 2001):
            params = {"session": sid, "from": i, "to": i, "verbatim": True, "limit": 1}
            page = self.call(self.actor, "turns", **params)
            self.assertNotIn("next", page)
            (turn,) = page["items"]
            (member,) = turn["members"]
            self.assertEqual((i, i), (turn["first_ordinal"], turn["last_ordinal"]))
            self.assertEqual(refs[i - 1], member["ref"])
            self.assertEqual(messages[i - 1][1].encode(), base64.b64decode(member["bytes"]))
        beyond = self.call(self.actor, "turns", session=sid, **{"from": 2002})
        self.assertEqual([], beyond["items"])
        self.assertNotIn("next", beyond)
        self.rejects("INVALID", self.actor, "turns", session=sid, **{"from": 2002, "to": 2001})

        params = dict(session=sid, verbatim=True, limit=50)
        page = self.call(self.actor, "turns", **params)
        view = page["view"]
        # A later write to a turn on the final page must stay outside this cut.
        self.admit([("turn2001", "late member"), ("later", "new turn")])
        members = []
        for i in range(41):
            self.assertEqual(view, page["view"])
            self.assertFalse(page["truncated"])
            members.extend(member for turn in page["items"] for member in turn["members"])
            if i < 40:
                page = self.call(self.actor, "turns", **params, cursor=page["next"])
        self.assertNotIn("next", page)
        self.assertEqual(refs, [m["ref"] for m in members])
        bodies = [base64.b64decode(m["bytes"]) for m in members]
        self.assertEqual([text.encode() for _, text in messages], bodies)

    def test_member_limit_is_per_page_and_never_splits_a_turn(self):
        self.admit([("small", "one")] + [("large", "")] * 2000)
        sid = self.session()
        params = dict(session=sid, limit=1)
        first = self.call(self.actor, "turns", **params)
        second = self.call(self.actor, "turns", **params, cursor=first["next"])
        self.assertEqual(2000, len(second["items"][0]["members"]))
        self.rejects("LIMIT", self.actor, "turns", session=sid, limit=2)
        self.admit([("other", "two"), ("large", "late member")])
        first = self.call(self.actor, "turns", **params)
        self.rejects("LIMIT", self.actor, "turns", **params, cursor=first["next"])
        self.rejects("LIMIT", self.actor, "turns", **params, **{"from": 2, "to": 2})
        after = self.call(self.actor, "turns", **params, **{"from": 3})
        self.assertEqual(2002, after["items"][0]["first_ordinal"])
        self.assertNotIn("next", after)

    def test_byte_budget_only_charges_the_selected_page(self):
        full = "x " * (CHUNK // 2)
        self.admit([("full", full)] * 4 + [("short", "late text"), ("big", full + "x")])
        params = dict(session=self.session(), limit=1, verbatim=True)
        first = self.call(self.actor, "turns", **params)
        self.assertEqual("observed", first["items"][0]["status"])
        second = self.call(self.actor, "turns", **params, cursor=first["next"])
        direct = self.call(self.actor, "turns", **params, **{"from": 2, "to": 2})
        self.assertEqual(direct["items"], second["items"])
        self.assertEqual(b"late text", base64.b64decode(second["items"][0]["members"][0]["bytes"]))
        wide = self.call(self.actor, "turns", **{**params, "limit": 2})
        third = self.call(self.actor, "turns", **params, cursor=second["next"])
        for turn in (wide["items"][1], third["items"][0]):
            self.assertEqual("partial", turn["status"])
            self.assertTrue(turn["members"][0]["omitted"])
            self.assertNotIn("bytes", turn["members"][0])

    def test_interleaved_turns_keep_ordinals_call_evidence_and_cursor_fences(self):
        a = self.actor
        first = self.call(a, "capture", kind="message", turn="A", text="start")
        self.call(a, "capture", kind="proposal", turn="B", action="x", call="done")
        self.call(a, "capture", kind="proposal", turn="B", action="y", call="open")
        self.call(a, "capture", kind="gap", turn="C", count=20)
        last = self.call(a, "capture", kind="message", turn="A", text="end")
        self.call(a, "capture", kind="result", turn="D", action="x", call="done", result="success")
        params = {"session": self.session(), "limit": 1, "to": 2}
        page = self.call(a, "turns", **params)
        (turn,) = page["items"]
        self.assertEqual((1, 5), (turn["first_ordinal"], turn["last_ordinal"]))
        self.assertEqual([first["ref"], last["ref"]], [m["ref"] for m in turn["members"]])
        self.call(a, "capture", kind="denial", turn="E", action="y", call="open")
        follow = {**params, "cursor": page["next"]}
        second = self.call(a, "turns", **follow)
        self.assertNotIn("next", second)
        (probe,) = second["items"]
        self.assertEqual([probe["members"][1]["call"]], probe["incompleteCalls"])
        current = self.call(a, "turns", **params, **{"from": 2})
        self.assertEqual([], current["items"][0]["incompleteCalls"])
        self.rejects("STALE_VIEW", a, "turns", **follow, verbatim=True)
        self.rejects("STALE_VIEW", self.grant("other", "reader"), "turns", **follow)
        self.call(a, "withdraw", ref=first["ref"])
        self.rejects("STALE_VIEW", a, "turns", **follow)
