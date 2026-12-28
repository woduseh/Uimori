"""Single-host deployment of an already compatible database or an explicitly fresh workspace."""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess
import sys
import time
from urllib.parse import urlsplit
from urllib.request import Request, urlopen


def arguments(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("commit", "build-id", "release-dir"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--dist-hash")
    parser.add_argument("--app-dir", default="/opt/uimori/app")
    parser.add_argument("--fresh", action="store_true")
    parser.add_argument("--image")
    parser.add_argument("--check-only", action="store_true")
    parser.add_argument("--expected-origin")
    parser.add_argument("--source-ref", default="main")
    args = parser.parse_args(argv)
    for name, length in (("commit", 40), ("build_id", 64), ("dist_hash", 64)):
        if name == "dist_hash" and getattr(args, name) is None:
            continue
        if not re.fullmatch("[0-9a-f]{" + str(length) + "}", getattr(args, name)):
            parser.error("Invalid " + name)
    release = Path(args.release_dir)
    if not release.is_absolute() or release.parent != Path("/opt/uimori/releases") or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", release.name):
        parser.error("release-dir must be an immediate child of /opt/uimori/releases")
    if not Path(args.app_dir).is_absolute():
        parser.error("app-dir must be absolute")
    if args.image and (args.image.startswith("-") or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_./:@-]*", args.image)):
        parser.error("Invalid image reference")
    if (
        not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/-]*", args.source_ref)
        or ".." in args.source_ref
        or "/./" in args.source_ref
        or args.source_ref.endswith(("/", "."))
    ):
        parser.error("Invalid source ref")
    if args.expected_origin:
        origin = urlsplit(args.expected_origin)
        if origin.scheme != "https" or not origin.hostname or origin.path or origin.query or origin.fragment or origin.username or origin.password:
            parser.error("expected-origin must be an HTTPS origin without a path")
    return args


OWNED_ENV = {"UIMORI_IMAGE", "UIMORI_IMAGE_TAG", "UIMORI_DATA_VOLUME"}
DEPLOYED_GIT_REF = "refs/uimori/deployed"
GIT_AUTO_PACK_LIMIT = "8"


def environment_values(text):
    values = {}
    for line in text.splitlines():
        match = re.fullmatch(r"\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)", line)
        if match:
            value = match[2].strip()
            if len(value) > 1 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1]
            values[match[1]] = value
    return values


def update_environment(text, image, volume):
    lines = [line for line in text.splitlines() if not re.match(r"\s*(?:" + "|".join(sorted(OWNED_ENV)) + r")=", line)]
    return "\n".join(lines + ["UIMORI_IMAGE=" + image, "UIMORI_DATA_VOLUME=" + volume]) + "\n"


CODEX_MINIMUM_VERSION = (0, 180, 0)
CODEX_VERSION_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")


def validate_codex_version(value):
    if not isinstance(value, str) or not value:
        raise RuntimeError("Codex version must be a supported stable version (>= 0.180.0)")
    match = CODEX_VERSION_RE.fullmatch(value)
    if not match or tuple(map(int, match.groups())) < CODEX_MINIMUM_VERSION:
        raise RuntimeError("Codex version must be a supported stable version (>= 0.180.0)")
    return value


def latest_codex_version():
    request = Request(
        "https://registry.npmjs.org/@openai%2fcodex/latest",
        headers={"Accept": "application/json", "User-Agent": "uimori-oracle-release"},
    )
    try:
        with urlopen(request, timeout=15) as response:
            payload = json.load(response)
    except Exception as error:
        raise RuntimeError("Could not resolve the latest stable Codex version") from error
    return validate_codex_version(payload.get("version") if isinstance(payload, dict) else None)


def resolve_codex_version(value):
    if not value:
        return ""
    return latest_codex_version() if value == "latest" else validate_codex_version(value)


AGY_VERSION_RE = re.compile(r"^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?$")


def validate_agy_version(value):
    if not isinstance(value, str) or not value or not AGY_VERSION_RE.fullmatch(value):
        raise RuntimeError("Antigravity CLI version must be a valid release version")
    return value


def agy_manifest_arch():
    machine = platform.machine().lower()
    if machine in ("aarch64", "arm64"):
        return "linux_arm64"
    return "linux_amd64"


