# The computer: one image with the supervisor, gVisor and the system folder of the
# box. Build it from the repository's root:
#   docker buildx build -f services/computer/deploy/Dockerfile -t phala-computer:test .
FROM rust:1.98.1-trixie@sha256:a8a5f0a1e5fe7dfe1d352591e4a1c7dd2c08fd70475cae872cf3458ba0df0546 AS build
WORKDIR /src/services/computer
COPY services/computer .
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/target \
    cargo build --jobs 4 --release --locked --target-dir /target \
    && cp /target/release/phala-computer /phala-computer

FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS gvisor
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl zstd
WORKDIR /opt/gvisor
RUN curl -fsS --retry 3 -o /gvisor.tar.zstd \
      https://storage.googleapis.com/gvisor/releases/release/20261230.0/x86_64/gvisor.tar.zstd \
    && echo "6f463958aa5e810876abd5e5d0bcf36e4dbfd3b9777e69c2680ce2d8e025ae90568612e07b5b901ad4fe1a72898c43023fc651ec1e050bde0bac2aefccaad9bf  /gvisor.tar.zstd" | sha512sum -c \
    && tar --zstd -xf /gvisor.tar.zstd

# What the commands of the owner find.
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS box
# The whole filesystem ships in the release. Freeze the signed package indexes
# and omit installation logs, host caches and generated Python bytecode.
RUN sed -i -e 's|deb.debian.org/debian|snapshot.debian.org/archive/debian|g' \
           -e '/^URIs:/s|$|/20261230T000000Z|' /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::Check-Valid-Until=false -o Acquire::Retries=3 update \
    && apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
      file git jq nodejs pandoc poppler-utils unzip zip \
      python3 python3-docx python3-matplotlib python3-openpyxl python3-pandas \
      python3-pypdf python3-reportlab \
    && rm -rf /var/lib/apt/lists/* /var/log/* /var/cache/ldconfig/* /var/cache/fontconfig/* \
    && find /usr -name __pycache__ -type d -prune -exec rm -rf {} + \
    && mkdir /workspace \
    && useradd --uid 1000 --home-dir /tmp --no-create-home user \
    && chage --lastday 20000 user \
    && rm -f /etc/shadow-

FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS computer
COPY --from=gvisor /opt/gvisor /opt/gvisor
# A plain folder: the box needs no Docker.
COPY --from=box / /opt/box
RUN mkdir -p /workspace

FROM computer
COPY --from=build /phala-computer /usr/bin/phala-computer
ENTRYPOINT ["/usr/bin/phala-computer"]
