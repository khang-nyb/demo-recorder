#!/bin/sh
# Launch the demo-recorder MCP server. On first run it installs its npm dependencies and the
# Playwright Chromium build it needs. stdout is the MCP channel, so all setup output goes to stderr.
set -e
cd "$(dirname "$0")"
node -e "process.exit(+process.versions.node.split('.')[0] >= 22 ? 0 : 1)" || echo "[demo-recorder] WARNING: Node >= 22 is needed for the studio engine (HyperFrames); the fast engine still works." >&2
if [ ! -d node_modules/@modelcontextprotocol ] || [ ! -d node_modules/playwright ] || [ ! -d node_modules/hyperframes ]; then
  echo "[demo-recorder] installing dependencies (first run)…" >&2
  npm ci --omit=dev --no-audit --no-fund >&2 2>&1 || npm install --omit=dev --no-audit --no-fund >&2 2>&1
fi
if ! node -e "const fs=require('fs');const {chromium}=require('playwright');process.exit(fs.existsSync(chromium.executablePath())?0:1)" 2>/dev/null; then
  echo "[demo-recorder] downloading Playwright Chromium (first run)…" >&2
  npx --no-install playwright install chromium >&2 2>&1
fi
for tool in ffmpeg ffprobe; do
  command -v "$tool" >/dev/null 2>&1 || echo "[demo-recorder] WARNING: $tool not found on PATH — recording works, rendering MP4 will fail. Install ffmpeg." >&2
done
exec node server.mjs
