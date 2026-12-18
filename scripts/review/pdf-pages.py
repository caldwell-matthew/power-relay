"""Saves each page of a PDF as a JPEG, for the review page.

    python pdf-pages.py <file.pdf> <out-prefix>

Writes <out-prefix>-1.jpg, <out-prefix>-2.jpg, ... and prints their paths. Needs pypdfium2 and Pillow
(python -m pip install pypdfium2 pillow); set PDF_LIBS to a folder they were installed into with
pip --target, if they aren't installed normally.
"""
import os
import sys

if os.environ.get("PDF_LIBS"):
    sys.path.insert(0, os.environ["PDF_LIBS"])

import pypdfium2 as pdfium  # noqa: E402

pdf, prefix = sys.argv[1], sys.argv[2]
width = 1400

doc = pdfium.PdfDocument(pdf)
for i, page in enumerate(doc, start=1):
    scale = width / page.get_width()
    out = f"{prefix}-{i}.jpg"
    page.render(scale=scale).to_pil().convert("RGB").save(out, "JPEG", quality=82, optimize=True)
    print(out)
