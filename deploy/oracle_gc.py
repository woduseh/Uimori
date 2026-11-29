"""Receipt-guarded Uimori retention and bounded, explicitly identified image housekeeping."""
import json
import math
from datetime import datetime, timezone
from pathlib import Path
import re
import shutil
import subprocess
import sys

MANAGER = "uimori-oracle-v2"
KEEP_FAILURES = 5
WORKSPACE_REPOSITORIES = {
    "tia-workspace-local", "tia-workspace-candidate",
    "sisters-workspace-candidate", "sisters-workspace-herdr-candidate",
    "sisters-workspace-rollback",
}
WORKSPACE_ROLLBACK_TAG = "sisters-workspace-rollback:previous"
WORKSPACE_MIN_AGE_SECONDS = 7 * 86400
BUILD_LAYER_MIN_AGE_SECONDS = 2 * 86400


def image_age_seconds(image, now):
    try:
        stamp = datetime.fromisoformat(image["Created"].replace("Z", "+00:00"))
        if stamp.tzinfo is None:
            return None
        age = now.timestamp() - stamp.timestamp()
        return age if age >= 0 else None
    except (KeyError, ValueError, TypeError, AttributeError, OverflowError):
        return None


def workspace_retention(containers, images, protected, now):
    """Protect the running Workspace and one fallback image; touch no unknown repositories."""
    live = [container for container in containers
            if container.get("Name") == "/tia-workspace-workspace-1"
            and container.get("State", {}).get("Running") is True
            and container.get("State", {}).get("Health", {}).get("Status") == "healthy"]
    if len(live) != 1:
        return set(), set()
    matching = []
    for image in images:
        tags = image.get("RepoTags") or []
        if tags and all(tag.split(":", 1)[0] in WORKSPACE_REPOSITORIES
                        and tag.count(":") == 1 for tag in tags):
            matching.append(image)
    # Require a trustworthy creation order (or a pinned previous tag) before deleting others.
    unused = [image for image in matching if image["Id"] not in protected]
    explicit = [image for image in unused if WORKSPACE_ROLLBACK_TAG in image.get("RepoTags", [])]
    if len(explicit) == 1:
        previous = explicit[0]
    elif not explicit and unused and all(image_age_seconds(image, now) is not None for image in unused):
        previous = min(unused, key=lambda image: image_age_seconds(image, now))
    else:
        return set(), set()
    keep = {previous["Id"]}
    obsolete = {image["Id"] for image in unused if image["Id"] not in keep
                and (age := image_age_seconds(image, now)) is not None
                and age >= WORKSPACE_MIN_AGE_SECONDS}
    return keep, obsolete


def receipts(root):
    root = Path(root)
    records, unknown = [], []
    if root.resolve() != root:
        raise RuntimeError("Release root is an alias")
    for directory in root.iterdir():
        if not directory.is_dir() or directory.is_symlink():
            unknown.append(str(directory)); continue
        file = directory / "oracle-summary.json"
        try:
            if file.resolve() != file:
                raise ValueError("aliased receipt")
            record = json.loads(file.read_text())
            if record.get("managedBy") != MANAGER or record.get("report") != str(file):
                raise ValueError("unowned receipt")
            records.append((directory, record))
        except (OSError, ValueError, RuntimeError):
            unknown.append(str(directory))
    return records, unknown


def terminal(record):
    finished = record.get("finishedAt")
    return (isinstance(finished, (int, float)) and math.isfinite(finished) and finished > 0
            and record.get("status") in ("PASS", "FAIL")
            and record.get("cleanup", {}).get("status") == "PASS"
            and record.get("writes") in ("OPEN", "UNCHANGED")
            and record.get("rollback") in ("PASS", "NOT_NEEDED"))


