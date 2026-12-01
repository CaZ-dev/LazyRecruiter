#!/usr/bin/env bash
# LazyRecruiter installer / updater for Ubuntu or Debian servers.
#
#   git clone -b claude/linkedin-scraper-alerts-p844gx https://github.com/CaZ-dev/LazyRecruiter
#   cd LazyRecruiter && sudo bash deploy/install.sh
#
# Safe to run again: to update, `git pull` in your checkout and re-run it.
# Your config.yaml, .env and database are never overwritten.
set -euo pipefail

APP_DIR=/opt/lazyrecruiter
APP_USER=lazyrecruiter
SERVICE=lazyrecruiter
PORT=8000
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# ---------- helpers ----------
bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '\n\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }
ask()  { local reply; read -r -p "  $1 " reply; printf '%s' "$reply"; }
yes_no() {  # yes_no "Question?" Y|N  -> returns 0 for yes
  local def=$2 hint reply
  [[ $def == Y ]] && hint="[Y/n]" || hint="[y/N]"
  read -r -p "  $1 $hint " reply
  reply=${reply:-$def}
  [[ $reply =~ ^[Yy] ]]
}
as_app() { sudo -u "$APP_USER" -H "$@"; }
lr() { (cd "$APP_DIR" && as_app .venv/bin/python -m lazyrecruiter "$@"); }

# ---------- checks ----------
[[ $EUID -eq 0 ]] || die "Run with sudo:  sudo bash deploy/install.sh"
command -v apt-get >/dev/null || die "This script supports Ubuntu/Debian (apt). See README for manual steps."
[[ -f $SRC_DIR/lazyrecruiter/__main__.py ]] || die "Run this from inside the LazyRecruiter checkout."

UPDATE=false
[[ -d $APP_DIR/.venv ]] && UPDATE=true
if $UPDATE; then bold "Updating LazyRecruiter in $APP_DIR"; else bold "Installing LazyRecruiter to $APP_DIR"; fi

# ---------- 1. packages ----------
bold "1/6  System packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq python3 python3-venv rsync curl sudo >/dev/null
python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))' \
  || die "Python 3.10+ is needed (found $(python3 --version)). Use Ubuntu 22.04+ or Debian 12+."
ok "python $(python3 -c 'import platform; print(platform.python_version())'), rsync, curl"

# ---------- 2. user + code ----------
bold "2/6  App user and code"
if ! id "$APP_USER" &>/dev/null; then
  useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"
  ok "created system user '$APP_USER' (no login shell)"
fi
mkdir -p "$APP_DIR"
if [[ $SRC_DIR != "$APP_DIR" ]]; then
  # Copy the code, keeping your settings, secrets, database and virtualenv.
  rsync -a --delete \
    --exclude '.venv/' --exclude 'config.yaml' --exclude '.env' \
    --exclude '*.db' --exclude '*.db-journal' --exclude '*.db-wal' --exclude '*.db-shm' \
    --exclude '__pycache__/' \
    "$SRC_DIR/" "$APP_DIR/"
fi
chown -R "$APP_USER:" "$APP_DIR"
chmod 750 "$APP_DIR"
ok "code in $APP_DIR ($(git -C "$SRC_DIR" log -1 --format='%h %s' 2>/dev/null || echo 'copied'))"

if [[ ! -d $APP_DIR/.venv ]]; then as_app python3 -m venv "$APP_DIR/.venv"; fi
as_app "$APP_DIR/.venv/bin/pip" install -q --upgrade pip
as_app "$APP_DIR/.venv/bin/pip" install -q -r "$APP_DIR/requirements.txt"
ok "Python dependencies installed"

# ---------- 3. config ----------
bold "3/6  Settings"
if [[ ! -f $APP_DIR/config.yaml ]]; then
  as_app cp "$APP_DIR/config.example.yaml" "$APP_DIR/config.yaml"
  ok "created config.yaml from the example"
  echo "  It lists which companies to watch and which jobs alert you (keywords, locations)."
  if yes_no "Edit it now?" Y; then
    "${EDITOR:-nano}" "$APP_DIR/config.yaml" || warn "editor closed with an error; edit $APP_DIR/config.yaml later"
    chown "$APP_USER:" "$APP_DIR/config.yaml"
  fi
