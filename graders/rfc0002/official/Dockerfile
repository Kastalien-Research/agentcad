# This recipe and its context layout come from the verifier revision.
ARG NODE_IMAGE
ARG CELLD_IMAGE
FROM ${CELLD_IMAGE} AS cell-engine
FROM ${NODE_IMAGE} AS pnpm-base
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && mkdir /data && chown node:node /app /data
USER node
FROM pnpm-base AS original
COPY --chown=node:node candidate/package.json candidate/pnpm-lock.yaml candidate/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY --chown=node:node candidate/ ./
FROM original AS candidate
RUN --network=none pnpm build
CMD ["node", "dist/index.js"]

FROM pnpm-base AS reference
COPY --chown=node:node reference/package.json reference/pnpm-lock.yaml reference/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY reference/ ./

# Keep the trusted engine and bundler out of the candidate build. The three
# read-only sets of mounts match the production celld canary's project layout.
FROM ${NODE_IMAGE} AS oracle-tools
ARG TARGETARCH
RUN set -eu; case "$TARGETARCH" in \
    arm64) arch=arm64; sum='8bwX7a8FghIgrupcxb4aUmYDLp8pX06rGh5HqDT7bB+8Rdells6mHvrFHHW2JAOPZUbnjUpKTLg6ECyzvas2AQ==' ;; \
    amd64) arch=x64; sum='uqZMTLr/zR/ed4jIGnwSLkaHmPjOjJvnm6TVVitAa08SLS9Z0VM8wIRx7gWbJB5/J54YuIMInDquWyYvQLZkgw==' ;; \
    *) exit 1 ;; esac; \
    archive="$(npm pack "@esbuild/linux-${arch}@0.25.12" --silent)"; \
    node -e "if(require('crypto').createHash('sha512').update(require('fs').readFileSync(process.argv[1])).digest('base64')!==process.argv[2])process.exit(1)" "$archive" "$sum"; \
    tar -xzf "$archive" package/bin/esbuild; install -m755 package/bin/esbuild /usr/local/bin/esbuild; rm -rf package "$archive"
COPY --from=cell-engine /usr/local/bin/celld /usr/local/bin/celld
WORKDIR /project
COPY oracle/ /oracle/
COPY reference/celld.workspace.wrangler.jsonc /oracle/approved.wrangler.jsonc
RUN chmod 755 /oracle/capture-esbuild.mjs /oracle/deploy-bundle.sh
RUN --mount=from=reference,source=/app/node_modules,target=/deps cp /deps/typescript/lib/typescript.js /oracle/typescript.cjs
FROM oracle-tools AS reference-worker
RUN --network=none \
    --mount=from=reference,source=/app/src/celld,target=/project/src/celld \
    --mount=from=reference,source=/app/node_modules,target=/project/node_modules \
    --mount=from=reference,source=/app/celld.workspace.wrangler.jsonc,target=/project/workspace.wrangler.jsonc \
    node /oracle/verify-worker.mjs capture
FROM oracle-tools AS original-worker
RUN --network=none \
    --mount=from=original,source=/app/src/celld,target=/project/src/celld \
    --mount=from=original,source=/app/node_modules,target=/project/node_modules \
    --mount=from=original,source=/app/celld.workspace.wrangler.jsonc,target=/project/workspace.wrangler.jsonc \
    node /oracle/verify-worker.mjs capture
FROM oracle-tools AS built-worker
RUN --network=none \
    --mount=from=candidate,source=/app/src/celld,target=/project/src/celld \
    --mount=from=candidate,source=/app/node_modules,target=/project/node_modules \
    --mount=from=candidate,source=/app/celld.workspace.wrangler.jsonc,target=/project/workspace.wrangler.jsonc \
    node /oracle/verify-worker.mjs capture
FROM oracle-tools AS deployer
COPY --from=reference-worker /oracle/captured.js /oracle/reference.js
COPY --from=original-worker /oracle/captured.js /oracle/original.js
COPY --from=built-worker /oracle/captured.js /oracle/worker.js
COPY --from=built-worker /oracle/deployment.jsonc /project/workspace.wrangler.jsonc
RUN --network=none node /oracle/verify-worker.mjs verify
ENV CELLD_ESBUILD=/oracle/deploy-bundle.sh
USER node
ENTRYPOINT ["/usr/local/bin/celld"]
