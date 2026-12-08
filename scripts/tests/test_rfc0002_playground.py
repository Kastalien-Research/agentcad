"""Exercise the single-click setup with independent Inspector response objects."""

import importlib.util
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock


path = Path(__file__).resolve().parents[1] / "rfc0002-bind-playground.py"
spec = importlib.util.spec_from_file_location("rfc0002_binding", path)
binding = importlib.util.module_from_spec(spec)
spec.loader.exec_module(binding)


class PlaygroundBindingTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.scope = {"workspaceId": "workspace", "agentId": "consumer"}
        self.expected = {"eventName": "impact_detected", "mode": "poll",
                         "serverId": "agentcad", "arguments": self.scope}
        self.body = {**self.expected, "projectId": "project", "host": None}
        self.native = {**self.expected, "profile": "beta@c77b843", "locality": "local",
                       "desiredState": "active", "id": "esub_native"}
        self.provisioned = dict(self.native)
        self.browser_view = dict(self.native)
        self.calls = []

        def response(view):
            return SimpleNamespace(ok=True, json=AsyncMock(return_value={"subscription": view}),
                                   dispose=AsyncMock())

        async def provision(**kwargs):
            self.calls.append(("provision", kwargs))
            return response(self.provisioned)

        async def forward():
            self.calls.append(("forward-original", dict(self.body)))

        async def browser_response():
            self.calls.append(("read-browser-response",))
            return response(self.browser_view)

        self.route = SimpleNamespace(
            request=SimpleNamespace(post_data_json=self.body, response=browser_response),
            fetch=provision, continue_=forward, abort=AsyncMock(),
        )

    async def test_connect_provisions_before_forwarding_original_then_reads_its_id(self):
        result = await binding.bind(self.route, self.expected)
        self.assertEqual(result["subscriptionId"], self.native["id"])
        self.assertEqual(result["projectId"], "project")
        self.assertEqual(self.calls, [
            ("provision", {"post_data": {**self.body, "profile": "beta@c77b843"}, "max_redirects": 0}),
            ("forward-original", self.body),
            ("read-browser-response",),
        ])
        self.assertNotIn("profile", self.body)
        self.route.abort.assert_not_awaited()

    async def test_existing_unprofiled_subscription_stops_before_forward(self):
        self.provisioned.pop("profile")
        with self.assertRaisesRegex(RuntimeError, "native Inspector subscription"):
            await binding.bind(self.route, self.expected)
        self.assertEqual([call[0] for call in self.calls], ["provision"])
        self.route.abort.assert_awaited_once()

    async def test_rejects_native_browser_scope_or_id_mismatch(self):
        self.browser_view["id"] = "esub_different"
        with self.assertRaisesRegex(RuntimeError, "different subscription ID"):
            await binding.bind(self.route, self.expected)
        self.browser_view["arguments"] = {**self.scope, "agentId": "writer"}
        with self.assertRaisesRegex(RuntimeError, "native Inspector subscription"):
            await binding.bind(self.route, self.expected)

    async def test_wrong_client_or_selector_never_provisions(self):
        for field, value in [("host", {"id": "other"}), ("arguments", {"agentId": "writer"})]:
            with self.subTest(field=field):
                original = self.body[field]
                self.body[field] = value
                with self.assertRaisesRegex(RuntimeError, "consumer scope"):
                    await binding.bind(self.route, self.expected)
                self.body[field] = original
        self.assertEqual(self.calls, [])


if __name__ == "__main__":
    unittest.main()
