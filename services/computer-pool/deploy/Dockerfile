# The program that makes and removes the computers, as one static program. Build it
# from the repository's root:
#   docker buildx build -f services/computer-pool/deploy/Dockerfile -t phala-computer-pool:test .
FROM rust:1.98.1-alpine@sha256:7cc1c22d77d9432f7fe012a70e6d3e555af54c2a6832700ed7d553f1769ae89f AS build
RUN apk add --no-cache ca-certificates-bundle cmake make musl-dev perl
COPY services/chat/src/database.rs /src/chat/src/
COPY services/computer-pool /src/computer-pool
WORKDIR /src/computer-pool
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/target \
    cargo build --release --locked --target-dir /target \
    && cp /target/release/phala-computer-pool /phala-computer-pool

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /phala-computer-pool /phala-computer-pool
USER 1000
ENTRYPOINT ["/phala-computer-pool"]
