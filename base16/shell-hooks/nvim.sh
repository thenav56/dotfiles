#!/usr/bin/env bash

set -euo pipefail

BLUE='\033[0;34m'
YELLOW='\033[1;33m'
RESET='\033[0m'

theme="${VIM_ACTIVE_THEME:?VIM_ACTIVE_THEME not set}"
theme_display="${BLUE}$theme${RESET}"

echo -e "Updating neovim instances with $theme_display"
nvr --serverlist 2>/dev/null |
while read -r s; do
    [[ $s == *.0 ]] || continue
    # With THEME_USER set, only touch servers whose nvim process carries the
    # same THEME_USER (socket path: .../nvim.<pid>.0).
    if [[ -n ${THEME_USER:-} ]]; then
        pid="${s##*/nvim.}"
        pid="${pid%.0}"
        [[ $pid =~ ^[0-9]+$ ]] || continue
        { tr '\0' '\n' < "/proc/$pid/environ"; } 2>/dev/null |
            grep -xF "THEME_USER=$THEME_USER" >/dev/null || continue
    fi
    echo " - Updating $s"
    nvr --servername "$s" --nostart -c "colorscheme $theme"
done

echo -e " - * Updating ${YELLOW}$VIM_ACTIVE_THEME_FILE${RESET} with $theme_display"
[[ -n ${VIM_ACTIVE_THEME_FILE:-} ]] &&
    printf '%s\n' "$theme" > "$VIM_ACTIVE_THEME_FILE"