def latest_agy_version():
    manifest_url = (
        "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/"
        + agy_manifest_arch()
        + ".json"
    )
    request = Request(
        manifest_url,
        headers={"Accept": "application/json", "User-Agent": "uimori-oracle-release"},
    )
    try:
        with urlopen(request, timeout=15) as response:
            payload = json.load(response)
    except Exception as error:
        raise RuntimeError("Could not resolve the latest Antigravity CLI version") from error
    return validate_agy_version(payload.get("version") if isinstance(payload, dict) else None)


def resolve_agy_version(value):
    if not value:
        return ""
    return latest_agy_version() if value == "latest" else validate_agy_version(value)


BASE_IMAGE_RE = re.compile(r"^\s*FROM\s+(\S+)\s+AS\s+base\s*$", re.MULTILINE)


def base_image_from_dockerfile(text):
    match = BASE_IMAGE_RE.search(text)
    if not match:
        raise RuntimeError("Could not locate base image stage in candidate Dockerfile")
    return match[1]


INSTALL_PKG_KEYS = (
    "name",
    "private",
    "type",
    "workspaces",
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
    "peerDependenciesMeta",
    "bundleDependencies",
    "bundledDependencies",
    "overrides",
    "engines",
)
INSTALL_LIFECYCLE_SCRIPTS = (
    "preinstall",
    "install",
    "postinstall",
    "prepare",
    "prepublish",
)


def _normalize_install_manifest(raw, extra_keys=()):
    clean = {}
    if "name" in raw:
        clean["name"] = raw["name"]
    clean["version"] = "0.0.0-deps"
    for key in INSTALL_PKG_KEYS + extra_keys:
        if key != "name" and key in raw:
            clean[key] = raw[key]
    scripts = raw.get("scripts")
    if isinstance(scripts, dict):
        lifecycle = {k: scripts[k] for k in INSTALL_LIFECYCLE_SCRIPTS if k in scripts}
        if lifecycle:
            clean["scripts"] = lifecycle
    return clean


def normalize_package_manifests(package_json_text, lock_json_text, base_image):
    pkg = _normalize_install_manifest(json.loads(package_json_text))
    lock = json.loads(lock_json_text)
    lock["version"] = "0.0.0-deps"
    if isinstance(lock.get("packages"), dict) and isinstance(lock["packages"].get(""), dict):
        lock["packages"][""] = _normalize_install_manifest(
            lock["packages"][""], extra_keys=("hasInstallScript",)
        )
    norm_pkg = json.dumps(pkg, indent=2, ensure_ascii=False) + "\n"
    norm_lock = json.dumps(lock, indent=2, ensure_ascii=False) + "\n"
    digest = hashlib.sha256(
        (base_image + "\0" + norm_pkg + "\0" + norm_lock).encode("utf-8")
    ).hexdigest()[:16]
    return norm_pkg, norm_lock, digest


def validate_columns(expected, actual):
    """Require candidate columns semantically; allow extra historical columns."""
    missing = [table + "." + column for table, columns in expected.items()
               for column, shape in columns.items() if actual.get(table, {}).get(column) != shape]
    if missing:
        raise RuntimeError("Database columns incompatible with fresh candidate: " + ", ".join(missing[:20]) + ". Transfer user data to a new personal-v1 database first, or explicitly choose --fresh to discard app data.")
    return {"status": "PASS", "tables": len(expected), "columns": sum(len(columns) for columns in expected.values())}


