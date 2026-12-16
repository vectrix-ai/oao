#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
case "${0##*/}" in
  python|python3|oao-python)
    export PYTZ_TZDATADIR="$root/usr/share/zoneinfo"
    export PYTHONTZPATH="$PYTZ_TZDATADIR"
    unset PYTHONHOME
    exec "$root/usr/bin/python3.11" "$@" ;;
esac
export LD_LIBRARY_PATH="$root/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export XDG_DATA_DIRS="$root/usr/share:${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
case "${0##*/}" in
  soffice|libreoffice)
    export LD_LIBRARY_PATH="$root/usr/lib/libreoffice/program:$LD_LIBRARY_PATH"
    export FONTCONFIG_FILE="$root/usr/lib/fonts.conf"
    exec "$root/usr/lib/libreoffice/program/soffice" "$@" ;;
  *) exec "$root/usr/bin/${0##*/}" "$@" ;;
esac
