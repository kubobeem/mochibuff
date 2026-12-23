#!/data/data/com.termux/files/usr/bin/sh
# Termux:Boot autostart for the mochibuff gateway.
#   pkg install nodejs git termux-api
#   mkdir -p ~/.termux/boot
#   cp examples/termux/boot-mochibuff.sh ~/.termux/boot/
#   chmod +x ~/.termux/boot/boot-mochibuff.sh
# Then open the Termux:Boot app once so Android lets it run at boot.
# Android will try to kill it: exempt Termux from battery optimisation,
# and termux-wake-lock keeps the CPU awake while the gateway runs.
termux-wake-lock
cd "$HOME/mochibuff" || exit 1
# --yes lets queued/cron tasks edit files unattended. Drop it if you
# would rather mutating tools be denied while you are away.
exec node bin/mochibuff.js daemon run --yes
