# The chat service as one static program. Build it from the repository's root:
#   docker buildx build -f services/chat/deploy/Dockerfile \
#     --output type=docker,dest=chat-service.tar -t phala-chat-service:test .
# For a release, build-image.sh gives the same digest everywhere. So all that ends up in the
# image, root certificates and C library included, comes from the base image below, never
# from a package that is newer tomorrow. cmake, make and perl only run during the build.
FROM rust:1.98.1-alpine@sha256:7cc1c22d77d9432f7fe012a70e6d3e555af54c2a6832700ed7d553f1769ae89f AS build
RUN apk add --no-cache cmake make perl
WORKDIR /src
# The verifier takes its version from the desktop workspace.
COPY apps/desktop apps/desktop
COPY services/chat services/chat
WORKDIR /src/services/chat
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/target \
    cargo build --release --locked --bin phala-chat-service --target-dir /target \
    && cp /target/release/phala-chat-service /phala-chat-service

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /phala-chat-service /phala-chat-service
ENTRYPOINT ["/phala-chat-service"]
