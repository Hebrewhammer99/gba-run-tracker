"""Assemble the static site into an output folder (default: dist/).

Copies the app shell, stamps the service worker with a cache version and the
precache list. Never copies ROMs, saves, or anything outside the allow-list.

    python tools/build_site.py [--out dist] [--require-core]
"""
import argparse
import hashlib
import json
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SHELL = ["index.html", "styles.css", "manifest.webmanifest", "coi.js"]
DIRS = ["js", "icons"]
CORE_DIR = Path("vendor/mgba")
CORE_FILES = ["mgba.js", "mgba.wasm", "mgba.data"]
BLOCKED_SUFFIXES = {".gba", ".gb", ".gbc", ".sav", ".ss0", ".ss1", ".zip", ".7z"}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="dist")
    ap.add_argument("--require-core", action="store_true",
                    help="fail if the patched mGBA core is missing")
    args = ap.parse_args()

    out = (ROOT / args.out).resolve()
    if out == ROOT or ROOT not in out.parents:
        print(f"refusing to write to {out}", file=sys.stderr)
        return 1
    if out.exists():
        # Delete contents rather than the folder itself: on Windows a running
        # server or OneDrive can hold a lock on (empty) directories.
        for p in sorted(out.rglob("*"), key=lambda p: len(p.parts), reverse=True):
            if p.is_dir():
                try:
                    p.rmdir()
                except OSError:
                    pass
            else:
                p.unlink()
    out.mkdir(parents=True, exist_ok=True)

    files: list[Path] = []
    for name in SHELL:
        files.append(Path(name))
    for d in DIRS:
        files += sorted(p.relative_to(ROOT) for p in (ROOT / d).rglob("*") if p.is_file())

    core_present = (ROOT / CORE_DIR / "mgba.js").is_file()
    if core_present:
        files += [CORE_DIR / f for f in CORE_FILES if (ROOT / CORE_DIR / f).is_file()]
    elif args.require_core:
        print("vendor/mgba/mgba.js missing (build the core first)", file=sys.stderr)
        return 1
    else:
        print("warning: vendor/mgba not found; site will run without the emulator core")

    digest = hashlib.sha256()
    for rel in files:
        if rel.suffix.lower() in BLOCKED_SUFFIXES:
            print(f"refusing to publish {rel}", file=sys.stderr)
            return 1
        src = ROOT / rel
        dst = out / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        digest.update(str(rel).encode())
        digest.update(src.read_bytes())

    version = digest.hexdigest()[:12]
    precache = ["./"] + [p.as_posix() for p in files]
    sw = (ROOT / "sw.js").read_text(encoding="utf-8")
    sw = sw.replace("__CACHE_VERSION__", version)
    sw = sw.replace("[/*__PRECACHE__*/]", json.dumps(precache, indent=2))
    (out / "sw.js").write_text(sw, encoding="utf-8")
    (out / ".nojekyll").write_text("")

    print(f"built {out} ({len(files) + 1} files, cache v{version}, core={'yes' if core_present else 'no'})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
