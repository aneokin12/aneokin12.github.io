#!/usr/bin/env python3
"""Builds the firmware the control page flashes, and puts it in 154jasper/firmware/.

    cd firmware && python3 publish.py

Run it after every change to the firmware, then commit the result. The build leaves out secrets.h,
and this stops if anything from that file turns up in the output anyway.
"""
import hashlib, json, re, shutil, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent / "154jasper/firmware"
pio = sys.argv[1:] or ["pio"]

subprocess.run([*pio, "run", "-e", "web"], cwd=HERE, check=True)
meta = json.loads(subprocess.run([*pio, "project", "metadata", "-e", "web", "--json-output"], cwd=HERE,
                                 check=True, stdout=subprocess.PIPE, text=True).stdout)["web"]
images = [(i["offset"], Path(i["path"])) for i in meta["extra"]["flash_images"]]
images.append((meta["extra"]["application_offset"], HERE / ".pio/build/web/firmware.bin"))

private = []
secrets = HERE / "include/secrets.h"
if secrets.exists():
    for name, value in re.findall(r'#define (\w+) ("(?:[^"\\]|\\.)*")', secrets.read_text()):
        if name != "API_HOST" and len(json.loads(value)) >= 4:
            private.append((name, json.loads(value).encode()))

parts = []
for offset, path in images:
    data = path.read_bytes()
    for name, value in private:
        if value in data:
            sys.exit(f"Stopped: {name} from secrets.h is inside {path.name}. Nothing was published.")
    parts.append((path, data, int(offset, 16)))

# Settings are saved at 0x9000 to 0xe000. Writing there would wipe them.
assert not any(a < 0xE000 and a + len(d) > 0x9000 for _, d, a in parts)
OUT.mkdir(exist_ok=True)
for path, data, _ in parts:
    (OUT / path.name).write_bytes(data)
version = re.search(r'FIRMWARE_VERSION\[\] = "([^"]+)"', (HERE / "src/main.cpp").read_text()).group(1)
(OUT / "manifest.json").write_text(json.dumps({"version": version, "parts": [
    {"file": p.name, "address": a, "sha256": hashlib.sha256(d).hexdigest()} for p, d, a in parts]}, indent=2) + "\n")
print(f"Published firmware {version} to {OUT}")
