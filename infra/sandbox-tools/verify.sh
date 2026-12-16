#!/bin/sh
set -eu

# Test the actual archive as an unprivileged user in a clean, offline image.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
export HOME="$work" PATH="$work/bin:$PATH"
tar -xzf /out/tools.tar.gz --no-same-owner
python3 - <<'PY'
import os
import subprocess
import sys
import docx
import openpyxl
import pandas
import PyPDF2
from PIL import Image

# Guest programs must use their own libraries and Python installation.
assert not any(k in os.environ for k in ("LD_LIBRARY_PATH", "PYTHONHOME", "PYTHONPATH"))
subprocess.run(["apt-get", "--version"], check=True, stdout=subprocess.DEVNULL)
subprocess.run([sys.executable, "-c", "import pandas"], check=True)
if os.path.isfile("/usr/local/bin/python3"):
    subprocess.run(["/usr/local/bin/python3", "-c", "import sys; assert sys.prefix == '/usr/local'"], check=True)

doc = docx.Document()
doc.add_paragraph("Document check")
doc.save("report.docx")
table = pandas.DataFrame({"value": [7, 11]})
table.to_excel("numbers.xlsx", index=False)
assert pandas.read_excel("numbers.xlsx").value.sum() == 18
PY
libreoffice --headless --convert-to pdf report.docx numbers.xlsx
pdftotext report.pdf - | rg -q 'Document check'
pdftotext numbers.pdf - | rg -q '11'
pdftoppm -singlefile -png report.pdf page
python -c 'from PIL import Image; Image.open("page.png").verify()'
