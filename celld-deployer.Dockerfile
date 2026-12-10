# One-shot `celld deploy` image for the WorkspaceCell canary (RFC 0001).
#
# celld deploy shells out to esbuild for Worker bundling; this image carries
# the celld binary from the pinned v0.1.0 image plus the Linux esbuild binary
# at the exact version pinned in package.json (single source of truth). The
# esbuild fetch happens inside the build, so `docker compose up --build` works
# from a clean checkout with no host-side staging step.
#
# Build with the per-arch base selected by scripts/celld-image.sh:
#   docker build -f celld-deployer.Dockerfile \
#     --build-arg CELLD_IMAGE="$(scripts/celld-image.sh)" -t celld-deployer .
ARG CELLD_IMAGE
FROM ${CELLD_IMAGE} AS celld

# Fetch @esbuild/linux-<arch> at the pinned version. pnpm on the host installs
# only the HOST platform binary, so node_modules cannot be reused here.
FROM node:22-bookworm-slim AS esbuild
ARG TARGETARCH
WORKDIR /w
COPY package.json ./
RUN set -eu; \
    version="$(node -p "require('./package.json').devDependencies.esbuild")"; \
    case "${TARGETARCH:-$(uname -m)}" in \
      amd64 | x86_64) arch=x64 ;; \
      arm64 | aarch64) arch=arm64 ;; \
      *) echo "unsupported architecture: ${TARGETARCH:-$(uname -m)}" >&2; exit 1 ;; \
    esac; \
    npm pack "@esbuild/linux-${arch}@${version}" --pack-destination /w >/dev/null; \
    tar xzf "/w/esbuild-linux-${arch}-${version}.tgz" -C /w; \
    install -m 755 /w/package/bin/esbuild /usr/local/bin/esbuild; \
    /usr/local/bin/esbuild --version | grep -qx "${version}"

FROM node:22-bookworm-slim
COPY --from=celld /usr/local/bin/celld /usr/local/bin/celld
COPY --from=esbuild /usr/local/bin/esbuild /usr/local/bin/esbuild
RUN esbuild --version && celld --version
ENTRYPOINT ["/usr/local/bin/celld"]