def plan_gc(root, live, containers, images, *, now=None):
    now = now or datetime.now(timezone.utc)
    records, unknown = receipts(root)
    successful = [(directory, record) for directory, record in records
                  if terminal(record) and record["status"] == "PASS" and not record.get("checkOnly")
                  and record.get("writes") == "OPEN" and record.get("image") == live["Image"]]
    if not successful:
        raise RuntimeError("Current image has no managed successful recovery receipt; nothing may be deleted")
    current_dir, current = max(successful, key=lambda item: item[1]["finishedAt"])
    if live.get("State", {}).get("Health", {}).get("Status") != "healthy":
        raise RuntimeError("Current application is not healthy")
    volumes = [mount.get("Name") for mount in live.get("Mounts", []) if mount.get("Destination") == "/data"]
    if volumes != [current.get("volume")]:
        raise RuntimeError("Current data volume differs from recovery receipt")
    if current.get("backup", {}).get("integrity") != "ok" or current.get("smoke", {}).get("status") != "PASS":
        raise RuntimeError("Recovery backup and HTTPS success are not confirmed")
    for file in [current_dir / "private" / "environment", current_dir / "private" / "data" / "uimori.sqlite"]:
        if not file.is_file() or file.resolve() != file:
            raise RuntimeError("Complete recovery files must exist without aliases")
    image_ids = {image["Id"] for image in images}
    protected_images = {container["Image"] for container in containers}
    protected_images.update([current["image"], current["previousImage"]])
    if deps_image := current.get("buildSettings", {}).get("depsImage"):
        protected_images.add(deps_image)
    if not {current["image"], current["previousImage"]}.issubset(image_ids):
        raise RuntimeError("The current and previous recovery images must both exist")
    # Interrupted releases may still need their pinned images for recovery.
    for _, record in records:
        if not terminal(record):
            protected_images.update(value for key in ("image", "previousImage") if (value := record.get(key)))
            if deps_image := record.get("buildSettings", {}).get("depsImage"):
                protected_images.add(deps_image)
    safe = [(directory, record) for directory, record in records if terminal(record)]
    failures = sorted([(directory, record) for directory, record in safe if record["status"] == "FAIL"],
                      key=lambda item: item[1]["finishedAt"], reverse=True)
    keep = {current_dir, *(directory for directory, _ in failures[:KEEP_FAILURES])}
    protected_directories = [str(directory) for directory, record in records if not terminal(record) or directory in keep]
    remove_dirs = [str(directory) for directory, _ in safe if directory not in keep]
    workspace_previous, workspace_old = workspace_retention(containers, images, protected_images, now)
    protected_images.update(workspace_previous)
    remove_images = list(workspace_old)
    for image in images:
        labels = image.get("Config", {}).get("Labels", {}) or {}
        tags = image.get("RepoTags") or []
        if image["Id"] in protected_images:
            continue
        # The final image carries a revision; intermediate build-stage images carry
        # only the early build-layer label. Never infer ownership of unrelated images.
        final = (labels.get("io.uimori.managed") == "true"
                 and re.fullmatch(r"[0-9a-f]{40}", labels.get("org.opencontainers.image.revision", ""))
                 and all(re.fullmatch(r"uimori:[A-Za-z0-9_.-]+", tag) for tag in tags))
        deps_cache = (labels.get("io.uimori.deps-cache") == "true"
                      and bool(tags)
                      and all(re.fullmatch(r"uimori:deps-[0-9a-f]{16}", tag) for tag in tags))
        build_layer = (labels.get("io.uimori.build-layer") == "true"
                       and not tags and image_age_seconds(image, now) is not None
                       and image_age_seconds(image, now) >= BUILD_LAYER_MIN_AGE_SECONDS)
        if final or deps_cache or build_layer:
            remove_images.append(image["Id"])
    image_tags = {image["Id"]: list(image.get("RepoTags") or []) for image in images
                  if image["Id"] in remove_images}
    return {"status": "PLAN", "recovery": str(current_dir), "images": sorted(set(remove_images)),
            "imageTags": image_tags, "directories": sorted(remove_dirs), "protectedImages": sorted(protected_images),
            "protectedDirectories": sorted(protected_directories), "unknownDirectories": sorted(unknown)}


