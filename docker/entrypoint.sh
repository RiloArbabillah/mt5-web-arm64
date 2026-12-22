#!/bin/bash
set -euo pipefail

# Builds the template that every account copies, then runs the hub. The accounts run in
# mt5-account, one per logged-in account, started by the hub.
MT5_SETUP_URL=https://download.mql5.com/cdn/web/metaquotes.software.corp/mt5/mt5setup.exe
TEMPLATE=/data/template
export WINEPREFIX=$TEMPLATE/wine DISPLAY=:0
MT5_DIR="$WINEPREFIX/drive_c/Program Files/MetaTrader 5"
INSTALLED="$WINEPREFIX/.mt5-installed"
MCP_KEY=$TEMPLATE/mcp-api-key # of the MCP server in the terminal, valid in every copy

log() { echo "[entrypoint] $*"; }

install_mt5() {
  log "creating Wine prefix"
  mkdir -p "$TEMPLATE"
  wineboot --init
  wineserver -w

  log "installing MetaTrader 5"
  curl -fsSL --retry 3 -o /tmp/mt5setup.exe "$MT5_SETUP_URL"
  wine /tmp/mt5setup.exe /auto || log "installer exit status $?"
  # The installer launches the terminal without /portable; stop that instance.
  wineserver -k || true
  rm /tmp/mt5setup.exe
  [ -f "$MT5_DIR/terminal64.exe" ]
  touch "$INSTALLED"
}

# The prefix of the single account from before: it becomes the template, without the
# account. Its uploads, backtests and live EAs stay in /data, unused.
migrate() {
  local dir
  log "moving /data/wine to the template"
  mkdir -p "$TEMPLATE"
  mv /data/wine "$WINEPREFIX"
  if [ -f /data/mcp-api-key ]; then mv /data/mcp-api-key "$MCP_KEY"; fi
  rm -f "$MT5_DIR/Config/accounts.dat" "$MT5_DIR/Config/dnsperf.dat" "$MT5_DIR"/logs/*.log
  # The history of the old broker; Custom and Default belong to the terminal.
  for dir in "$MT5_DIR"/Bases/*/; do
    case $(basename "$dir") in Custom | Default | signals) ;; *) rm -rf "$dir" ;; esac
  done
  # The news list is named after the old server.
  iconv -f UTF-16 -t UTF-8 "$MT5_DIR/Config/terminal.ini" | tr -d '\r' \
    | awk '/^\[/ { skip = /^\[NewsList-/ } !skip' | sed 's/$/\r/' \
    | iconv -f UTF-8 -t UTF-16 > "$MT5_DIR/Config/terminal.ini.new"
  mv "$MT5_DIR/Config/terminal.ini.new" "$MT5_DIR/Config/terminal.ini"
  rm -f "$MT5_DIR"/MQL5/Experts/User/slot*.ex5 # make_slots puts Mt5Slot back
}

# After a new Wine, update the template now, so that accounts can share its Windows
# folders (mt5-account). The update writes into files in place, and accounts share some of
# them through hard links: so the template first gets its own copy of every folder with a
# shared file, whole, which is simpler than per file and runs once per Wine version.
update_prefix() {
  local dir
  [ "$(tr -d "\r\n" < "$WINEPREFIX/.update-timestamp" 2>/dev/null)" != "$(stat -c %Y /usr/share/wine/wine.inf)" ] || return 0
  log "updating the Wine prefix"
  for dir in "$WINEPREFIX"/drive_c/windows/{system32,syswow64,winsxs}; do
    if [ -n "$(find "$dir" -type f -links +1 -print -quit)" ]; then
      rm -rf "$dir.new" "$dir.old"
      cp -a --no-preserve=links "$dir" "$dir.new"
      mv "$dir" "$dir.old"
      mv "$dir.new" "$dir"
      rm -rf "$dir.old"
    fi
  done
  wineboot -u
  wineserver -w
}

loopback_allowed() {
  local options
  options=$(iconv -f UTF-16 -t UTF-8 "$MT5_DIR/Config/common.ini" 2>/dev/null | tr -d '\r') || return 1
  grep -q '^WebRequest=1$' <<< "$options" && grep -q '^WebRequestUrl=.' <<< "$options"
}

