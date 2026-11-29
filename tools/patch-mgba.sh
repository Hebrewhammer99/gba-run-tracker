#!/usr/bin/env bash
# Adds a guest-memory read export to the mGBA WASM platform so the tracker can
# read EWRAM/IWRAM. Usage: tools/patch-mgba.sh <path-to-mgba-checkout>
set -euo pipefail

SRC="${1:?usage: patch-mgba.sh <mgba checkout>}"
MAIN="$SRC/src/platform/wasm/main.c"
CMAKE="$SRC/src/platform/wasm/CMakeLists.txt"
MARKER="gba-tracker: guest memory export"

if grep -q "$MARKER" "$MAIN"; then
  echo "main.c already patched"
else
  cat >> "$MAIN" <<'EOF'

/* --- gba-tracker: guest memory export ---
 * Copies `length` bytes of the emulated bus starting at `address` into a static
 * buffer and returns a pointer to it (read it via Module.HEAPU8). Returns NULL
 * when no game is running or the request is too large. The core thread is
 * paused for the duration of the copy so the snapshot is consistent. */
#define GBA_TRACKER_MAX_READ 0x40000
static uint8_t gbaTrackerBuf[GBA_TRACKER_MAX_READ];

EMSCRIPTEN_KEEPALIVE uint8_t* readGuestMemory(uint32_t address, uint32_t length) {
	if (!renderer || !renderer->core || !renderer->thread || length == 0 || length > GBA_TRACKER_MAX_READ) {
		return NULL;
	}
	struct mCore* core = renderer->core;
	mCoreThreadInterrupt(renderer->thread);
	for (uint32_t i = 0; i < length; ++i) {
		gbaTrackerBuf[i] = (uint8_t) core->busRead8(core, address + i);
	}
	mCoreThreadContinue(renderer->thread);
	return gbaTrackerBuf;
}
EOF
  echo "patched main.c"
fi

# Expose HEAPU8 so JS can read the returned buffer.
if grep -q 'HEAPU8' "$CMAKE"; then
  echo "CMakeLists.txt already exports HEAPU8"
else
  sed -i 's/\\"cwrap\\"/\\"cwrap\\",\\"HEAPU8\\"/' "$CMAKE"
  grep -q 'HEAPU8' "$CMAKE" || { echo "failed to add HEAPU8 to EXPORTED_RUNTIME_METHODS" >&2; exit 1; }
  echo "patched CMakeLists.txt"
fi
