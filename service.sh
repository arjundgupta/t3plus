#!/bin/sh
# Runs inject/service.mjs with a Node that has node:sqlite without a flag (22.13+; t3+'s feeds
# read T3's database with it): an installed Node if there is one, else T3 Code's own runtime
# (its app can run as Node).
ok='require("node:sqlite"); console.log("ok")'
# A Node, then this script's own arguments: run if that Node will do.
try_node() {
  n=$1
  shift
  if [ -x "$n" ] && [ "$("$n" -e "$ok" 2>/dev/null)" = "ok" ]; then
    exec "$n" "$HOME/.t3plus/inject/service.mjs" "$@"
  fi
}
for n in "$HOME/.local/share/fnm/aliases/default/bin/node" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
  try_node "$n" "$@"
done
# Only then a login shell's Node: it reads your shell's startup files, which takes a while.
try_node "$(/bin/zsh -lc 'command -v node' 2>/dev/null)" "$@"
[ -n "$SHELL" ] && [ "$SHELL" != /bin/zsh ] && try_node "$("$SHELL" -lc 'command -v node' 2>/dev/null)" "$@"
# T3's own binary: on macOS in its app bundle, on Linux in its folder (/opt/t3code-nightly-bin, say).
for app in "/Applications/T3 Code (Nightly).app" "/Applications/T3 Code (Beta).app" "/Applications/T3 Code.app" "$HOME/Applications/T3 Code (Nightly).app" "$HOME/Applications/T3 Code (Beta).app" "$HOME/Applications/T3 Code.app" ${T3PLUS_APP:+"$T3PLUS_APP"} /opt/t3code* /usr/lib/t3code*; do
  case "$app" in
    *.app) bin="$app/Contents/MacOS/$(basename "$app" .app)" ;;
    *) bin="$app/t3code" ;;
  esac
  if [ -x "$bin" ] && [ "$(ELECTRON_RUN_AS_NODE=1 "$bin" -e "$ok" 2>/dev/null)" = "ok" ]; then
    ELECTRON_RUN_AS_NODE=1 exec "$bin" "$HOME/.t3plus/inject/service.mjs" "$@"
  fi
done
# Said once: launchd (or systemd) starts this again only after a failure, and this is not one it can fix.
mkdir -p "$HOME/.t3plus/state"
echo "$(date -u +%FT%TZ) no Node 22.13+ found for the t3+ service (neither installed nor T3's own)" >> "$HOME/.t3plus/state/service.log"
osascript -e 'display notification "t3+ did not start: no Node 22.13 or newer was found." with title "t3+"' 2>/dev/null \
  || notify-send --app-name=t3+ "t3+" "t3+ did not start: no Node 22.13 or newer was found." 2>/dev/null
exit 0
