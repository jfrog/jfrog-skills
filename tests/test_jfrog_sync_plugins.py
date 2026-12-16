"""Unit tests for .github/scripts/jfrog-sync-plugins.py (stdlib unittest)."""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
SCRIPT = REPO_ROOT / ".github" / "scripts" / "jfrog-sync-plugins.py"


def load_sync_module():
    spec = importlib.util.spec_from_file_location("jfrog_sync_plugins", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


sync = load_sync_module()


class TestPluginsJsonPinUpdates(unittest.TestCase):
    def test_skills_vendor_pins_are_configured(self):
        data = json.loads((REPO_ROOT / ".github" / "plugins.json").read_text())
        by_name = {p["name"]: p for p in data["plugins"]}

        self.assertEqual(
            by_name["claude-plugin"]["pin_updates"],
            [{"file": ".github/scripts/sync-skills-vendor.json", "path": "pin"}],
        )
        self.assertEqual(
            by_name["cursor-plugin"]["pin_updates"],
            [{"file": ".github/scripts/sync-skills-vendor.json", "path": "pin"}],
        )
        self.assertEqual(
            by_name["codex-plugin"]["pin_updates"],
            [{"file": "scripts/sync-skills-vendor.json", "path": "pin"}],
        )
        self.assertEqual(
            by_name["opencode-jfrog-plugin"]["pin_updates"],
            [{"file": "sync-skills-vendor.json", "path": "pin"}],
        )
        self.assertEqual(
            by_name["jfrog-kiro-power"]["pin_updates"],
            [{"file": "scripts/sync-skills-vendor.json", "path": "pin"}],
        )
        self.assertEqual(
            by_name["devin-plugin"]["pin_updates"],
            [{"file": ".github/scripts/sync-skills-vendor.json", "path": "pin"}],
        )
        self.assertEqual(
            by_name["jetbrains-plugin"]["pin_updates"],
            [{"file": ".github/scripts/sync-skills-vendor.json", "path": "pin"}],
        )
        self.assertEqual(by_name["jetbrains-plugin"]["dest_prefix"], ".junie")


class TestCopyPinUpdates(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory()
        root = Path(self._tmpdir.name)

        self.plugin = root / "plugin"
        self.plugin.mkdir()
        subprocess.run(["git", "init"], cwd=self.plugin, check=True, capture_output=True)
        subprocess.run(
            ["git", "config", "user.email", "test@example.com"],
            cwd=self.plugin,
            check=True,
            capture_output=True,
        )
        subprocess.run(
            ["git", "config", "user.name", "test"],
            cwd=self.plugin,
            check=True,
            capture_output=True,
        )

        skills = self.plugin / "skills" / "demo"
        skills.mkdir(parents=True)
        (skills / "SKILL.md").write_text("name: demo\n")

        vendor = self.plugin / ".github" / "scripts"
        vendor.mkdir(parents=True)
        (vendor / "sync-skills-vendor.json").write_text(
            json.dumps(
                {"repo": "jfrog/jfrog-skills", "pin": "v0.11.0", "paths": ["skills"]}
            )
            + "\n"
        )
        (self.plugin / "plugin.json").write_text(json.dumps({"version": "1.0.0"}) + "\n")

        subprocess.run(["git", "add", "."], cwd=self.plugin, check=True, capture_output=True)
        subprocess.run(
            ["git", "commit", "-m", "init"],
            cwd=self.plugin,
            check=True,
            capture_output=True,
        )

        self.upstream = root / "upstream"
        skill = self.upstream / "skills" / "demo"
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text("name: demo\nupdated: true\n")

        self._orig_plugin_dir = sync.PLUGIN_DIR
        self._orig_upstream_dir = sync.UPSTREAM_DIR
        sync.PLUGIN_DIR = self.plugin
        sync.UPSTREAM_DIR = self.upstream

        self._env_backup = {
            key: os.environ.get(key)
            for key in ("DEST_PREFIX", "VERSION", "PIN_UPDATES", "VERSION_BUMPS")
        }

    def tearDown(self):
        sync.PLUGIN_DIR = self._orig_plugin_dir
        sync.UPSTREAM_DIR = self._orig_upstream_dir
        for key, value in self._env_backup.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._tmpdir.cleanup()

    def test_set_json_value_updates_pin(self):
        path = self.plugin / ".github" / "scripts" / "sync-skills-vendor.json"
        sync.set_json_value(path, "pin", "v0.22.0")
        self.assertEqual(json.loads(path.read_text())["pin"], "v0.22.0")

    def test_copy_updates_pin_and_bumps_version(self):
        os.environ["DEST_PREFIX"] = ""
        os.environ["VERSION"] = "v0.22.0"
        os.environ["PIN_UPDATES"] = json.dumps(
            [{"file": ".github/scripts/sync-skills-vendor.json", "path": "pin"}]
        )
        os.environ["VERSION_BUMPS"] = json.dumps(
            [{"file": "plugin.json", "path": "version"}]
        )

        sync.copy_skills_folder()

        pin = json.loads(
            (self.plugin / ".github" / "scripts" / "sync-skills-vendor.json").read_text()
        )
        self.assertEqual(pin["pin"], "v0.22.0")
        self.assertEqual(
            (self.plugin / "skills" / "demo" / "SKILL.md").read_text(),
            "name: demo\nupdated: true\n",
        )
        self.assertEqual(
            json.loads((self.plugin / "plugin.json").read_text())["version"],
            "1.0.1",
        )

    def test_copy_requires_version_when_pins_configured(self):
        os.environ["DEST_PREFIX"] = ""
        os.environ.pop("VERSION", None)
        os.environ["PIN_UPDATES"] = json.dumps(
            [{"file": ".github/scripts/sync-skills-vendor.json", "path": "pin"}]
        )
        os.environ["VERSION_BUMPS"] = "[]"

        with self.assertRaises(SystemExit):
            sync.copy_skills_folder()


class TestCopyHarnessFilter(unittest.TestCase):
    """AX-2615: a plugin with `harness` gets only its harness files."""

    HARNESS_FILES = ("common", "claude", "cursor", "vscode", "codex")

    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory()
        root = Path(self._tmpdir.name)
        self.plugin = root / "plugin"
        self.plugin.mkdir()
        self.upstream = root / "upstream"
        refs = self.upstream / "skills" / "mcp" / "references"
        refs.mkdir(parents=True)
        for name in self.HARNESS_FILES:
            (refs / f"harness-{name}.md").write_text(f"# {name}\n")
        (refs / "key-rules.md").write_text("See [common](harness-common.md#a).\n")
        (self.upstream / "skills" / "mcp" / "SKILL.md").write_text(
            "Read [references/harness-common.md](references/harness-common.md).\n"
        )
        # Another skill's own harness files are filtered the same way.
        other = self.upstream / "skills" / "other" / "references"
        other.mkdir(parents=True)
        (other / "harness-cursor.md").write_text("# other cursor\n")
        (other / "harness-claude.md").write_text("# other claude\n")
        # A script whose name starts with harness- is not a reference file.
        scripts = self.upstream / "skills" / "mcp" / "scripts"
        scripts.mkdir()
        (scripts / "detect-harness.mjs").write_text("export {};\n")

        self._orig_plugin_dir = sync.PLUGIN_DIR
        self._orig_upstream_dir = sync.UPSTREAM_DIR
        sync.PLUGIN_DIR = self.plugin
        sync.UPSTREAM_DIR = self.upstream
        self._env_backup = {
            key: os.environ.get(key)
            for key in ("DEST_PREFIX", "VERSION", "PIN_UPDATES", "VERSION_BUMPS", "HARNESS")
        }
        os.environ["DEST_PREFIX"] = ""
        os.environ["PIN_UPDATES"] = "[]"
        os.environ["VERSION_BUMPS"] = "[]"

    def tearDown(self):
        sync.PLUGIN_DIR = self._orig_plugin_dir
        sync.UPSTREAM_DIR = self._orig_upstream_dir
        for key, value in self._env_backup.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._tmpdir.cleanup()

    def copied(self) -> list[str]:
        skills = self.plugin / "skills"
        return sorted(p.relative_to(skills).as_posix() for p in skills.rglob("*") if p.is_file())

    def test_keeps_common_and_the_listed_harness(self):
        os.environ["HARNESS"] = json.dumps(["claude"])
        sync.copy_skills_folder()
        self.assertEqual(
            self.copied(),
            [
                "mcp/SKILL.md",
                "mcp/references/harness-claude.md",
                "mcp/references/harness-common.md",
                "mcp/references/key-rules.md",
                "mcp/scripts/detect-harness.mjs",
                "other/references/harness-claude.md",
            ],
        )

    def test_without_the_field_copies_everything(self):
        for value in (None, "null", "[]", ""):
            with self.subTest(value=value):
                if value is None:
                    os.environ.pop("HARNESS", None)
                else:
                    os.environ["HARNESS"] = value
                sync.copy_skills_folder()
                self.assertEqual(len(self.copied()), 10)
                refs = self.plugin / "skills" / "mcp" / "references"
                for name in self.HARNESS_FILES:
                    self.assertTrue((refs / f"harness-{name}.md").is_file(), name)

    def test_several_harnesses(self):
        os.environ["HARNESS"] = json.dumps(["cursor", "vscode"])
        sync.copy_skills_folder()
        refs = sorted(p.name for p in (self.plugin / "skills" / "mcp" / "references").iterdir())
        self.assertEqual(
            refs,
            ["harness-common.md", "harness-cursor.md", "harness-vscode.md", "key-rules.md"],
        )
        other = sorted(p.name for p in (self.plugin / "skills" / "other" / "references").iterdir())
        self.assertEqual(other, ["harness-cursor.md"])

    def test_dest_prefix(self):
        os.environ["DEST_PREFIX"] = "plugins/jfrog"
        os.environ["HARNESS"] = json.dumps(["claude"])
        sync.copy_skills_folder()
        refs = self.plugin / "plugins" / "jfrog" / "skills" / "mcp" / "references"
        self.assertTrue((refs / "harness-claude.md").is_file())
        self.assertFalse((refs / "harness-cursor.md").exists())

    def test_a_link_to_a_dropped_file_fails(self):
        refs = self.upstream / "skills" / "mcp" / "references"
        (refs / "key-rules.md").write_text("Per [harness-cursor.md](harness-cursor.md#sandbox).\n")
        os.environ["HARNESS"] = json.dumps(["claude"])
        with self.assertRaises(SystemExit):
            sync.copy_skills_folder()

    def test_a_link_from_another_skill_or_a_reference_definition_fails(self):
        (self.upstream / "skills" / "other" / "SKILL.md").write_text(
            "[x]: ../mcp/references/harness-vscode.md\n"
        )
        os.environ["HARNESS"] = json.dumps(["claude"])
        with self.assertRaises(SystemExit):
            sync.copy_skills_folder()

    def test_plain_names_and_urls_are_not_links(self):
        (self.upstream / "skills" / "mcp" / "references" / "key-rules.md").write_text(
            "See harness-cursor.md, or [docs](https://example.com/harness-cursor.md).\n"
        )
        os.environ["HARNESS"] = json.dumps(["claude"])
        sync.copy_skills_folder()
        self.assertFalse((self.plugin / "skills" / "mcp" / "references" / "harness-cursor.md").exists())

    def test_a_link_with_a_title_or_angle_brackets_fails(self):
        refs = self.upstream / "skills" / "mcp" / "references"
        for text in (
            '[x](harness-cursor.md "Cursor")\n',
            "[x](<harness-cursor.md>)\n",
            "[x]: <harness-cursor.md>\n",
        ):
            with self.subTest(text=text):
                (refs / "key-rules.md").write_text(text)
                os.environ["HARNESS"] = json.dumps(["claude"])
                with self.assertRaises(SystemExit):
                    sync.copy_skills_folder()

    def test_harness_that_is_not_a_list_fails(self):
        for value in ('"claude"', '{"claude": true}', "1"):
            with self.subTest(value=value):
                os.environ["HARNESS"] = value
                with self.assertRaises(SystemExit):
                    sync.copy_skills_folder()

    def test_unknown_or_invalid_harness_fails(self):
        for value in (["claud"], ["../x"], [""], [1], ["common"]):
            with self.subTest(value=value):
                os.environ["HARNESS"] = json.dumps(value)
                with self.assertRaises(SystemExit):
                    sync.copy_skills_folder()


class TestPluginsJsonHarness(unittest.TestCase):
    def test_only_claude_plugin_sets_harness(self):
        data = json.loads((REPO_ROOT / ".github" / "plugins.json").read_text())
        harness = {p["name"]: p.get("harness") for p in data["plugins"]}
        self.assertEqual(harness.pop("claude-plugin"), ["claude"])
        self.assertEqual(set(harness.values()), {None})

    def test_workflow_passes_harness_to_the_copy(self):
        text = (REPO_ROOT / ".github" / "workflows" / "sync-plugins.yml").read_text()
        copy = text[text.index("name: Copy skills into plugin") :]
        copy = copy[: copy.index("run: python3 .github/scripts/jfrog-sync-plugins.py copy")]
        self.assertIn("HARNESS: ${{ toJson(matrix.harness) }}", copy)


class TestSyncPluginsWorkflowKiroSteering(unittest.TestCase):
    """AX-2253: Kiro sync PRs must regenerate steering/ after the skills copy."""

    def test_kiro_regen_steering_between_copy_and_pr(self):
        text = (REPO_ROOT / ".github" / "workflows" / "sync-plugins.yml").read_text()
        copy = text.index("name: Copy skills into plugin")
        setup = text.index("actions/setup-node@v5")
        regen = text.index("name: Regenerate Kiro steering")
        pr = text.index("peter-evans/create-pull-request")
        self.assertLess(copy, setup)
        self.assertLess(setup, regen)
        self.assertLess(regen, pr)

        setup_block = text[setup:regen]
        regen_block = text[regen:pr]
        self.assertIn("matrix.name == 'jfrog-kiro-power'", setup_block)
        self.assertIn('node-version: "22"', setup_block)
        self.assertIn("matrix.name == 'jfrog-kiro-power'", regen_block)
        self.assertIn("working-directory: plugin", regen_block)
        self.assertIn("npm run gen-steering", regen_block)
        self.assertNotIn("npm run revendor", regen_block)
        self.assertNotIn("npm run sync-skills", regen_block)

    def test_kiro_dest_prefix_is_repo_root(self):
        """gen-steering reads plugin/skills; a non-empty dest_prefix would miss it."""
        data = json.loads((REPO_ROOT / ".github" / "plugins.json").read_text())
        by_name = {p["name"]: p for p in data["plugins"]}
        self.assertEqual(by_name["jfrog-kiro-power"]["dest_prefix"], "")


if __name__ == "__main__":
    unittest.main()
