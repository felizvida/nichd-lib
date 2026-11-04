"""Check the tracked publication boundary; complements, not replaces, secret scanning."""
from pathlib import Path
import re
import subprocess
import sys

root = Path(__file__).resolve().parents[1]
files = subprocess.check_output(["git", "ls-files", "-z"], cwd=root).decode().split("\0")
blocked_dirs = {"data", "reports", "deploy", "node_modules", ".secrets", "dist", "test-results", "playwright-report"}
blocked_suffixes = {".sqlite", ".sqlite3", ".db", ".gz", ".zip", ".docx", ".pdf", ".log", ".pem", ".key"}
host_paths = re.compile(r"/(?:Use" + r"rs|ho" + r"me)/[A-Za-z0-9_.-]+/|[A-Z]:\\Use" + r"rs\\", re.I)
private_addresses = re.compile(r"https?://(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?=[:/]|$)")
failures = []
for name in filter(None, files):
    path = root / name
    if not path.exists() or path.is_symlink():
        failures.append((name, "missing file or symbolic link"))
        continue
    if blocked_dirs.intersection(Path(name).parts) or path.suffix.lower() in blocked_suffixes or (path.name.startswith(".env") and path.name != ".env.example"):
        failures.append((name, "runtime/private artifact"))
    raw = path.read_bytes()
    if path.suffix.lower() == ".png" and name.startswith("docs/images/"):
        continue  # Only reviewed synthetic UI screenshots belong here.
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        failures.append((name, "unexpected binary file"))
        continue
    if host_paths.search(text) or private_addresses.search(text):
        failures.append((name, "machine-specific location"))
if failures:
    for name, reason in failures:
        print(f"FAIL {name}: {reason}")
    sys.exit(1)
print(f"PASS: {len(list(filter(None, files)))} tracked files checked. Run a secret scanner and review content before publication.")
