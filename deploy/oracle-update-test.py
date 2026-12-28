"""Run the real state machine with disposable directories and controlled host effects."""
import contextlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("oracle_runner", Path(__file__).with_name("oracle-update.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class Host(m.Runner):
    def __init__(self, base, *, fault=None, fresh=False, check_only=False, image=None, codex_version="", agy_version="", upgrade=False):
        app, release = base / "app", base / "release"
        app.mkdir(); release.mkdir()
        (app / ".env.self-host").write_text("UIMORI_PUBLIC_ORIGIN=https://example.test\nUIMORI_IMAGE=sha256:old\nUIMORI_DATA_VOLUME=old\n")
        args = SimpleNamespace(app_dir=str(app), release_dir=str(release), commit="a" * 40,
            build_id="b" * 64, dist_hash=None, fresh=fresh, check_only=check_only,
            image=image, expected_origin="https://example.test", source_ref="main")
        super().__init__(args)
        self.events = []
        self.run_calls = []
        self.fault = fault
        self.codex_version = codex_version
        self.agy_version = agy_version
        self.live_image = "sha256:old"
        self.live_volume = "old"
        self.schema = 31
        self.target_schema = 32 if upgrade else 31
        self.skip_compaction = None
        self.closed = False
        self.reason = None
        self.head = "c" * 40

    def run(self, *args, cwd=None, **kwargs):
        self.events.append(args[:2])
        self.run_calls.append(args)
        if args[:2] == ("git", "status"): return ""
        if args[:2] == ("git", "rev-parse"):
            return self.args.commit if cwd or args[-1] == "FETCH_HEAD" else self.head
        if args[:2] == ("git", "fetch"):
            assert args[-1] == self.args.commit, "must fetch pinned SHA, never floating main"
        if args[:2] == ("git", "ls-remote"):
            raise AssertionError("advancing main must not invalidate an in-progress pinned release")
        if args[:2] == ("git", "checkout"): self.head = args[-1]
        return ""

    def inspect(self):
        return {"HostConfig": {"PortBindings": {"4310/tcp": [{"HostIp": "127.0.0.1", "HostPort": "4310"}]}},
            "State": {"Health": {"Status": "healthy"}}, "Image": self.live_image,
            "Mounts": [{"Destination": "/data", "Type": "volume", "Name": self.live_volume}],
            "Config": {"Env": ["UIMORI_PUBLIC_ORIGIN=https://example.test"]}}

    def compose(self, *args, **kwargs):
        self.events.append(("compose", args[0]))
        values = m.environment_values(self.env.read_text())
        if args[0] == "config":
            return json.dumps({"services": {"app": {"image": values["UIMORI_IMAGE"],
                "environment": {"UIMORI_PUBLIC_ORIGIN": "https://example.test"},
                "build": {"args": {"UIMORI_CODEX_VERSION": self.codex_version, "UIMORI_AGY_VERSION": self.agy_version}}}},
                "volumes": {"data": {"name": values["UIMORI_DATA_VOLUME"]}}})
        if args[0] == "up":
            assert self.closed, "candidate must not accept user writes during validation"
            self.live_image = values["UIMORI_IMAGE"]
            self.live_volume = values["UIMORI_DATA_VOLUME"]
            if self.fault == "switch": raise RuntimeError("injected switch failure")
            if self.fault != "schema": self.schema = self.target_schema
        if args[0] == "start":
            assert self.closed and self.live_image == "sha256:new"
            if self.fault == "restart": raise RuntimeError("injected restart failure")
        return ""

    def docker(self, *args, **kwargs):
        self.events.append(("docker", args[0]))
        if args[0] == "build" and self.fault == "build": raise RuntimeError("build failed")
        if args[0] == "build":
            self.build_args = {}
            for index, arg in enumerate(args):
                if arg == "--build-arg" and index + 1 < len(args) and "=" in args[index + 1]:
                    key, val = args[index + 1].split("=", 1)
                    self.build_args[key] = val
        if args[:2] == ("image", "inspect"):
            built_agy = getattr(self, "build_args", {}).get("UIMORI_AGY_VERSION", self.agy_version)
            return json.dumps([{"Id": "sha256:old" if args[-1] == "sha256:old" else "sha256:new",
                "Config": {"Labels": {"io.uimori.managed": "true", "org.opencontainers.image.revision":
                    "wrong" if self.fault == "labels" else self.args.commit,
                    "io.uimori.codex-version": self.codex_version,
                    "io.uimori.agy-version": built_agy}}}])
        if args[0] == "compose":
            compose_files = [Path(args[index + 1]) for index, arg in enumerate(args) if arg == "-f"]
            override = json.loads(compose_files[-1].read_text())
            self.live_image = override["services"]["app"]["image"]
            self.live_volume = m.environment_values(self.env.read_text())["UIMORI_DATA_VOLUME"]
        return ""

    def new_volume(self, suffix, temporary=True): return "isolated-" + suffix

    def probe(self, volume=None):
        self.events.append(("probe", bool(volume)))
        if volume and self.fault == "compatibility": raise RuntimeError("incompatible schema")
        return {"status": "PASS", "identity": {"distHash": "d" * 64},
            "database": {"columns": {}, "schema": self.target_schema}}

    def data(self, action, volume, target=None, **kwargs):
        self.events.append(("data", action))
        if action == "backup":
            if self.fault == "backup": raise RuntimeError("backup failed")
            (self.private / "data" / "uimori.sqlite").write_text("synthetic stopped backup")
            return {"integrity": "ok"}
        if action == "compact":
            assert self.closed
            if self.target_schema == 32: assert kwargs.get("image") == "sha256:new"
            if self.fault == "compact": raise RuntimeError("compaction failed")
            return {"compacted": True}
        if action == "maintenance": return {"status": "closed" if self.closed else "open", "reason": self.reason}
        if action == "close-maintenance": self.closed = True; self.reason = self.owner
        if action == "inspect":
            if self.fault == "active-work": raise RuntimeError("Active work")
            return {"schema": self.schema, "skipCompaction": self.skip_compaction if self.candidate_started else None}
        if action == "audit": return {"integrity": "ok"}
        return {}

    def control(self, action, image=None):
        self.events.append(("control", action))
        if action == "close": self.closed = True; self.reason = self.owner
        if action == "smoke":
            assert self.closed
            return {"status": "FAIL" if self.fault == "smoke" else "PASS"}
        if action == "open":
            self.closed = False
            if self.fault == "reopen": raise RuntimeError("open response lost")
        if action == "status" and self.fault == "reopened-while-draining": self.closed = False
        return {"status": "closed" if self.closed else "open", "reason": self.reason, "forcedClosed": False,
            "activeWork": 1 if self.fault in ("busy", "reopened-while-draining") and self.closed else 0}

    def wait_healthy(self, image, volume):
        self.events.append(("healthy", image))
        if self.fault == "health" and image == "sha256:new": raise RuntimeError("unhealthy candidate")
        if self.fault == "open-candidate": self.closed = False
        if self.fault == "busy-candidate": self.fault = "active-work"
        assert self.live_image == image and self.live_volume == volume


class CodexVersionTests(unittest.TestCase):
    def test_exact_codex_version_is_pinned_without_network(self):
        self.assertEqual(m.resolve_codex_version("0.180.0"), "0.180.0")
        self.assertEqual(m.resolve_codex_version(""), "")
        with self.assertRaises(RuntimeError):
            m.resolve_codex_version("0.179.9")
        with self.assertRaises(RuntimeError):
            m.resolve_codex_version("next")

    def test_latest_resolves_to_exact_stable_version(self):
        with mock.patch.object(m, "latest_codex_version", return_value="0.180.0") as latest:
            self.assertEqual(m.resolve_codex_version("latest"), "0.180.0")
            latest.assert_called_once_with()

    def test_missing_registry_version_is_rejected(self):
        with self.assertRaises(RuntimeError):
            m.validate_codex_version(None)


class AgyVersionTests(unittest.TestCase):
    def test_exact_agy_version_is_pinned_without_network(self):
        self.assertEqual(m.resolve_agy_version("1.5.24"), "1.5.24")
        self.assertEqual(m.resolve_agy_version(""), "")
        with self.assertRaises(RuntimeError):
            m.resolve_agy_version("next")
        with self.assertRaises(RuntimeError):
            m.validate_agy_version(None)

    def test_latest_resolves_to_exact_manifest_version(self):
        with mock.patch.object(m, "latest_agy_version", return_value="1.5.24") as latest:
            self.assertEqual(m.resolve_agy_version("latest"), "1.5.24")
            latest.assert_called_once_with()


class DepsCacheTests(unittest.TestCase):
    def test_manifest_normalization_ignores_non_install_metadata(self):
        pkg_a = json.dumps({"name": "uimori", "version": "0.26.0", "dependencies": {"fastify": "5.12.8"}})
        pkg_b = json.dumps({
            "name": "uimori",
            "version": "0.27.0",
            "description": "updated copy",
            "imports": {"#story-ui": "./packages/story-ui/src/index.js"},
            "scripts": {"check:fast": "node scripts/check-fast.mjs", "build": "vite build"},
            "dependencies": {"fastify": "5.12.8"},
        })
        pkg_dep = json.dumps({"name": "uimori", "version": "0.27.0", "dependencies": {"fastify": "5.12.9"}})
        pkg_dev = json.dumps({
            "name": "uimori",
            "version": "0.27.0",
            "dependencies": {"fastify": "5.12.8"},
            "devDependencies": {"vitest": "5.1.1"},
        })
        pkg_postinstall = json.dumps({
            "name": "uimori",
            "version": "0.27.0",
            "dependencies": {"fastify": "5.12.8"},
            "scripts": {"postinstall": "node scripts/postinstall.mjs"},
        })
        lock_a = json.dumps({
            "name": "uimori",
            "version": "0.26.0",
            "packages": {"": {"name": "uimori", "version": "0.26.0"}, "node_modules/fastify": {"version": "5.12.8"}},
        })
        lock_b = json.dumps({
            "name": "uimori",
            "version": "0.27.0",
            "packages": {
                "": {"name": "uimori", "version": "0.27.0", "license": "AGPL-3.0-only"},
                "node_modules/fastify": {"version": "5.12.8"},
            },
        })
        norm_pkg_b, _, hash_b = m.normalize_package_manifests(pkg_b, lock_b, "node:26.13.0-bookworm-slim")
        _, _, hash_a = m.normalize_package_manifests(pkg_a, lock_a, "node:26.13.0-bookworm-slim")
        _, _, hash_dep = m.normalize_package_manifests(pkg_dep, lock_b, "node:26.13.0-bookworm-slim")
        _, _, hash_dev = m.normalize_package_manifests(pkg_dev, lock_b, "node:26.13.0-bookworm-slim")
        _, _, hash_postinstall = m.normalize_package_manifests(pkg_postinstall, lock_b, "node:26.13.0-bookworm-slim")
        _, _, hash_node = m.normalize_package_manifests(pkg_b, lock_b, "node:26.14.0-bookworm-slim")
        self.assertEqual(hash_a, hash_b)
        self.assertNotIn("imports", json.loads(norm_pkg_b))
        self.assertNotIn("scripts", json.loads(norm_pkg_b))
        self.assertNotEqual(hash_a, hash_dep)
        self.assertNotEqual(hash_a, hash_dev)
        self.assertNotEqual(hash_a, hash_postinstall)
        self.assertNotEqual(hash_a, hash_node)

    def test_base_image_extracted_from_dockerfile(self):
        self.assertEqual(
            m.base_image_from_dockerfile("FROM node:26.13.0-bookworm-slim AS base\nWORKDIR /app\n"),
            "node:26.13.0-bookworm-slim",
        )
        with self.assertRaises(RuntimeError):
            m.base_image_from_dockerfile("FROM alpine:3.20\n")

    def test_ensure_deps_image_builds_on_miss_and_reuses_on_hit(self):
        with tempfile.TemporaryDirectory() as temp:
            host = Host(Path(temp).resolve())
            host.candidate.mkdir()
            (host.candidate / "Dockerfile").write_text("FROM node:26.13.0-bookworm-slim AS base\n")
            (host.candidate / "package.json").write_text(json.dumps({"name": "uimori", "version": "0.27.0", "dependencies": {"zod": "4.6.7"}}))
            (host.candidate / "package-lock.json").write_text(json.dumps({"name": "uimori", "version": "0.27.0", "packages": {"": {"version": "0.27.0"}}}))
            cache = {}
            builds = []
            def fake_docker(*args, **kwargs):
                if args[:2] == ("image", "inspect"):
                    ref = args[2]
                    if ref not in cache:
                        raise RuntimeError("No such image")
                    return json.dumps([cache[ref]])
                if args[0] == "build":
                    builds.append(args)
                    tag = args[args.index("--tag") + 1]
                    deps_hash = tag.split("uimori:deps-", 1)[1]
                    cache[tag] = {"Id": "sha256:deps-" + deps_hash, "Config": {"Labels": {"io.uimori.deps-cache": "true", "io.uimori.deps-hash": deps_hash}}}
                    return ""
                raise AssertionError(args)
            with mock.patch.object(host, "docker", side_effect=fake_docker):
                first = host.ensure_deps_image()
                second = host.ensure_deps_image()
            self.assertFalse(first["depsCacheHit"])
            self.assertTrue(second["depsCacheHit"])
            self.assertEqual(first["depsImage"], second["depsImage"])
            self.assertEqual(len(builds), 1)
            self.assertFalse((host.release / "deps-context").exists())


class RunnerInputs(unittest.TestCase):
    @mock.patch.object(m, "Path", PurePosixPath)
    def test_deployment_arguments(self):
        base = ["--commit", "a" * 40, "--build-id", "b" * 64, "--dist-hash", "c" * 64,
                "--release-dir", "/opt/uimori/releases/test"]
        image = "ghcr.io/team/app@sha256:" + "d" * 64
        args = m.arguments(base + ["--fresh", "--image", image, "--check-only", "--source-ref", "codex/beta"])
        self.assertTrue(args.fresh and args.check_only)
        self.assertEqual((args.image, args.source_ref), (image, "codex/beta"))
        for extra in [["--commit", "bad"], ["--release-dir", "/opt/uimori/releases/../app"],
                      ["--image=--bad"], ["--source-ref", "../main"]]:
            with self.subTest(extra=extra):
                with self.assertRaises(SystemExit) as error:
                    m.arguments(base + extra)
                self.assertEqual(error.exception.code, 2)

    def test_update_preserves_operator_environment(self):
        protected = '# operator comment\nUIMORI_ACCESS_TOKEN="secret keep"\nUIMORI_PUBLIC_ORIGIN=https://example.test\n'
        original = protected + "UIMORI_IMAGE_TAG=old\nUIMORI_DATA_VOLUME=old-volume\n"
        updated = m.update_environment(original, "sha256:new", "new-volume")
        self.assertIn(protected, updated)
        self.assertNotIn("UIMORI_IMAGE_TAG=", updated)
        self.assertEqual(m.environment_values(updated)["UIMORI_ACCESS_TOKEN"], "secret keep")

    def test_compatible_schema_allows_extra_columns_and_requires_every_candidate_column(self):
        shape = {"type": "TEXT", "notnull": 0, "pk": 0}
        expected = {"helper_tasks": {"id": shape, "started_at": shape}}
        actual = {"helper_tasks": {"id": shape, "retired_column": shape}}
        with self.assertRaisesRegex(RuntimeError, r"helper_tasks\.started_at.*--fresh"):
            m.validate_columns(expected, actual)
        actual["helper_tasks"]["started_at"] = shape
        self.assertEqual(m.validate_columns(expected, actual)["status"], "PASS")


class OracleTransitions(unittest.TestCase):
    @contextlib.contextmanager
    def host(self, **options):
        with tempfile.TemporaryDirectory() as temp:
            yield Host(Path(temp).resolve(), **options)

    def fail_and_rollback(self, host):
        with self.assertRaises(RuntimeError): host.execute()
        host.rollback()

    def test_candidate_compose_uses_operator_env_without_copying_it(self):
        with self.host() as host:
            original = "UIMORI_ACCESS_TOKEN=private-value\n"
            host.env.write_text(original)
            host.candidate.mkdir()
            compose = host.candidate / "compose.tailscale.yaml"
            compose.write_text("services:\n  app:\n    env_file: .env.self-host\n")
            with mock.patch.object(host, "docker") as docker:
                m.Runner.compose(host, "config", "--quiet", cwd=host.candidate)
            docker.assert_called_once()
            args = docker.call_args.args
            self.assertEqual(Path(args[args.index("--project-directory") + 1]) / ".env.self-host", host.env)
            self.assertEqual(Path(args[args.index("--env-file") + 1]), host.env)
            self.assertEqual(Path(args[args.index("-f") + 1]), compose)
            self.assertEqual(args[-2:], ("config", "--quiet"))
            self.assertNotIn("private-value", " ".join(args))
            self.assertEqual(host.env.read_text(), original)
            self.assertEqual(list(host.candidate.iterdir()), [compose])

    def test_host_control_persists_cleanup_warning_after_confirmed_open(self):
        with self.host() as host:
            result = {"status": "open", "activeWork": 0, "sessionCleanup": {"status": "WARN", "error": "logout unavailable"}}
            with mock.patch.object(host, "docker", return_value=json.dumps(result)):
                self.assertEqual(m.Runner.control(host, "open", image="sha256:old")["status"], "open")
            summary = json.loads((host.release / "oracle-summary.json").read_text())
            self.assertEqual(summary["sessionCleanupWarnings"], [{"action": "open", "error": "logout unavailable"}])

    def test_update_orders_backup_closed_validation_and_reopen(self):
        with self.host() as host:
            host.execute()
            self.assertEqual(host.summary["status"], "PASS")
            self.assertEqual(host.summary["writes"], "OPEN")
            self.assertEqual(host.live_image, "sha256:new")
            self.assertLess(host.events.index(("control", "close")), host.events.index(("data", "backup")))
            self.assertLess(host.events.index(("data", "backup")), host.events.index(("data", "compact")))
            self.assertLess(host.events.index(("data", "compact")), host.events.index(("compose", "up")))
            self.assertEqual(host.summary["compaction"], {"compacted": True})
            self.assertLess(host.events.index(("control", "smoke")), host.events.index(("control", "open")))
            self.assertEqual(host.events.count(("docker", "build")), 1)

    def test_failed_compaction_is_recorded_without_stopping_the_update(self):
        with self.host(fault="compact") as host:
            host.execute()
            self.assertEqual(host.summary["status"], "PASS")
            self.assertEqual(host.summary["compaction"], {"status": "WARN", "error": "compaction failed"})
            self.assertEqual(host.live_image, "sha256:new")

    def test_upgrade_reclaims_pages_only_after_migration_with_writes_closed(self):
        for fault in (None, "compact"):
            with self.subTest(fault=fault), self.host(upgrade=True, fault=fault) as host:
                host.execute()
                self.assertEqual(host.events.count(("data", "compact")), 1)
                self.assertLess(host.events.index(("data", "backup")), host.events.index(("compose", "up")))
                checks = [("healthy", "sha256:new"), ("data", "maintenance"), ("data", "inspect")]
                self.assertEqual(host.events[host.events.index(("compose", "up")):], [
                    ("compose", "up"), *checks,
                    ("compose", "stop"), ("data", "compact"), ("compose", "start"), *checks,
                    ("data", "audit"), ("control", "smoke"), ("control", "open"), ("control", "status"),
                ])
                self.assertEqual(host.summary["writes"], "OPEN")
                self.assertEqual(host.summary["rollback"], "NOT_NEEDED")
                if fault:
                    self.assertEqual(host.summary["compaction"]["status"], "WARN")
                else:
                    self.assertEqual(host.summary["compaction"], {"compacted": True})

    def test_small_upgrade_skips_second_stop_and_restart(self):
        with self.host(upgrade=True) as host:
            host.skip_compaction = {"compacted": False, "reason": "below-threshold", "freeBytes": 4096}
            host.execute()
            self.assertEqual(host.summary["compaction"], host.skip_compaction)
            self.assertEqual(host.events.count(("compose", "stop")), 1)
            self.assertNotIn(("data", "compact"), host.events)
            self.assertNotIn(("compose", "start"), host.events)
            self.assertEqual(host.summary["writes"], "OPEN")

    def test_wrong_schema_or_failed_restart_restores_verified_backup(self):
        for fault in ("schema", "restart"):
            with self.subTest(fault=fault), self.host(upgrade=True, fault=fault) as host:
                self.fail_and_rollback(host)
                self.assertEqual(host.events.count(("data", "compact")), 1 if fault == "restart" else 0)
                self.assertNotIn(("control", "smoke"), host.events)
                self.assertLess(host.events.index(("data", "restore")), host.events.index(("control", "open")))
                self.assertEqual(host.live_image, "sha256:old")
                self.assertEqual(host.summary["rollback"], "PASS")

    def test_upgrade_never_stops_an_open_or_busy_candidate_for_compaction(self):
        for fault in ("open-candidate", "busy-candidate"):
            with self.subTest(fault=fault), self.host(upgrade=True, fault=fault) as host:
                with self.assertRaises(RuntimeError): host.execute()
                with self.assertRaises(RuntimeError): host.rollback()
                self.assertEqual(host.events.count(("compose", "stop")), 1)  # Old image only.
                self.assertNotIn(("data", "compact"), host.events)
                self.assertNotIn(("data", "restore"), host.events)

    def test_check_only_never_closes_stops_or_changes_application(self):
        with self.host(check_only=True, codex_version="1.0.0", agy_version="1.5.24") as host:
            environment = host.env.read_bytes()
            host.execute()
            self.assertEqual(host.summary["status"], "PASS")
            self.assertEqual(host.live_image, "sha256:old")
            self.assertEqual(host.live_volume, "old")
            self.assertEqual(host.env.read_bytes(), environment)
            self.assertEqual(host.events.count(("docker", "build")), 1)
            self.assertEqual(host.events.count(("probe", False)), 1)
            self.assertEqual(host.events.count(("probe", True)), 1)
            self.assertIn(("data", "snapshot"), host.events)
            self.assertFalse(host.stopped or host.checked_out or host.candidate_started)
            for event in [("control", "close"), ("data", "backup"), ("data", "compact"), ("compose", "stop"),
                          ("compose", "up"), ("control", "smoke"), ("git", "checkout")]:
                self.assertNotIn(event, host.events)

    def test_prebuilt_image_is_not_rebuilt(self):
        with self.host(check_only=True, image="sha256:new") as host:
            host.execute()
            self.assertNotIn(("docker", "build"), host.events)

    def test_agy_version_falls_back_to_env_file_when_old_compose_omits_build_arg(self):
        with self.host(check_only=True, agy_version="") as host:
            host.env.write_text(host.env.read_text() + "UIMORI_AGY_VERSION=latest\n")
            with mock.patch.object(m, "latest_agy_version", return_value="1.5.24") as latest:
                host.execute()
                latest.assert_called_once_with()
            self.assertEqual(host.build_args.get("UIMORI_AGY_VERSION"), "1.5.24")
            self.assertEqual(host.summary["buildSettings"]["agyRequested"], "latest")
            self.assertEqual(host.summary["buildSettings"]["agyVersion"], "1.5.24")

    def test_prepare_failures_leave_live_application_untouched(self):
        for fault in ["build", "labels", "compatibility"]:
            with self.subTest(fault=fault), self.host(fault=fault) as host:
                self.fail_and_rollback(host)
                self.assertFalse(host.closed)
                self.assertNotIn(("compose", "stop"), host.events)
                self.assertEqual(host.live_image, "sha256:old")

    def test_backup_failure_restarts_old_image_without_restoring_incomplete_backup(self):
        with self.host(fault="backup") as host:
            self.fail_and_rollback(host)
            self.assertEqual(host.summary["rollback"], "PASS")
            self.assertFalse(host.closed)
            self.assertNotIn(("data", "restore"), host.events)

    def test_switch_health_and_https_failure_restore_before_accepting_writes(self):
        for fault in ["switch", "health", "smoke"]:
            with self.subTest(fault=fault), self.host(fault=fault) as host:
                environment, head = host.env.read_bytes(), host.head
                with self.assertRaises(RuntimeError): host.execute()
                host.events.clear()
                host.rollback()
                self.assertEqual(host.env.read_bytes(), environment)
                self.assertEqual(host.head, head)
                self.assertEqual(host.live_image, "sha256:old")
                self.assertEqual(host.summary["rollback"], "PASS")
                self.assertFalse(host.closed)
                check = host.events.index(("data", "inspect"))
                stops = [index for index, event in enumerate(host.events) if event == ("compose", "stop")]
                restore = host.events.index(("data", "restore"))
                self.assertEqual(len(stops), 1)
                self.assertLess(check, stops[0])
                self.assertLess(stops[0], restore)
                self.assertLess(restore, host.events.index(("healthy", "sha256:old")))
                self.assertLess(host.events.index(("healthy", "sha256:old")), host.events.index(("control", "open")))

    def test_active_candidate_prevents_stop_and_restore_during_rollback(self):
        with self.host(fault="smoke") as host:
            with self.assertRaises(RuntimeError): host.execute()
            host.events.clear()
            host.fault = "active-work"
            with self.assertRaisesRegex(RuntimeError, "Active work"): host.rollback()
            self.assertNotIn(("compose", "stop"), host.events)
            self.assertNotIn(("data", "restore"), host.events)

    def test_unconfirmed_reopen_never_restores_database(self):
        for upgrade in (False, True):
            with self.subTest(upgrade=upgrade), self.host(fault="reopen", upgrade=upgrade) as host:
                self.fail_and_rollback(host)
                self.assertEqual(host.summary["rollback"], "REFUSED_AFTER_REOPEN")
                self.assertEqual(host.live_image, "sha256:new")
                self.assertNotIn(("data", "restore"), host.events)

    def test_busy_drain_restores_admission_without_cancelling_or_stopping(self):
        original = m.time.sleep
        m.time.sleep = lambda _: None
        try:
            with self.host(fault="busy") as host:
                self.fail_and_rollback(host)
                self.assertFalse(host.closed)
                self.assertNotIn(("compose", "stop"), host.events)
                self.assertNotIn(("data", "restore"), host.events)
        finally: m.time.sleep = original

    def test_gate_reopened_while_draining_stops_before_backup(self):
        original = m.time.sleep
        m.time.sleep = lambda _: None
        try:
            with self.host(fault="reopened-while-draining") as host:
                self.fail_and_rollback(host)
                self.assertNotIn(("compose", "stop"), host.events)
                self.assertNotIn(("data", "restore"), host.events)
                self.assertNotEqual(host.summary.get("writes"), "CLOSED")
        finally: m.time.sleep = original

    def test_fresh_boot_is_closed_before_switch_and_preserves_old_volume(self):
        with self.host(fresh=True) as host:
            host.execute()
            self.assertEqual(host.live_volume, "isolated-data")
            self.assertIn(("data", "close-maintenance"), host.events)
            self.assertNotIn(("data", "compact"), host.events)
            self.assertEqual(host.old_volume, "old")
        with self.host(fresh=True, fault="smoke") as host:
            self.fail_and_rollback(host)
            self.assertEqual(host.live_volume, "old")
            self.assertNotIn(("data", "restore"), host.events)

    def test_open_gate_prevents_restore(self):
        with self.host(fault="smoke") as host:
            with self.assertRaises(RuntimeError): host.execute()
            host.closed = False
            with self.assertRaises(RuntimeError): host.rollback()
            self.assertNotIn(("data", "restore"), host.events)

    def test_retention_failure_cannot_undo_successful_deployment(self):
        with self.host() as host:
            host.execute()
            def failure(): raise OSError("injected cleanup failure")
            host.retire = failure
            host.finish()
            self.assertEqual(host.summary["status"], "PASS")
            self.assertEqual(host.summary["writes"], "OPEN")
            self.assertEqual(host.summary["retention"]["status"], "WARN")
            self.assertNotIn(("data", "restore"), host.events)

    def test_temporary_cleanup_warning_is_separate_and_check_only_never_retires(self):
        with self.host() as host:
            host.execute()
            def cleanup(): host.summary["cleanup"] = {"status": "FAIL", "remaining": ["probe"]}
            host.cleanup = cleanup
            host.retire = lambda: {"status": "WARN", "warnings": ["unresolved cleanup"]}
            host.finish()
            self.assertEqual(host.summary["status"], "PASS")
            self.assertEqual(host.summary["cleanup"]["status"], "WARN")
        with self.host(check_only=True) as host:
            host.execute()
            def unexpected(): raise AssertionError("check-only must not garbage collect")
            host.retire = unexpected
            host.finish()
            self.assertNotIn("retention", host.summary)

    def test_deployed_git_ref_is_anchored_before_fetch_updated_on_switch_and_restored_on_rollback(self):
        with self.host() as host:
            host.execute()
            update_ref_calls = [call for call in host.run_calls if call[:2] == ("git", "update-ref")]
            fetch_idx = next(i for i, call in enumerate(host.run_calls) if call[:2] == ("git", "fetch"))
            first_anchor_idx = next(i for i, call in enumerate(host.run_calls) if call[:2] == ("git", "update-ref"))
            self.assertLess(first_anchor_idx, fetch_idx)
            self.assertEqual(update_ref_calls, [
                ("git", "update-ref", m.DEPLOYED_GIT_REF, "c" * 40),
                ("git", "update-ref", m.DEPLOYED_GIT_REF, "a" * 40),
            ])
        with self.host(fault="smoke") as host:
            self.fail_and_rollback(host)
            update_ref_calls = [call for call in host.run_calls if call[:2] == ("git", "update-ref")]
            self.assertEqual(update_ref_calls[-1], ("git", "update-ref", m.DEPLOYED_GIT_REF, "c" * 40))

    def test_retire_runs_synchronous_git_auto_gc_and_warns_without_failing_release(self):
        with self.host() as host:
            with mock.patch("runpy.run_path", return_value={"collect_garbage": lambda *a, **kw: {"status": "PASS", "warnings": []}}):
                result = host.retire()
            self.assertEqual(result["status"], "PASS")
            self.assertEqual(result["gitGc"], "PASS")
            self.assertIn(
                ("git", "-c", "gc.autoDetach=false", "-c", "gc.autoPackLimit=" + m.GIT_AUTO_PACK_LIMIT, "gc", "--auto"),
                host.run_calls,
            )
        with self.host() as host:
            with mock.patch("runpy.run_path", return_value={"collect_garbage": lambda *a, **kw: {"status": "PASS", "warnings": []}}), \
                 mock.patch.object(host, "maintain_git", side_effect=RuntimeError("gc lock busy")):
                result = host.retire()
            self.assertEqual(result["status"], "WARN")
            self.assertEqual(result["gitGc"], "WARN")
            self.assertTrue(any("Git GC failed: gc lock busy" in w for w in result["warnings"]))

    def test_deployed_git_ref_advertises_detached_head_during_real_git_fetch(self):
        def git(cwd, *args, env=None):
            merged = {**os.environ, **(env or {})}
            proc = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, env=merged)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            return proc.stdout.strip(), proc.stderr.strip()

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            origin = root / "origin.git"
            work = root / "work"
            client = root / "client"
            git(root, "init", "--bare", str(origin))
            git(origin, "config", "uploadpack.allowAnySHA1InWant", "true")
            git(root, "clone", str(origin), str(work))
            git(work, "config", "user.email", "test@example.com")
            git(work, "config", "user.name", "Test")
            (work / "note.txt").write_text("v1\n", encoding="utf-8")
            git(work, "add", ".")
            git(work, "commit", "-m", "initial")
            git(work, "push", "origin", "HEAD:refs/heads/main")

            git(root, "clone", str(origin), str(client))
            (work / "note.txt").write_text("v2\n", encoding="utf-8")
            git(work, "add", ".")
            git(work, "commit", "-m", "second")
            git(work, "push", "origin", "HEAD:refs/heads/main")
            c2, _ = git(work, "rev-parse", "HEAD")

            # Simulate detached production checkout with stale branch/tracking refs.
            git(client, "fetch", "origin", c2)
            git(client, "checkout", "--detach", c2)

            (work / "note.txt").write_text("v3\n", encoding="utf-8")
            git(work, "add", ".")
            git(work, "commit", "-m", "third")
            git(work, "push", "origin", "HEAD:refs/heads/main")
            c3, _ = git(work, "rev-parse", "HEAD")

            git(client, "update-ref", m.DEPLOYED_GIT_REF, c2)
            _, trace = git(client, "fetch", "origin", c3, env={"GIT_TRACE_PACKET": "1"})
            self.assertIn(f"fetch> have {c2}", trace)


if __name__ == "__main__":
    unittest.main()
