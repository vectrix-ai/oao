#!/bin/sh
set -eu

# Build once on the worker side. No package manager runs in a user's machine.
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  libreoffice-writer libreoffice-calc libreoffice-impress poppler-utils \
  python3 python3-pandas python3-openpyxl python3-docx python3-pypdf2 python3-pil \
  fonts-liberation ripgrep poppler-data patchelf
