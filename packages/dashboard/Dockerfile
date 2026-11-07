FROM python:3.14-slim

# Upgrade base OS packages at build time so published fixes land on every rebuild.
RUN apt-get update && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY app/requirements.txt .
# Upgrade the packaging toolchain, install the app's dependencies, then remove the
# toolchain: nothing at runtime needs pip/setuptools/wheel, and pip's vendored copies of
# urllib3/msgpack (plus the base image's setuptools) otherwise ship as HIGH findings.
RUN pip install --no-cache-dir --upgrade pip setuptools wheel \
    && pip install --no-cache-dir -r requirements.txt \
    && pip uninstall -y setuptools wheel \
    && python3 -m pip uninstall -y pip \
    && rm -rf /usr/local/lib/python3*/ensurepip

COPY app/ .
COPY config.yaml /app/config.yaml

# Drop root: run the dashboard as an unprivileged user.
RUN useradd --create-home --uid 1000 appuser && chown -R appuser:appuser /app
USER appuser

EXPOSE 8092

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python3 -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8092/health', timeout=4).status==200 else 1)" || exit 1

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8092", "--workers", "1", "--log-level", "info"]
