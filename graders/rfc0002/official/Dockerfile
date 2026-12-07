# This recipe and its context layout come from the verifier revision.
ARG NODE_IMAGE
ARG CELLD_IMAGE
FROM ${CELLD_IMAGE} AS cell-engine
FROM ${NODE_IMAGE} AS candidate
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && mkdir /data && chown node:node /app /data
USER node
COPY --chown=node:node candidate/package.json candidate/pnpm-lock.yaml candidate/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY --chown=node:node candidate/ ./
RUN --network=none pnpm build
CMD ["node", "dist/index.js"]

# Keep the deployment tools out of the candidate build. This image only
# receives project files from it, and writes to the disposable MinIO bucket.
FROM ${NODE_IMAGE} AS deployer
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
COPY --from=candidate /app/src ./src
COPY --from=candidate /app/node_modules ./node_modules
COPY workspace.wrangler.jsonc ./
USER node
ENTRYPOINT ["/usr/local/bin/celld"]
