FROM python:3.14-slim@sha256:f57c4c23b985d95deea5bc5249e2f9c8a512b4cc9d5d3fd31900cbd2f5f0a604

# Upgrade base OS packages at build time so published fixes land on every rebuild.
RUN apt-get update && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY app/requirements.txt .
# Install the pinned packages, as wheels only, with the pip of the base image: a build
# downloads no other package, so no build tool either. Then remove pip and whatever build
# tools the base image has: nothing at runtime needs them, and pip's vendored copies of
# urllib3/msgpack otherwise ship as HIGH findings.
RUN pip install --no-cache-dir --only-binary :all: -r requirements.txt \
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

# --no-proxy-headers: request.client is the TCP peer, never a value uvicorn would take
# from X-Forwarded-For (by default it does so for a peer at 127.0.0.1 or ::1, or any peer
# FORWARDED_ALLOW_IPS names). The trusted-header sign-in (app/trusted_header.py) trusts
# only a loopback peer, so that peer must be the real one.
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8092", "--workers", "1", "--log-level", "info", "--no-proxy-headers"]