else
  ok "keeping existing config.yaml"
fi
chmod 640 "$APP_DIR/config.yaml"

# ---------- 4. Telegram ----------
bold "4/6  Telegram alerts"
ENV_FILE=$APP_DIR/.env
token="" chat=""
if [[ -f $ENV_FILE ]]; then
  token=$(sed -n 's/^TELEGRAM_BOT_TOKEN=//p' "$ENV_FILE")
  chat=$(sed -n 's/^TELEGRAM_CHAT_ID=//p' "$ENV_FILE")
fi
if [[ -n $token && -n $chat ]]; then
  ok "Telegram already configured"
elif yes_no "Set up Telegram alerts now?" Y; then
  echo "  In Telegram, open @BotFather, send /newbot, follow the steps and copy the token."
  while :; do
    read -r -s -p "  Paste the bot token (hidden): " token; echo
    name=$(python3 - "$token" <<'PY' || true
import json, sys, urllib.request
try:
    r = json.load(urllib.request.urlopen(f"https://api.telegram.org/bot{sys.argv[1]}/getMe", timeout=15))
    print(r["result"]["username"])
except Exception:
    sys.exit(1)
PY
)
    [[ -n $name ]] && break
    warn "That token didn't work. Check it and try again (Ctrl+C to quit)."
  done
  ok "bot @$name found"
  echo "  Now open https://t.me/$name on your phone and send it any message (e.g. 'hi')."
  echo "  (For alerts to a group: add the bot to the group and send a message there instead.)"
  echo "  Waiting up to 2 minutes for your message..."
  chat=$(python3 - "$token" <<'PY' || true
import json, sys, time, urllib.request
url = f"https://api.telegram.org/bot{sys.argv[1]}/getUpdates"
for _ in range(24):
    try:
        upd = json.load(urllib.request.urlopen(url, timeout=15))["result"]
        for u in reversed(upd):
            msg = u.get("message") or u.get("channel_post") or {}
            if "chat" in msg:
                print(msg["chat"]["id"]); sys.exit(0)
    except Exception:
        pass
    time.sleep(5)
sys.exit(1)
PY
)
  if [[ -z $chat ]]; then
    chat=$(ask "No message seen. Enter the chat ID manually (or leave blank to skip):")
  else
    ok "got chat ID $chat"
  fi
  umask 077
  printf 'TELEGRAM_BOT_TOKEN=%s\nTELEGRAM_CHAT_ID=%s\n' "$token" "$chat" > "$ENV_FILE"
  umask 022
  chown "$APP_USER:" "$ENV_FILE"
  ok "saved to $ENV_FILE (readable only by the app)"
else
  [[ -f $ENV_FILE ]] || { as_app cp "$APP_DIR/.env.example" "$ENV_FILE"; }
  warn "skipped; alerts stay off until you fill in $ENV_FILE and re-run this script"
fi
chmod 600 "$ENV_FILE"
if [[ -n $token && -n $chat ]]; then
  lr test-telegram >/dev/null 2>&1 && ok "sent a test message, check Telegram" \
    || warn "test message failed; check $ENV_FILE"
fi

# ---------- 5. dashboard login ----------
bold "5/6  Dashboard login"
if lr user list | grep -q "No users yet"; then
  echo "  Create your login. You'll get a 2FA key for an authenticator app"
  echo "  (Google Authenticator, 1Password, Authy: choose 'enter a setup key')."
  while :; do
    uname=$(ask "Choose a username:")
    lr user add "$uname" && break
    warn "try again"
  done
  read -r -p "  Press Enter once the 2FA key is in your authenticator app... " _
else
  ok "users: $(lr user list | awk '{print $1}' | paste -sd, -)"
  echo "  Add more later with:  sudo -u $APP_USER $APP_DIR/.venv/bin/python -m lazyrecruiter user add NAME"
  echo "  (run it from $APP_DIR)"
fi

