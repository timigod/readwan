# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS node
FROM rust:1.100-bookworm AS web
COPY --from=node /usr/local/ /usr/local/
RUN rustup target add wasm32-unknown-unknown
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY server server
COPY packages/core packages/core
COPY packages/foliate-fork packages/foliate-fork
COPY web/design-system web/design-system
COPY web/spikes/visual/src web/spikes/visual/src
COPY web/spikes/literary/src web/spikes/literary/src
COPY packages/reader-visual packages/reader-visual
COPY packages/reader-literary packages/reader-literary
COPY packages/cli/pdf.ts packages/cli/pdf.ts
COPY packages/cli/jpeg.ts packages/cli/jpeg.ts
COPY web/app web/app
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/root/.npm \
    npm ci --prefix web/app \
    && npm run build --prefix web/app

FROM rust:1.100-bookworm AS build
# Lower this on a small machine: `--build-arg JOBS=2`.
ARG JOBS=4
# Two systems can be built at once, and one must not pick up the other's program.
ARG TARGETARCH
WORKDIR /src
COPY Cargo.toml Cargo.lock LICENSE-APACHE LICENSE-MIT NOTICE.md ./
COPY server server
# Node only runs the script that collects the crates' licences.
COPY bench/rust/rust-notices.mjs bench/rust/rust-notices.mjs
COPY --from=web /usr/local/bin/node /usr/local/bin/node
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,id=readwan-target-${TARGETARCH},target=/src/target \
    CARGO_BUILD_JOBS=${JOBS} cargo build --release --locked -p readwan-server \
    && install -D -s target/release/readwan /out/usr/local/bin/readwan \
    && install -D -m 644 -t /out/usr/share/doc/readwan LICENSE-APACHE LICENSE-MIT NOTICE.md \
    && node bench/rust/rust-notices.mjs /out/usr/share/doc/readwan/RUST-THIRD-PARTY-NOTICES.txt "$(rustc --print host-tuple)" \
    && mkdir -p /out/data /out/library /out/incoming

# Certificates, the C library and nothing else: no shell, no package manager.
FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /out/usr /usr
COPY --from=web /src/web/app/dist /usr/share/readwan/web
COPY --from=web /src/web/app/dist/assets/THIRD-PARTY-NOTICES.txt /usr/share/doc/readwan/THIRD-PARTY-NOTICES.txt
# Owned by the image's own user, so new volumes are writable without root.
COPY --from=build --chown=65532:65532 /out/data /data
COPY --from=build --chown=65532:65532 /out/library /library
COPY --from=build --chown=65532:65532 /out/incoming /incoming
# A visitor never looks local from inside a container. Set READWAN_PASSWORD, or use friends mode
# with READWAN_MODE=friends and READWAN_PUBLIC_URL.
ENV READWAN_BIND=0.0.0.0:8080 \
    READWAN_DATA_DIR=/data \
    READWAN_LIBRARY_DIR=/library \
    READWAN_INCOMING_DIR=/incoming \
    READWAN_WEB_DIR=/usr/share/readwan/web
USER 65532:65532
VOLUME ["/data", "/library", "/incoming"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["/usr/local/bin/readwan", "healthcheck"]
ENTRYPOINT ["/usr/local/bin/readwan"]
CMD ["serve"]
