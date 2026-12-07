#!/usr/bin/env python3
"""Start dlna-bridge from a generic Python-based container."""

from __future__ import annotations

import hashlib
import os
import platform
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from typing import NoReturn


def fail(message: str) -> NoReturn:
    print(f"init.py: {message}", file=sys.stderr)
    raise SystemExit(1)


def download_file(url: str, target: Path) -> None:
    request = urllib.request.Request(url, headers={"User-Agent": "linux"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response, target.open("wb") as stream:
            shutil.copyfileobj(response, stream)
    except (OSError, urllib.error.URLError) as error:
        fail(f"download failed for {url}: {error}")


def verify_bun_archive(archive_path: Path, checksum_path: Path, archive_name: str) -> None:
    expected = None
    for line in checksum_path.read_text(encoding="utf-8").splitlines():
        fields = line.split()
        if len(fields) >= 2 and fields[-1] == archive_name:
            expected = fields[0]
            break
    if expected is None:
        fail(f"checksum not found for {archive_name}")

    digest = hashlib.sha256()
    with archive_path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != expected:
        fail(f"checksum verification failed for {archive_name}")


def install_bun(project_directory: Path) -> str:
    install_mode = os.environ.get("BUN_INSTALL", "if-missing").lower()
    if install_mode not in {"if-missing", "true", "false", "0", "1"}:
        fail("BUN_INSTALL must be if-missing, true, or false")
    if install_mode in {"false", "0"}:
        fail("Bun was not found; install Bun or set BUN_INSTALL=true")
    if sys.platform != "linux":
        fail("automatic Bun installation supports Linux only; set BUN_BIN")
    musl = Path("/etc/alpine-release").is_file()

    version = os.environ.get("BUN_VERSION", "1.4.5").strip().lstrip("v")
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        fail("BUN_VERSION must use the form 1.4.5")

    architecture = {
        "x86_64": "x64",
        "amd64": "x64",
        "aarch64": "arm64",
        "arm64": "arm64",
    }.get(platform.machine().lower())
    if architecture is None:
        fail(f"unsupported Linux architecture: {platform.machine()}")

    bun_directory = Path(os.environ.get("BUN_DIR", "/tmp/bun").strip() or "/tmp/bun").resolve()
    asset = f"bun-linux-{architecture}" + ("-musl" if musl else "")
    release_directory = bun_directory / f"bun-v{version}-{asset}"
    bun_path = release_directory / "bun"
    if bun_path.is_file():
        if not os.access(bun_path, os.X_OK):
            bun_path.chmod(0o755)
        return str(bun_path)

    bun_directory.mkdir(parents=True, exist_ok=True)
    base_url = os.environ.get("BUN_BASE_URL", "https://github.com/oven-sh/bun/releases/download").rstrip("/")
    archive_name = f"{asset}.zip"
    local_archive_path = next(project_directory.glob(f"{asset}*.zip"), None)
    archive_path = (
        local_archive_path if local_archive_path is not None else bun_directory / archive_name
    )
    checksum_path = bun_directory / f"{archive_name}.sha256"
    release_url = f"{base_url}/bun-v{version}"
    print(f"Bun not found; installing v{version} into {bun_directory}...", flush=True)
    if local_archive_path is None:
        download_file(f"{release_url}/{archive_name}", archive_path)
        download_file(f"{release_url}/SHASUMS256.txt", checksum_path)
        verify_bun_archive(archive_path, checksum_path, archive_name)

    temporary_directory = Path(tempfile.mkdtemp(prefix=".bun-", dir=bun_directory))
    try:
        with zipfile.ZipFile(archive_path) as archive:
            for member in archive.infolist():
                target = (temporary_directory / member.filename).resolve()
                if target != temporary_directory and temporary_directory not in target.parents:
                    fail("Bun archive contains an unsafe path")
            archive.extractall(temporary_directory)
        extracted_directories = [path for path in temporary_directory.iterdir() if path.is_dir()]
        if not extracted_directories:
            fail("downloaded Bun archive has an unexpected layout")
        extracted_directory = extracted_directories[0]
        if not (extracted_directory / "bun").is_file():
            fail("downloaded Bun archive has an unexpected layout")
        (extracted_directory / "bun").chmod(0o755)
        if release_directory.exists():
            if bun_path.is_file():
                return str(bun_path)
            fail(f"incomplete Bun installation exists at {release_directory}")
        extracted_directory.rename(release_directory)
    except (OSError, zipfile.BadZipFile) as error:
        fail(f"Bun installation failed: {error}")
    finally:
        shutil.rmtree(temporary_directory, ignore_errors=True)
    return str(bun_path)


def resolve_bun(project_directory: Path) -> str:
    bun_name = os.environ.get("BUN_BIN", "").strip() or "bun"
    bun = shutil.which(bun_name)
    if bun is None:
        if bun_name != "bun":
            fail(f"BUN_BIN executable not found: {bun_name}")
        bun = install_bun(project_directory)
    bun_directory = str(Path(bun).resolve().parent)
    path = os.environ.get("PATH", "")
    path_entries = path.split(os.pathsep) if path else []
    if bun_directory not in path_entries:
        os.environ["PATH"] = bun_directory + (os.pathsep + path if path else "")
    return bun


def get_env(name: str, alias: str = "") -> str:
    value = os.environ.get(name, "").strip()
    if not value and alias:
        value = os.environ.get(alias, "").strip()
    return value


def required_env(name: str, option: str, alias: str = "") -> str:
    value = get_env(name, alias)
    if not value:
        env_names = f"{name} (or {alias})" if alias else name
        fail(f"{env_names} environment variable is required for {option}")
    return value


def optional_bool_env(name: str, alias: str = "") -> bool:
    value = get_env(name, alias).lower()
    if not value:
        return False
    if value in {"1", "true", "yes", "on"}:
        return True
    if value in {"0", "false", "no", "off"}:
        return False
    env_names = f"{name} (or {alias})" if alias else name
    fail(f"{env_names} must be true or false (or 1/0)")


def main() -> None:
    script_directory = Path(__file__).resolve().parent
    project_directory = Path(os.environ.get("PROJECT_DIR", script_directory)).resolve()
    bridge_file = project_directory / "dlna-bridge.js"
    if not bridge_file.is_file():
        fail(f"dlna-bridge.js not found in {project_directory}")

    target = required_env("TARGET", "--target", "target")
    server_nic = required_env("SERVER_NIC", "--server-nic", "server-nic")
    client_nic = required_env("CLIENT_NIC", "--client-nic", "client-nic")
    ip_port_mode = get_env("IP_PORT_MODE", "ip-port-mode")
    allow_ips = get_env("ALLOW_IPS", "allow-ips")
    device_name = get_env("DEVICE_NAME", "device-name")
    debug = optional_bool_env("DEBUG", "debug")
    extra_args_raw = get_env("EXTRA_ARGS", "extra-args")
    extra_args: list[str] = []
    if extra_args_raw:
        try:
            extra_args = shlex.split(extra_args_raw)
        except ValueError as error:
            fail(f"invalid EXTRA_ARGS: {error}")

    bun = resolve_bun(project_directory)
    try:
        version_result = subprocess.run(
            [bun, "--version"],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError as error:
        fail(f"failed to get Bun version: {error}")
    bun_version = version_result.stdout.strip()
    if version_result.returncode != 0 or not bun_version:
        detail = version_result.stderr.strip()
        fail(f"failed to get Bun version: {detail or 'unknown error'}")
    print(f"Bun version: {bun_version}", flush=True)
    runtime_environment = os.environ.copy()
    arguments = [
        bun,
        str(bridge_file),
        "--target", target,
        "--server-nic", server_nic,
        "--client-nic", client_nic,
    ]
    if ip_port_mode:
        arguments.extend(["--ip-port-mode", ip_port_mode])
    if allow_ips:
        arguments.extend(["--allow-ips", allow_ips])
    if device_name:
        arguments.extend(["--device-name", device_name])
    if debug:
        arguments.append("--debug")
    if extra_args:
        arguments.extend(extra_args)

    print(f"Starting dlna-bridge from {bridge_file} with Bun...", flush=True)
    os.chdir(project_directory)
    if sys.platform == "win32":
        try:
            completed = subprocess.run(arguments, env=runtime_environment, check=False)
        except OSError as error:
            fail(f"failed to start dlna-bridge: {error}")
        raise SystemExit(completed.returncode)
    os.execvpe(bun, arguments, runtime_environment)


if __name__ == "__main__":
    main()
