#!/usr/bin/env bash

# Not used on macOS
[[ "$OSTYPE" == "darwin"* ]] && exit 0

echo "Updating polybar colors with $BASE16_THEME"

"$HOME/.dotfiles/config/polybar/scripts/gen-colors.sh" "$HOME/.base16_theme" || exit 0

# Restart re-reads include-file; ignore when no bar is running
polybar-msg cmd restart > /dev/null 2>&1 || true
