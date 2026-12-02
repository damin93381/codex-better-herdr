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
cp src/terminal-layout.css ../plugin/bin/terminal-layout.css
pty=../plugin/bin/vendor/node-pty
mkdir -p "$pty/prebuilds"
cp -R node_modules/node-pty/lib "$pty/"
cp node_modules/node-pty/package.json node_modules/node-pty/LICENSE "$pty/"
for arch in darwin-arm64 darwin-x64; do
  cp -R "node_modules/node-pty/prebuilds/$arch" "$pty/prebuilds/"
  chmod 755 "$pty/prebuilds/$arch/spawn-helper"
done
ui_bundle=$(mktemp)
trap 'rm -f "$ui_bundle"' EXIT
for app in 'widget panel' 'launcher launcher'; do
  read -r entry template <<< "$app"
  bun build "src/$entry.ts" --target=browser --format=iife --outfile="$ui_bundle"
  python3 - "$ui_bundle" "$template" <<'PY'
from pathlib import Path
import sys
name = sys.argv[2]
template = Path(f"src/{name}.html").read_text()
script = Path(sys.argv[1]).read_text().replace("</script", "<\\/script")
html = template.replace("<!-- APP_BUNDLE -->", "<script>" + script + "</script>")
if name == "launcher":
    assets = Path("../plugin/bin")
    terminal = (assets / "terminal.js").read_text().replace("</script", "<\\/script")
    style = (assets / "xterm.css").read_text() + "\n" + (assets / "terminal-layout.css").read_text()
    html = html.replace("<!-- TERMINAL_BUNDLE -->", "<script>" + terminal + "</script>")
    html = html.replace("<!-- TERMINAL_STYLES -->", style)
Path(f"../plugin/bin/{name}.html").write_text(html)
PY
done