# Let the EA open a socket to 127.0.0.1 and give the MCP server a key of our own, in
# Tools > Options > Experts and MCP. The terminal encodes both with a key of the
# installation, so ready-made values do not work; a copy of the prefix keeps them. It must
# run without /config: here, or it forgets the change.
set_options() {
  local terminal options=
  log "setting 127.0.0.1 and the MCP key in the terminal options"
  (umask 077 && od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > "$MCP_KEY.new")
  rm -f "$MT5_DIR/Config/common.ini" # known start state for the keys below
  wine "$MT5_DIR/terminal64.exe" /portable &
  terminal=$!
  for _ in {1..30}; do
    sleep 3
    xdotool key Escape # closes the dialog for a new account
    sleep 1
    xdotool key ctrl+o
    sleep 2
    options=$(xdotool search --onlyvisible --name '^Options$') && break
  done
  if [ -n "$options" ]; then
    # Positions are relative to the Options window. It opens with the tab that was used
    # last. A failure shows in the check below.
    {
      # Experts: the checkbox, the empty row of the list. Not with Tab: where the focus
      # starts differs, and the checkbox above allows DLLs.
      xdotool mousemove --window "$options" 167 16 click 1 sleep 1
      xdotool mousemove --window "$options" 40 208 click 1 sleep 1
      xdotool mousemove --window "$options" 162 237 click --repeat 2 --delay 100 1 sleep 1
      xdotool type --delay 50 127.0.0.1
      xdotool key Return sleep 1
      # MCP: the key field. --file keeps the key out of the process list. Then OK.
      xdotool mousemove --window "$options" 493 16 click 1 sleep 1
      xdotool mousemove --window "$options" 300 148 click 1 key ctrl+a
      xdotool type --delay 20 --file "$MCP_KEY.new"
      xdotool mousemove --window "$options" 412 371 click 1 sleep 2
    } || true
  fi
  wine taskkill /IM terminal64.exe || true
  wait "$terminal" || true
  if ! loopback_allowed; then
    log "could not allow 127.0.0.1"
    return 1
  fi
  mv "$MCP_KEY.new" "$MCP_KEY" # last: without this file the step runs again
}

# The MCP server may trade by default, also with Algo Trading off. Turn that and its web
# access off: 2 is "Disabled" in Tools > Options > AI Assistant.
deny_assistant() {
  local ini="$MT5_DIR/Config/assistant.ini" text=
  if [ -f "$ini" ]; then
    # Without the section [Assistant], wherever it is.
    text=$(iconv -f UTF-16 -t UTF-8 "$ini" | tr -d '\r' | awk '/^\[/ { skip = /^\[Assistant\]/ } !skip')
  fi
  (
    umask 077
    printf '%s\n' "$text" '[Assistant]' PermissionsTrade=2 PermissionsWeb=2 PermissionsShell=0 \
      | sed 's/$/\r/' | iconv -f UTF-8 -t UTF-16 > "$ini.new"
  )
  mv "$ini.new" "$ini"
}

# Delete the saved charts with an EA, so that a copy starts only the EA of its [StartUp].
delete_expert_charts() {
  local file
  find "$MT5_DIR" -path '*/Profiles/*' -name '*.chr' -print0 | while IFS= read -r -d '' file; do
    # Not grep -q: it may end iconv early, which then counts as a failure.
    if iconv -f UTF-16 -t UTF-8 "$file" | grep '<expert>' > /dev/null; then rm "$file"; fi
  done
}

# $1: the folder under MQL5, $2: the program name.
compile() {
  local src="/mql5/$2.mq5" dst="$MT5_DIR/MQL5/$1/$2" folder=${1//\//\\}
  # Compare content: file times say nothing after a git checkout or an image build.
  if [ -f "$dst.ex5" ] && cmp -s "$src" "$dst.mq5"; then return 0; fi
  log "compiling $2"
  rm -f "$dst.ex5" "$dst.log" # an old build must not hide a failure
  cp "$src" "$dst.mq5"
  (cd "$MT5_DIR" && wine MetaEditor64.exe /portable "/compile:MQL5\\$folder\\$2.mq5" /log) || true
  iconv -f UTF-16 -t UTF-8 "$dst.log" | grep -E ' (error|warning) |^Result' || true
  if [ ! -f "$dst.ex5" ]; then
    log "compiling $2 failed"
    return 1
  fi
}

# The files that mt5d overwrites with uploaded EAs. The terminal only knows programs that
# exist when it starts.
make_slots() {
  local folder="$MT5_DIR/MQL5/Experts/User" slot
  mkdir -p "$folder"
  compile Experts/User Mt5Slot
  for slot in "$folder"/slot{01..20}.ex5; do
    [ -f "$slot" ] || cp "$folder/Mt5Slot.ex5" "$slot"
  done
}

trap 'exit 143' TERM INT

page_size=$(getconf PAGESIZE)
log "$(uname -m), kernel $(uname -r), page size $page_size"
if [ "$page_size" != 4096 ]; then
  log "Hangover needs a kernel with 4096-byte pages"
  exit 1
fi

rm -f /tmp/.X0-lock
Xvfb :0 -screen 0 1280x1024x24 -nolisten tcp &
xvfb=$!

if [ ! -d "$WINEPREFIX" ] && [ -f /data/wine/.mt5-installed ]; then migrate; fi
[ -f "$INSTALLED" ] || install_mt5
update_prefix
delete_expert_charts
{ loopback_allowed && [ -s "$MCP_KEY" ]; } || set_options
deny_assistant
compile Indicators Mt5Bars
compile Experts Mt5Bridge
make_slots
# Copies are made from a prefix at rest.
wineserver -k || true
wineserver -w || true
# The terminal downloads history without an account too. A copy takes it as the history of
# its broker, with gaps that the tester never fills: then a test has no prices.
rm -rf "$MT5_DIR/Bases/Default/History"
kill "$xvfb" || true
wait "$xvfb" || true
log "template ready"

exec mt5d hub
