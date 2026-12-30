"""Optional integration test after npm run build and installing the guide's Python SDK.

Run from the repository root with python -m unittest test.test_python_sdk.
"""

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from docs.clients.check_trends import discover, server_for


class PythonSdkExampleTest(unittest.IsolatedAsyncioTestCase):
    def test_missing_token_stops_before_launch(self):
        with patch.dict(os.environ, {"APIFY_TOKEN": " "}):
            with self.assertRaisesRegex(SystemExit, "APIFY_TOKEN"):
                server_for("actor-public")

    async def test_stdio_discovery(self):
        entry = Path(__file__).resolve().parents[1] / "dist" / "mcp-bin.js"
        with tempfile.TemporaryDirectory() as directory:
            # A cache hit avoids the server's one-time baseline sync at startup.
            cache = {
                "schemaVersion": 1,
                "version": "test",
                "syncedAt": "2026-01-01T00:00:00Z",
                "anchors": [{"geo": "US", "term": "fixture", "dailySearches": 1}],
            }
            (Path(directory) / ".meka-baselines.json").write_text(json.dumps(cache))
            env = {"GTFA_SNAPSHOT_DIR": directory, "APIFY_TOKEN": "placeholder"}
            for mode in ("local", "actor-public"):
                with self.subTest(mode=mode), patch.dict(os.environ, env):
                    server = server_for(mode)
                    self.assertEqual(server.command, "gtfa-mcp")
                    self.assertEqual(server.args, ["--egress", mode])
                    expected = env if mode == "actor-public" else {"GTFA_SNAPSHOT_DIR": directory}
                    self.assertEqual(server.env, expected)
                    # Exercise this checkout, regardless of globally installed versions.
                    server.command = "node"
                    server.args.insert(0, str(entry))
                    self.assertEqual(await discover(server), {
                        "trends_ask": ["term"],
                        "trends_compare": ["keywords"],
                        "trends_now": [],
                        "trends_snapshot": ["term"],
                    })
