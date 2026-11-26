"""Build locally and deploy the existing chatimg2 Docker/1Panel installation."""
import argparse
import getpass
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]


def run(command, cwd=ROOT):
    with subprocess.Popen(command, cwd=cwd, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace", bufsize=1) as process:
        for line in process.stdout:
            print(line, end="", flush=True)
        status = process.wait()
        if status:
            raise subprocess.CalledProcessError(status, command)


def configure_java(config):
    """Select an actual JDK 17+; changes affect only this CLI and its children."""
    candidates = []
    explicit = config.get("java_home")
    if explicit:
        candidates.append(explicit)
    candidates.append(os.environ.get("JAVA_HOME", ""))
    for tool in ("javac", "java"):
        found = shutil.which(tool)
        if found:
            candidates.append(str(Path(found).resolve().parent.parent))
    if os.name == "nt":
        candidates.extend([r"C:\app\java\java17\java", r"C:\app\java\java21"])
        for folder in (Path(r"C:\app\java"), Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Java",
                       Path.home() / ".jdks"):
            if folder.is_dir():
                candidates.extend(str(child) for child in sorted(folder.iterdir()) if child.is_dir())
    suffix = ".exe" if os.name == "nt" else ""
    checked = set()
    for raw in candidates:
        if not raw:
            continue
        home = Path(os.path.expandvars(str(raw).strip().strip('"')))
        if home in checked:
            continue
        checked.add(home)
        compiler = home / "bin" / ("javac" + suffix)
        if not compiler.is_file() or not (home / "bin" / ("java" + suffix)).is_file():
            if explicit and raw == explicit:
                raise RuntimeError("Configured java_home must point to a JDK root containing bin/java and bin/javac")
            continue
        try:
            result = subprocess.run([str(compiler), "-version"], capture_output=True, text=True, timeout=10)
            match = re.search(r"javac\s+(\d+)", result.stdout + result.stderr)
            major = int(match.group(1)) if match else 0
            if result.returncode or not 17 <= major <= 21:
                continue
        except (OSError, subprocess.SubprocessError):
            continue
        os.environ["JAVA_HOME"] = str(home)
        os.environ["PATH"] = str(home / "bin") + os.pathsep + os.environ.get("PATH", "")
        print(f"[JDK] JAVA_HOME={home} (Java {major})", flush=True)
        return home
    raise RuntimeError('No usable JDK 17-21 found. Install JDK 17/21 or set "java_home" in deploy/config.json to its root directory.')


def remote(client, command):
    _, stdout, stderr = client.exec_command(command, timeout=900)
    # Merge streams on the SSH channel to avoid deadlock on build output.
    stdout.channel.set_combine_stderr(True)
    for line in stdout:
        print(line, end="", flush=True)
    status = stdout.channel.recv_exit_status()
    if status:
        raise RuntimeError(f"Remote command failed (exit {status})")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Read-only server checks; no build or upload")
    parser.add_argument("--build-only", action="store_true", help="Build and validate locally without connecting")
    args = parser.parse_args()
    config = json.loads((ROOT / "deploy/config.json").read_text(encoding="utf-8"))
    if not args.check:
        configure_java(config)
        npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")
        if not npm:
            raise RuntimeError("npm is required")
        wrapper = ROOT / "chatimg2" / ("mvnw.cmd" if os.name == "nt" else "mvnw")
        run([str(wrapper), "-f", str(ROOT / "pom.xml"), "-pl", "chatimg2", "-am", "clean", "verify"])
        run([npm, "ci"], ROOT / "frontend")
        run([npm, "run", "build"], ROOT / "frontend")
        if not (ROOT / "frontend/dist/index.html").is_file():
            raise RuntimeError("Frontend index.html missing")
        jar = ROOT / "chatimg2/target/chatimg2-0.0.1-SNAPSHOT.jar"
        if not jar.is_file():
            raise RuntimeError("Backend JAR missing")
        if args.build_only:
            print("Build verified. No server changes.")
            return
    try:
        import paramiko
    except ImportError:
        raise RuntimeError("Install SSH dependency: python -m pip install -r deploy/requirements.txt")
    client = paramiko.SSHClient()
    client.load_system_host_keys()
    known = Path.home() / ".ssh/known_hosts"
    if known.exists():
        client.load_host_keys(str(known))
    client.set_missing_host_key_policy(paramiko.RejectPolicy())
    password = None
    try:
        try:
            client.connect(config["host"], port=config["port"], username=config["user"], timeout=15, auth_timeout=15)
        except paramiko.SSHException as error:
            # Paramiko raises a plain SSHException when no key/agent is available.
            # Host-key errors, transport failures and other SSH errors must still fail.
            if not isinstance(error, paramiko.AuthenticationException) and str(error) != "No authentication methods available":
                raise
            client.close()
            client = paramiko.SSHClient()
            client.load_system_host_keys()
            if known.exists():
                client.load_host_keys(str(known))
            client.set_missing_host_key_policy(paramiko.RejectPolicy())
            password = os.environ.get("DEPLOY_SSH_PASSWORD")
            credentials = ROOT / "deploy/credentials.local.json"
            if not password and credentials.is_file():
                password = json.loads(credentials.read_text(encoding="utf-8")).get("password")
            if not password:
                password = getpass.getpass("SSH password (not saved): ")
            client.connect(config["host"], port=config["port"], username=config["user"], password=password,
                           look_for_keys=False, allow_agent=False, timeout=15, auth_timeout=15)
        finally:
            password = None
        remote(client, "test -f /web--backup/img2/compose.yml && test -f /web--backup/img2/Dockerfile && test -d /opt/1panel/apps/openresty/openresty/www/sites/chatimg2.cn/index && docker compose version && docker inspect chatimg2-api --format '{{.State.Status}}' && command -v flock && command -v curl")
        if args.check:
            print("Read-only check passed. No server changes.")
            return
        release = time.strftime("%Y%m%d-%H%M%S") + "-" + os.urandom(3).hex()
        staging = "/web--backup/img2/.deploy/" + release
        remote(client, "umask 077; mkdir -p " + staging)
        with tempfile.TemporaryDirectory(prefix="chatimg2-deploy-") as temp:
            archive = Path(temp) / "release.tar.gz"
            with tarfile.open(archive, "w:gz") as tar:
                tar.add(jar, arcname="chatimg2-0.0.1-SNAPSHOT.jar")
                tar.add(ROOT / "frontend/dist", arcname="frontend")
            checksum = hashlib.sha256(archive.read_bytes()).hexdigest()
            with client.open_sftp() as sftp:
                sftp.put(str(archive), staging + "/release.tar.gz")
                # Never upload Windows CRLF/BOM to a Linux shell, regardless of Git/editor settings.
                script = (ROOT / "deploy/remote-deploy.sh").read_text(encoding="utf-8-sig")
                normalized = script.replace("\r\n", "\n").replace("\r", "\n").encode("utf-8")
                with sftp.open(staging + "/deploy.sh", "wb") as output:
                    output.write(normalized)
            remote(client, "bash -n " + staging + "/deploy.sh")
            remote(client, "bash " + staging + "/deploy.sh " + staging + " " + checksum)
        print("Deployment complete: https://chatimg2.cn")
    finally:
        client.close()


class LoggedStream:
    def __init__(self, console, log):
        self.console, self.log = console, log

    def write(self, text):
        self.log.write(text)
        self.log.flush()
        return self.console.write(text)

    def flush(self):
        self.log.flush()
        self.console.flush()

    def __getattr__(self, name):
        return getattr(self.console, name)


if __name__ == "__main__":
    # Vite/Maven emit Unicode glyphs; Windows terminals may still advertise GBK.
    # Reconfigure the console before the tee wrapper so a cosmetic glyph never aborts deployment.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    log_dir = ROOT / "deploy/logs"
    log_dir.mkdir(exist_ok=True)
    log_path = log_dir / (time.strftime("deploy-%Y%m%d-%H%M%S") + f"-{os.getpid()}.log")
    original_out, original_err = sys.stdout, sys.stderr
    code = 0
    with log_path.open("w", encoding="utf-8", buffering=1) as log:
        sys.stdout = LoggedStream(original_out, log)
        sys.stderr = LoggedStream(original_err, log)
        try:
            print(f"Log: {log_path}", flush=True)
            main()
            print("[OK] Command completed successfully.", flush=True)
        except (Exception, KeyboardInterrupt) as error:
            print(f"DEPLOY FAILED: {error}", file=sys.stderr, flush=True)
            code = 1
        finally:
            sys.stdout, sys.stderr = original_out, original_err
    sys.exit(code)
