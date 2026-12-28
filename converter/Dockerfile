# The converter: LibreOffice, OCRmyPDF + Tesseract, Ghostscript, pdf2docx, and a
# 200-line standard-library HTTP server in front of them. Replaces Stirling-PDF,
# which runs the same engines behind a large Java app we didn't need.
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979

# Debian packages, no recommends. The fonts are metric-compatible stand-ins for the
# ones Office documents name (Calibri → Carlito, Cambria → Caladea, Arial/Times/
# Courier → Liberation), so converted pages keep their layout; Noto covers other scripts.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui \
      tesseract-ocr tesseract-ocr-eng tesseract-ocr-deu \
      ghostscript \
      fonts-crosextra-carlito fonts-crosextra-caladea fonts-liberation fonts-noto-core fonts-dejavu-core \
      python3 python3-venv \
 && rm -rf /var/lib/apt/lists/*

COPY requirements.txt /tmp/requirements.txt
RUN python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir --require-hashes --only-binary=:all: -r /tmp/requirements.txt \
 && rm /tmp/requirements.txt

COPY server.py /opt/converter/server.py

# Nobody, read-only root filesystem (compose), scratch space in RAM (/tmp tmpfs).
USER 65534:65534
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["python3", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=4)"]
CMD ["python3", "/opt/converter/server.py", "8080"]
