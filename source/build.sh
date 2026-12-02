#!/bin/bash
set -e
cd "$(dirname "$0")"
bun install --frozen-lockfile
bunx --no-install tsc --noEmit
for entry in server worker tui-link-cli; do
  bun build "src/$entry.ts" --target=node --format=esm --outfile="../plugin/bin/$entry.mjs"
done
bun build src/terminal-host.mjs --target=node --format=esm --outfile=../plugin/bin/terminal-host.mjs
bun build src/terminal-client.mjs --target=browser --format=iife --outfile=../plugin/bin/terminal.js
cp node_modules/@xterm/xterm/css/xterm.css ../plugin/bin/xterm.css
pty=../plugin/bin/vendor/node-pty
mkdir -p "$pty/prebuilds"
cp -R node_modules/node-pty/lib "$pty/"
cp node_modules/node-pty/package.json node_modules/node-pty/LICENSE "$pty/"
for arch in darwin-arm64 darwin-x64; do
  cp -R "node_modules/node-pty/prebuilds/$arch" "$pty/prebuilds/"
  chmod 755 "$pty/prebuilds/$arch/spawn-helper"
done
widget=$(mktemp)
trap 'rm -f "$widget"' EXIT
bun build src/widget.ts --target=browser --format=iife --outfile="$widget"
python3 - "$widget" <<'PY'
from pathlib import Path
import sys
template = Path("src/panel.html").read_text()
script = Path(sys.argv[1]).read_text().replace("</script", "<\\/script")
Path("../plugin/bin/panel.html").write_text(template.replace("<!-- APP_BUNDLE -->", "<script>" + script + "</script>"))
PY
