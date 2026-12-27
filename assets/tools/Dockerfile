# Tools for the Import Index Snapshot action: aria2 for BitTorrent, curl for https, zstd and tar to
# unpack. Kept apart from the Fulcrum image so its build is untouched, on the same Debian base.
FROM debian:13.1-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends aria2 ca-certificates curl tar zstd \
 && rm -rf /var/lib/apt/lists/*