def apply_plan(plan, root, docker, remove=shutil.rmtree):
    warnings, removed = [], {"images": [], "directories": []}
    remaining_images = set(plan["images"])
    for image in plan["images"]:
        if image not in remaining_images:
            continue
        failure = None
        try:
            tags = list(plan.get("imageTags", {}).get(image, []))
            if len(tags) > 1:
                # Docker refuses `image rm <ID>` with multiple tags. Check that every
                # tag still resolves to this exact planned ID before untagging it.
                # Never use --force; Docker protects images referenced by containers.
                for tag in tags:
                    inspected = json.loads(docker("image", "inspect", tag))
                    if len(inspected) != 1 or inspected[0].get("Id") != image:
                        raise RuntimeError("Planned image tag changed")
                for tag in tags:
                    inspected = json.loads(docker("image", "inspect", tag))
                    if len(inspected) != 1 or inspected[0].get("Id") != image:
                        raise RuntimeError("Planned image tag changed")
                    docker("image", "rm", tag)
            else:
                docker("image", "rm", image)  # No --force: protect new container references.
        except Exception as error:
            failure = error
        try:
            current_images = set(docker("image", "ls", "-aq", "--no-trunc").split())
        except Exception as inventory_error:
            # A successful rm is enough evidence for this image, but without a fresh inventory
            # we cannot infer whether Docker also reclaimed another planned image.
            if failure is None:
                removed["images"].append(image)
            else:
                warnings.append("Image cleanup failed: " + image + " (" + type(failure).__name__
                                + "; inventory " + type(inventory_error).__name__ + ")")
            remaining_images.discard(image)
            continue
        # Removing one tagged image can make other untagged parent/intermediate images disappear.
        # Treat those already-absent planned IDs as successfully reclaimed instead of retrying a
        # stale plan and reporting Docker's "No such image" as a cleanup failure.
        vanished = remaining_images - current_images
        for candidate in plan["images"]:
            if candidate in vanished:
                removed["images"].append(candidate)
                remaining_images.discard(candidate)
        if image in current_images:
            detail = type(failure).__name__ if failure is not None else "still present"
            warnings.append("Image cleanup failed: " + image + " (" + detail + "; image still exists)")
            remaining_images.discard(image)
    for name in plan["directories"]:
        directory = Path(name)
        try:
            if directory.parent != Path(root) or directory.resolve() != directory:
                raise RuntimeError("Cleanup path escaped release root")
            records, _ = receipts(root)
            record = next((record for candidate, record in records if candidate == directory), None)
            if not record or not terminal(record):
                raise RuntimeError("Release ownership or state changed")
            remove(directory)
            removed["directories"].append(name)
        except Exception as error:
            warnings.append("Release cleanup failed: " + name + " (" + type(error).__name__ + ")")
    return {**plan, "status": "WARN" if warnings else "PASS", "removed": removed, "warnings": warnings}


def collect_garbage(app, root, docker, *, apply=False, remove=shutil.rmtree):
    try:
        container_ids = docker("ps", "-aq").split()
        containers = json.loads(docker("inspect", *container_ids)) if container_ids else []
        live = next((container for container in containers if container.get("Name") == "/uimori-app-1"), None)
        if live is None:
            raise RuntimeError("Live Uimori container missing")
        image_ids = docker("image", "ls", "-aq", "--no-trunc").split()
        images = json.loads(docker("image", "inspect", *sorted(set(image_ids)))) if image_ids else []
        plan = plan_gc(root, live, containers, images)
        return apply_plan(plan, root, docker, remove=remove) if apply else plan
    except Exception as error:
        return {"status": "WARN", "images": [], "directories": [],
                "warnings": [str(error)], "removed": {"images": [], "directories": []}}


if __name__ == "__main__":
    # The controller exposes preview only. Real cleanup runs under the deployment lock.
    import fcntl
    app, root = sys.argv[1:3]
    def docker(*args):
        result = subprocess.run(["sudo", "-n", "docker", *args], capture_output=True, text=True, timeout=30)
        if result.returncode: raise RuntimeError("Docker inventory failed")
        return result.stdout.strip()
    with (Path(root).parent / "deploy.lock").open("r") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        print(json.dumps(collect_garbage(app, Path(root), docker)))