class Runner:
    def __init__(self, args):
        self.args = args
        self.app = Path(args.app_dir)
        self.release = Path(args.release_dir)
        self.scripts = Path(__file__).resolve().parent.parent / "scripts"
        self.candidate = self.release / "candidate"
        self.env = self.app / ".env.self-host"
        self.private = self.release / "private"
        self.stopped = False
        self.backed_up = False
        self.checked_out = False
        self.candidate_started = False
        self.gate_owned = False
        self.reopening = False
        self.owner = "oracle:" + self.release.name
        self.temporary_volumes = []
        self.probe_containers = []
        mode = "fresh" if args.fresh else "update"
        self.summary = {"status": "RUNNING", "commit": args.commit, "sourceRef": args.source_ref, "buildId": args.build_id, "distHash": args.dist_hash, "mode": mode, "checkOnly": args.check_only, "stages": [], "rollback": "NOT_NEEDED", "managedBy": "uimori-oracle-v2", "writes": "UNCHANGED", "startedAt": time.time()}

    def persist(self):
        self.summary["report"] = str(self.release / "oracle-summary.json")
        temporary = self.release / "oracle-summary.tmp"
        temporary.write_text(json.dumps(self.summary, indent=2) + "\n")
        temporary.replace(self.summary["report"])

    @contextlib.contextmanager
    def stage(self, name):
        item = {"name": name, "status": "RUNNING", "startedAt": time.time()}
        self.summary["stages"].append(item)
        self.persist()
        print("ORACLE_STAGE " + name, flush=True)
        try:
            yield
            item["status"] = "PASS"
        except BaseException:
            item["status"] = "FAIL"
            raise
        finally:
            item["durationMs"] = round((time.time() - item["startedAt"]) * 1000)
            self.persist()
            print("ORACLE_STAGE " + name + " " + item["status"] + " " + str(item["durationMs"]) + "ms", flush=True)

    def run(self, *command, cwd=None, timeout=120):
        # Command output can contain credentials (compose config); never echo it on errors.
        result = subprocess.run(command, cwd=cwd or self.app, capture_output=True, text=True, timeout=timeout)
        if result.returncode:
            if self.private.exists():
                log = self.private / "command-error.log"
                log.write_text(result.stdout + "\n" + result.stderr)
                os.chmod(log, 0o600)
                self.summary["diagnosticLog"] = str(log)
            raise RuntimeError("Command failed: " + " ".join(command[:3]) + " (exit " + str(result.returncode) + ")")
        return result.stdout.strip()

    def docker(self, *args, **kwargs):
        return self.run("sudo", "-n", "docker", *args, **kwargs)

    def compose(self, *args, cwd=None):
        # --env-file supplies interpolation values; service env_file paths separately
        # resolve against the project directory. Candidate worktrees contain no secrets.
        # Image building uses docker build with the explicit candidate path, not Compose.
        return self.docker("compose", "--project-directory", str(self.app), "--env-file", str(self.env), "-f", str((cwd or self.app) / "compose.tailscale.yaml"), *args, cwd=cwd)

    def inspect(self):
        return json.loads(self.docker("inspect", "uimori-app-1"))[0]

    def verify_binding(self, app):
        if app["HostConfig"]["PortBindings"] != {"4310/tcp": [{"HostIp": "127.0.0.1", "HostPort": "4310"}]}:
            raise RuntimeError("Application must bind only 127.0.0.1:4310")

    def volume(self, app):
        mounts = [mount for mount in app["Mounts"] if mount["Destination"] == "/data"]
        if len(mounts) != 1 or mounts[0]["Type"] != "volume":
            raise RuntimeError("Expected one named /data volume")
        return mounts[0]["Name"]

    def data(self, action, volume, target=None, image=None):
        mounts = ["--mount", "type=volume,src=" + volume + ",dst=/data", "--mount", "type=bind,src=" + str(self.scripts) + ",dst=/runner,readonly"]
        if target:
            kind, source = target
            mounts += ["--mount", "type=" + kind + ",src=" + source + ",dst=/backup"]
        if action == "close-maintenance":
            mounts += ["-e", "UIMORI_MAINTENANCE_OWNER=" + self.owner]
        paths = ["/backup", "/data"] if action == "restore" else ["/data", "/backup"]
        return json.loads(self.docker("run", "--rm", "--network", "none", "--read-only", "--user", "0", "--tmpfs", "/tmp", *mounts, image or self.old_image, "node", "/runner/oracle-data.mjs", action, *paths,
            timeout=1800 if action == "compact" else 120))

    def compact(self, volume, image=None):
        try:
            self.summary["compaction"] = self.data("compact", volume, image=image)
        except Exception as error:
            self.summary["compaction"] = {"status": "WARN", "error": str(error)}
        self.persist()

    def new_volume(self, suffix, temporary=True):
        name = "uimori_" + self.release.name.replace(".", "_") + "_" + suffix
        existing = self.docker("volume", "ls", "--format", "{{.Name}}").splitlines()
        if name in existing:
            raise RuntimeError("Release volume already exists; use a new release directory")
        self.docker("volume", "create", name)
        if temporary:
            self.temporary_volumes.append(name)
        return name

    def probe(self, volume=None):
        name = "uimori-probe-" + self.release.name + ("-copy" if volume else "-fresh")
        self.probe_containers.append(name)
        data = ["--mount", "type=volume,src=" + volume + ",dst=/data"] if volume else ["--tmpfs", "/data:uid=1000,gid=1000"]
        return json.loads(self.docker("run", "--rm", "--name", name, "--network", "none", "--read-only", "--tmpfs", "/tmp", *data, "--mount", "type=bind,src=" + str(self.scripts) + ",dst=/runner,readonly", "-e", "EXPECTED_BUILD=" + self.args.build_id, "-e", "EXPECTED_DIST=" + (self.args.dist_hash or ""), self.image, "node", "/runner/oracle-image-probe.mjs", timeout=180))

    def write_env(self, text):
        temporary = self.env.with_suffix(".oracle-tmp")
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w") as file:
            file.write(text)
        temporary.replace(self.env)

    def wait_healthy(self, image, volume):
        for _ in range(90):
            app = self.inspect()
            if app["State"].get("Health", {}).get("Status") == "healthy":
                self.verify_binding(app)
                if app["Image"] != image or self.volume(app) != volume:
                    raise RuntimeError("Running image or volume differs from pinned deployment")
                return
            time.sleep(2)
        raise RuntimeError("Application did not become healthy within 180 seconds")

    def control(self, action, image=None):
        # No controller-side token, Tailscale route or browser dependencies.
        result = json.loads(self.docker("run", "--rm", "--network", "host", "--read-only", "--user", "0", "--tmpfs", "/tmp",
            "--mount", "type=bind,src=" + str(self.scripts) + ",dst=/runner,readonly",
            "--mount", "type=bind,src=" + str(self.env) + ",dst=/run/uimori.env,readonly",
            image or self.old_image, "node", "/runner/oracle-host-control.mjs", action, "/run/uimori.env", self.owner, self.args.build_id,
            timeout=90 if action == "smoke" else 20))
        cleanup = result.get("sessionCleanup", {})
        if cleanup.get("status") == "WARN":
            self.summary.setdefault("sessionCleanupWarnings", []).append({"action": action, "error": cleanup["error"]})
            self.persist()
        return result

    def close_writes(self):
        self.gate_owned = True  # A lost POST response may still have closed our gate.
        self.summary["writes"] = "CLOSING"
        self.persist()
        deadline = time.monotonic() + 30
        state = self.control("close")
        for _ in range(30):
            if state.get("status") != "closed":
                raise RuntimeError("Maintenance reopened while draining")
            if not state.get("activeWork"):
                self.data("inspect", self.old_volume)
                self.summary["writes"] = "CLOSED"
                return
            if time.monotonic() >= deadline:
                break
            time.sleep(1)
            state = self.control("status")
        raise RuntimeError("Active work did not finish; deployment stopped without cancelling user work")

    def reopen_writes(self, image):
        # Crossing this boundary forbids DB restoration even if the response is lost.
        self.reopening = True
        self.summary["writes"] = "REOPENING"
        self.persist()
        self.control("open", image)
        if self.control("status", image).get("status") != "open":
            raise RuntimeError("Write reopening unconfirmed; inspect state without restoring DB")
        self.summary["writes"] = "OPEN"
        self.persist()

    def assert_closed_data(self, volume, image):
        if self.data("maintenance", volume, image=image).get("status") != "closed":
            raise RuntimeError("Writes are open on the candidate; its data is not restored")
        return self.data("inspect", volume, image=image)

    def check_candidate(self):
        self.wait_healthy(self.image, self.volume_name)
        state = self.assert_closed_data(self.volume_name, self.image)
        if state["schema"] != self.summary["freshProbe"]["database"]["schema"]:
            raise RuntimeError("Running database schema differs from the candidate image")
        return state

    def ensure_deps_image(self):
        dockerfile = self.candidate / "Dockerfile"
        pkg_file = self.candidate / "package.json"
        lock_file = self.candidate / "package-lock.json"
        deps_dockerfile = Path(__file__).with_name("Dockerfile.deps")
        oracle_dockerfile = Path(__file__).with_name("Dockerfile.oracle")
        if not all(p.is_file() for p in (dockerfile, pkg_file, lock_file, deps_dockerfile, oracle_dockerfile)):
            return None
        base_image = base_image_from_dockerfile(dockerfile.read_text(encoding="utf-8"))
        norm_pkg, norm_lock, deps_hash = normalize_package_manifests(
            pkg_file.read_text(encoding="utf-8"),
            lock_file.read_text(encoding="utf-8"),
            base_image,
        )
        deps_ref = "uimori:deps-" + deps_hash
        cache_hit = False
        deps_image_id = None
        try:
            inspected = json.loads(self.docker("image", "inspect", deps_ref))[0]
            labels = inspected.get("Config", {}).get("Labels", {}) or {}
            if labels.get("io.uimori.deps-cache") == "true" and labels.get("io.uimori.deps-hash") == deps_hash:
                cache_hit = True
                deps_image_id = inspected["Id"]
        except RuntimeError:
            pass
        if not cache_hit:
            context_dir = self.release / "deps-context"
            if context_dir.exists():
                shutil.rmtree(context_dir)
            context_dir.mkdir(mode=0o700)
            try:
                (context_dir / "package.json").write_text(norm_pkg, encoding="utf-8")
                (context_dir / "package-lock.json").write_text(norm_lock, encoding="utf-8")
                self.docker(
                    "build",
                    "-f", str(deps_dockerfile),
                    "--build-arg", "UIMORI_BASE_IMAGE=" + base_image,
                    "--build-arg", "UIMORI_DEPS_HASH=" + deps_hash,
                    "--tag", deps_ref,
                    str(context_dir),
                    timeout=900,
                )
            finally:
                shutil.rmtree(context_dir, ignore_errors=True)
            inspected = json.loads(self.docker("image", "inspect", deps_ref))[0]
            deps_image_id = inspected["Id"]
        return {
            "baseImage": base_image,
            "depsRef": deps_ref,
            "depsHash": deps_hash,
            "depsImage": deps_image_id,
            "depsCacheHit": cache_hit,
            "oracleDockerfile": str(oracle_dockerfile),
        }

    def execute(self):
        with self.stage("preflight"):
            if self.app.resolve() != self.app or self.release.resolve() != self.release:
                raise RuntimeError("Symlink deployment paths refused")
            if self.run("git", "status", "--porcelain"):
                raise RuntimeError("Production checkout must be clean")
            self.previous = self.run("git", "rev-parse", "HEAD")
            live = self.inspect()
            self.verify_binding(live)
            if live["State"].get("Health", {}).get("Status") != "healthy":
                raise RuntimeError("Current application is not healthy")
            self.old_image = live["Image"]
            self.old_volume = self.volume(live)
            self.old_env = self.env.read_text()
            self.old_config = json.loads(self.compose("config", "--format", "json"))
            configured_image = self.old_config["services"]["app"]["image"]
            if json.loads(self.docker("image", "inspect", configured_image))[0]["Id"] != self.old_image:
                raise RuntimeError("Configured image differs from running image")
            origin = self.old_config["services"]["app"]["environment"]["UIMORI_PUBLIC_ORIGIN"]
            if self.args.expected_origin and origin != self.args.expected_origin:
                raise RuntimeError("Production origin differs from --expected-origin")
            if self.old_config["volumes"]["data"]["name"] != self.old_volume:
                raise RuntimeError("Configured data volume differs from running volume")
            live_env = dict(entry.split("=", 1) for entry in live["Config"]["Env"] if "=" in entry)
            if live_env.get("UIMORI_PUBLIC_ORIGIN") != origin:
                raise RuntimeError("Configured origin differs from running application")
            self.summary["publicOrigin"] = origin
            self.private.mkdir(mode=0o700)
            (self.private / "environment").write_text(self.old_env)
            os.chmod(self.private / "environment", 0o600)
            self.summary.update(previousCommit=self.previous, previousImage=self.old_image, previousVolume=self.old_volume)
            self.data("inspect", self.old_volume)
            gate = self.control("status")
            if gate.get("status") != "open" or gate.get("forcedClosed"):
                raise RuntimeError("Existing maintenance must be resolved before deployment")
        with self.stage("candidate"):
            # Detached HEAD is omitted from git fetch negotiation (`have`), so
            # stale branch/tracking refs would otherwise make every pinned SHA
            # fetch redownload full history packs. Anchor the live commit first.
            self.run("git", "update-ref", DEPLOYED_GIT_REF, self.previous)
            self.run("git", "fetch", "origin", self.args.commit)
            if self.run("git", "rev-parse", "FETCH_HEAD") != self.args.commit:
                raise RuntimeError("Fetched commit mismatch")
            self.run("git", "worktree", "add", "--detach", str(self.candidate), self.args.commit)
            if self.run("git", "rev-parse", "HEAD", cwd=self.candidate) != self.args.commit or self.run("git", "status", "--porcelain", cwd=self.candidate):
                raise RuntimeError("Candidate checkout mismatch")
            image_ref = self.args.image or "uimori:candidate-" + self.args.commit
            build_args = self.old_config["services"]["app"].get("build", {}).get("args", {}) or {}
            env_values = environment_values(self.old_env)
            requested_codex = (
                build_args.get("UIMORI_CODEX_VERSION")
                or env_values.get("UIMORI_CODEX_VERSION", "")
                or ""
            )
            requested_agy = (
                build_args.get("UIMORI_AGY_VERSION")
                or env_values.get("UIMORI_AGY_VERSION", "")
                or ""
            )
            codex = requested_codex
            agy = requested_agy
            deps_info = None
            if not self.args.image:
                codex = resolve_codex_version(requested_codex)
                agy = resolve_agy_version(requested_agy)
                deps_info = self.ensure_deps_image()
                if deps_info:
                    self.docker(
                        "build",
                        "-f", deps_info["oracleDockerfile"],
                        "--build-arg", "UIMORI_BASE_IMAGE=" + deps_info["baseImage"],
                        "--build-arg", "UIMORI_DEPS_IMAGE=" + deps_info["depsRef"],
                        "--build-arg", "UIMORI_CODEX_VERSION=" + codex,
                        "--build-arg", "UIMORI_AGY_VERSION=" + agy,
                        "--build-arg", "UIMORI_REVISION=" + self.args.commit,
                        "--tag", image_ref,
                        str(self.candidate),
                        timeout=900,
                    )
                else:
                    self.docker(
                        "build",
                        "--build-arg", "UIMORI_CODEX_VERSION=" + codex,
                        "--build-arg", "UIMORI_AGY_VERSION=" + agy,
                        "--build-arg", "UIMORI_REVISION=" + self.args.commit,
                        "--tag", image_ref,
                        str(self.candidate),
                        timeout=900,
                    )
            if self.args.image:
                try:
                    self.docker("image", "inspect", image_ref)
                except RuntimeError:
                    self.docker("pull", image_ref, timeout=600)
            metadata = json.loads(self.docker("image", "inspect", image_ref))[0]
            labels = metadata.get("Config", {}).get("Labels", {}) or {}
            if labels.get("org.opencontainers.image.revision") != self.args.commit or labels.get("io.uimori.managed") != "true":
                raise RuntimeError("Candidate image is not labelled for the verified source SHA")
            labelled_codex = labels.get("io.uimori.codex-version", "")
            if requested_codex == "latest" and self.args.image:
                codex = validate_codex_version(labelled_codex)
            elif labelled_codex != codex:
                raise RuntimeError("Candidate Codex version differs from configured build settings")
            labelled_agy = labels.get("io.uimori.agy-version", "")
            if requested_agy == "latest" and self.args.image:
                agy = validate_agy_version(labelled_agy)
            elif labelled_agy != agy:
                raise RuntimeError("Candidate Antigravity CLI version differs from configured build settings")
            self.summary["buildSettings"] = {
                "codexVersion": codex,
                "codexRequested": requested_codex,
                "agyVersion": agy,
                "agyRequested": requested_agy,
                "revision": self.args.commit,
                **({"depsImage": deps_info["depsImage"], "depsHash": deps_info["depsHash"], "depsCacheHit": deps_info["depsCacheHit"]} if deps_info else {}),
            }
            self.image = metadata["Id"]
            self.summary["image"] = self.image
        with self.stage("fresh-image-probe"):
            self.summary["freshProbe"] = self.probe()
            self.expected_columns = self.summary["freshProbe"]["database"].pop("columns")
            self.summary["distHash"] = self.summary["freshProbe"]["identity"]["distHash"]
        if not self.args.fresh:
            with self.stage("compatibility-probe"):
                copy = self.new_volume("probe")
                self.data("snapshot", self.old_volume, ("volume", copy))
                try:
                    self.summary["compatibilityProbe"] = self.probe(copy)
                    actual = self.summary["compatibilityProbe"]["database"].pop("columns")
                    self.summary["compatibilityProbe"]["columns"] = validate_columns(self.expected_columns, actual)
                except Exception as error:
                    raise RuntimeError(str(error) + " Existing database is incompatible with the candidate image. Preserve the existing volume and inspect the incompatibility before retrying; --fresh discards all app data/settings/API keys and retains only external login files.") from error
        with self.stage("ready-to-switch"):
            self.compose("config", "--quiet", cwd=self.candidate)
            self.data("inspect", self.old_volume)
        if self.args.check_only:
            self.summary["status"] = "PASS"
            return
        with self.stage("close-and-drain"):
            self.close_writes()
        with self.stage("stop-and-backup"):
            self.stopped = True
            self.compose("stop", "app")
            stopped = self.data("inspect", self.old_volume)
            upgrading = not self.args.fresh and stopped["schema"] < self.summary["freshProbe"]["database"]["schema"]
            backup = self.private / "data"
            backup.mkdir(mode=0o700)
            self.summary["backup"] = self.data("backup", self.old_volume, ("bind", str(backup)))
            if self.summary["backup"].get("integrity") != "ok":
                raise RuntimeError("Stopped database backup was not verified")
            self.backed_up = True
            if self.args.fresh:
                self.volume_name = self.new_volume("data", temporary=False)
                self.summary["volume"] = self.volume_name
                self.summary["credentials"] = self.data("credentials", self.old_volume, ("volume", self.volume_name))
                self.probe(self.volume_name)
                self.data("close-maintenance", self.volume_name, image=self.image)
            else:
                self.volume_name = self.old_volume
                if not upgrading:
                    self.compact(self.old_volume)
            self.summary["volume"] = self.volume_name
        with self.stage("switch"):
            self.checked_out = True
            self.run("git", "checkout", "--detach", self.args.commit)
            self.run("git", "update-ref", DEPLOYED_GIT_REF, self.args.commit)
            self.write_env(update_environment(self.old_env, self.image, self.volume_name))
            # Config contains secrets; capture and validate locally without logging it.
            config = json.loads(self.compose("config", "--format", "json"))
            if config["services"]["app"]["image"] != self.image:
                raise RuntimeError("Compose must support the pinned UIMORI_IMAGE reference")
            self.candidate_started = True
            self.compose("up", "-d", "--no-build", "--remove-orphans", "app")
        with self.stage("health"):
            state = self.check_candidate()
            # Only the normal candidate boot migrates the live DB, under the
            # existing rollback guard. Reclaim pages it released before reopening.
            if upgrading:
                if state["skipCompaction"] is not None:
                    self.summary["compaction"] = state["skipCompaction"]
                else:
                    self.compose("stop", "app")
                    self.compact(self.volume_name, image=self.image)
                    self.compose("start", "app")
                    self.check_candidate()
            self.summary["database"] = self.data("audit", self.volume_name, image=self.image)
        with self.stage("https-smoke"):
            self.summary["smoke"] = self.control("smoke", self.image)
            if self.summary["smoke"].get("status") != "PASS":
                raise RuntimeError("Host HTTPS/API smoke failed")
        with self.stage("reopen-writes"):
            self.reopen_writes(self.image)
        self.summary["status"] = "PASS"

    def rollback(self):
        if self.reopening:
            self.summary["rollback"] = "REFUSED_AFTER_REOPEN"
            return
        if not self.stopped:
            if self.gate_owned:
                self.control("open")
                self.summary["writes"] = "OPEN"
            return
        self.summary["rollback"] = "RUNNING"
        with self.stage("rollback"):
            if self.candidate_started:
                self.assert_closed_data(self.volume_name, self.image)
                self.compose("stop", "app")
            if self.backed_up and self.candidate_started and not self.args.fresh:
                self.data("restore", self.old_volume, ("bind", str(self.private / "data")))
            if self.checked_out:
                self.run("git", "checkout", "--detach", self.previous)
                self.run("git", "update-ref", DEPLOYED_GIT_REF, self.previous)
            self.write_env(self.old_env)
            # Older Compose may only understand tags; a private override pins the old image.
            override = self.private / "rollback.json"
            override.write_text(json.dumps({"services": {"app": {"image": self.old_image}}}))
            self.docker("compose", "--env-file", str(self.env), "-f", str(self.app / "compose.tailscale.yaml"), "-f", str(override), "up", "-d", "--no-build", "app")
            self.wait_healthy(self.old_image, self.old_volume)
            self.control("open")
            self.summary["writes"] = "OPEN"
            self.summary["rollback"] = "PASS"

    def cleanup(self):
        errors = []
        try:
            remaining_containers = set(self.docker("ps", "-a", "--format", "{{.Names}}").splitlines())
        except Exception:
            remaining_containers = set()
            errors.append("probe-container inventory")
        for container in self.probe_containers:
            if container not in remaining_containers:
                continue  # Successful --rm probes have already disappeared.
            try:
                self.docker("rm", "-f", container)
            except Exception:
                errors.append(container)
        for volume in self.temporary_volumes:
            try:
                self.docker("volume", "rm", volume)
            except Exception:
                errors.append(volume)
        if self.candidate.exists():
            try:
                self.run("git", "worktree", "remove", str(self.candidate))
            except Exception:
                errors.append(str(self.candidate))
        self.summary["cleanup"] = {"status": "FAIL" if errors else "PASS", "remaining": errors}

    def maintain_git(self):
        # Keep GC synchronous under deploy.lock so pack consolidation never races
        # a subsequent deployment, and trigger well before Git's default 50 packs.
        self.run("git", "-c", "gc.autoDetach=false", "-c", "gc.autoPackLimit=" + GIT_AUTO_PACK_LIMIT, "gc", "--auto")

    def retire(self):
        from runpy import run_path
        collect = run_path(str(Path(__file__).with_name("oracle_gc.py")))["collect_garbage"]
        result = collect(self.app, self.release.parent, self.docker, apply=True,
            remove=lambda directory: self.run("sudo", "-n", "rm", "-rf", "--", str(directory)))
        try:
            self.maintain_git()
            result["gitGc"] = "PASS"
        except Exception as error:
            result["gitGc"] = "WARN"
            result["status"] = "WARN"
            result.setdefault("warnings", []).append("Git GC failed: " + str(error))
        return result

    def finish(self):
        # Cleanup failures are warnings, never a reason to restore an already-open app.
        try:
            self.cleanup()
        except Exception as error:
            self.summary["cleanup"] = {"status": "WARN", "remaining": [str(error)]}
        if self.summary.get("cleanup", {}).get("status") == "FAIL":
            self.summary["cleanup"]["status"] = "WARN"
        self.summary["finishedAt"] = time.time()
        self.persist()
        if self.summary["status"] == "PASS" and self.summary.get("writes") == "OPEN":
            try:
                self.summary["retention"] = self.retire()
            except Exception as error:
                self.summary["retention"] = {"status": "WARN", "warnings": [str(error)]}
        self.persist()


def main():
    import fcntl  # Linux host only; module helpers remain testable on Windows.
    args = arguments()
    release = Path(args.release_dir)
    if not release.is_dir() or release.is_symlink() or (release / "oracle-summary.json").exists():
        raise RuntimeError("Stage files in a new release directory before running")
    with (release.parent.parent / "deploy.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        runner = Runner(args)
        def interrupted(signum, _frame):
            raise RuntimeError("Interrupted by signal " + str(signum))
        signal.signal(signal.SIGTERM, interrupted)
        signal.signal(signal.SIGINT, interrupted)
        code = 0
        try:
            runner.execute()
        except BaseException as error:
            code = 1
            runner.summary.update(status="FAIL", error=str(error))
            try:
                runner.rollback()
            except BaseException as rollback_error:
                runner.summary.update(rollback="FAIL", rollbackError=str(rollback_error))
        finally:
            runner.finish()
            print("ORACLE_REPORT " + runner.summary["report"], flush=True)
            print("ORACLE_SUMMARY " + json.dumps(runner.summary), flush=True)
        return code


if __name__ == "__main__":
    sys.exit(main())
