# syntax=docker/dockerfile:1

FROM rust:1.100-bookworm AS build
# Lower this on a small machine: `--build-arg JOBS=2`.
ARG JOBS=4
WORKDIR /src
COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    CARGO_BUILD_JOBS=${JOBS} cargo build --release --locked -p readwan-server \
    && install -D -s target/release/readwan /out/usr/local/bin/readwan \
    && install -D -m 644 -t /out/usr/share/doc/readwan LICENSE-APACHE LICENSE-MIT NOTICE.md \
    && mkdir -p /out/data /out/library /out/incoming

# Certificates, the C library and nothing else: no shell, no package manager.
FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /out/usr /usr
# Owned by the image's own user, so new volumes are writable without root.
COPY --from=build --chown=65532:65532 /out/data /data
COPY --from=build --chown=65532:65532 /out/library /library
COPY --from=build --chown=65532:65532 /out/incoming /incoming
# A visitor never looks local from inside a container. Set READWAN_PASSWORD, or use friends mode
# with READWAN_MODE=friends and READWAN_PUBLIC_URL.
ENV READWAN_BIND=0.0.0.0:8080 \
    READWAN_DATA_DIR=/data \
    READWAN_LIBRARY_DIR=/library \
    READWAN_INCOMING_DIR=/incoming
USER 65532:65532
VOLUME ["/data", "/library", "/incoming"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["/usr/local/bin/readwan", "healthcheck"]
ENTRYPOINT ["/usr/local/bin/readwan"]
CMD ["serve"]