# ---------- 6. service ----------
bold "6/6  Background service"
if command -v systemctl >/dev/null && [[ -d /run/systemd/system ]]; then
  install -m 644 "$APP_DIR/deploy/lazyrecruiter.service" /etc/systemd/system/$SERVICE.service
  systemctl daemon-reload
  systemctl enable "$SERVICE" >/dev/null 2>&1
  systemctl restart "$SERVICE"
  for _ in $(seq 1 30); do
    curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null && break
    sleep 1
  done
  if curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null; then
    ok "running on 127.0.0.1:$PORT, starts on boot, restarts on crash"
  else
    warn "service didn't come up; see:  journalctl -u $SERVICE -n 50"
  fi
else
  warn "systemd not found; start it manually: cd $APP_DIR && sudo -u $APP_USER .venv/bin/python -m lazyrecruiter"
fi

# ---------- access ----------
URL=""
if $UPDATE && { command -v tailscale >/dev/null || [[ -f /etc/caddy/Caddyfile ]]; }; then
  bold "Access is already set up; leaving it as is."
else
  bold "How do you want to open the dashboard?"
  echo "  1) Tailscale: private, only your devices + people you invite (recommended)"
  echo "  2) Your own domain over HTTPS (e.g. jobs.example.com), public login page"
  echo "  3) Skip for now"
  choice=$(ask "Choose 1, 2 or 3 [1]:"); choice=${choice:-1}

  ssh_port=${SSH_CONNECTION:+$(awk '{print $4}' <<<"$SSH_CONNECTION")}
  ssh_port=${ssh_port:-22}
  firewall() {  # firewall "extra ufw rules..."
    yes_no "Turn on the firewall (keeps SSH on port $ssh_port open, blocks everything else)?" Y || return 0
    apt-get install -y -qq ufw >/dev/null
    ufw allow "$ssh_port/tcp" >/dev/null
    for rule in "$@"; do eval "ufw $rule" >/dev/null; done
    ufw --force enable >/dev/null
    ok "firewall on: SSH ($ssh_port)${*:+ + $*}"
  }

  case $choice in
    1)
      if ! command -v tailscale >/dev/null; then
        curl -fsSL https://tailscale.com/install.sh | sh
      fi
      tailscale status >/dev/null 2>&1 || { echo "  Open the link below to add this server to your Tailscale account:"; tailscale up; }
      if tailscale serve --bg "$PORT"; then
        URL="https://$(tailscale status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')"
      else
        warn "Enable MagicDNS + HTTPS certificates in the Tailscale admin console (DNS page), then run:"
        warn "  sudo tailscale serve --bg $PORT"
      fi
      firewall "allow in on tailscale0"
      ;;
    2)
      domain=$(ask "Domain (its DNS A record must already point to this server):")
      [[ -n $domain ]] || die "no domain given"
      apt-get install -y -qq caddy >/dev/null \
        || die "couldn't install Caddy from apt; see https://caddyserver.com/docs/install then re-run"
      sed "s/jobs\.yourdomain\.com/$domain/" "$APP_DIR/deploy/Caddyfile" > /etc/caddy/Caddyfile
      systemctl reload caddy || systemctl restart caddy
      URL="https://$domain"
      firewall "allow 80/tcp" "allow 443/tcp"
      ;;
    *)
      echo "  From your computer you can tunnel in with:  ssh -L $PORT:127.0.0.1:$PORT <user>@<server>"
      URL="http://localhost:$PORT (through the SSH tunnel)"
      ;;
  esac
fi

# ---------- done ----------
bold "Done!"
[[ -n $URL ]] && echo "  Dashboard:  $URL"
cat <<EOF
  Logs:       journalctl -u $SERVICE -f
  Settings:   sudo nano $APP_DIR/config.yaml   then   sudo systemctl restart $SERVICE
  Add user:   cd $APP_DIR && sudo -u $APP_USER .venv/bin/python -m lazyrecruiter user add NAME
  Update:     git pull in your checkout, then   sudo bash deploy/install.sh

  The first check saves the jobs already open; you'll get alerts for new ones from then on.
EOF
