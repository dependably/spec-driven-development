# Ingest is a Python job, but the spec format is not its to define: the
# frontmatter rules, the H2 chunk boundary and the character cap live in the
# `@dependably/sdd` CLI, and this image shells out to `sdd parse` rather than
# parsing markdown itself (plan §3). So the image needs Node alongside Python.

# --- stage 1: the CLI --------------------------------------------------------
FROM node:22-bookworm-slim AS sdd

# Pinned deliberately. A floating version would let the format rules — and with
# them the chunk boundaries the live index was built on — change under a running
# index, with nothing in this repo recording that it happened.
ARG SDD_VERSION=0.6.0

# INTERIM — the CLI comes from this repo's own build output, handed in as the
# `sdd-dist` build context (see `additional_contexts` in docker-compose.yml),
# so the image is only as pinned as whatever `npm run build` last produced.
# That is why this is marked interim rather than left to look like a real
# install: ARG SDD_VERSION above names a version this stage does not actually
# fetch.
#
# The package IS published now, so the blocker is no longer availability — it is
# credentials. @dependably/sdd lives on the private feed, and this build has
# none: no .npmrc, no build secret, nothing in either compose build stanza but
# `additional_contexts`. Collapsing the stage to
#
#     RUN npm install -g @dependably/sdd@${SDD_VERSION}
#
# therefore needs a BuildKit secret plumbed through both `ingest` and
# `ingest-scheduler`, which is its own change. Bumping the ARG keeps the pin
# honest meanwhile.
COPY --from=sdd-dist . /opt/sdd/dist/
RUN printf '{"name":"sdd-interim","version":"%s","private":true,"type":"module",' \
      "${SDD_VERSION}" > /opt/sdd/package.json \
 && printf '"dependencies":{"yaml":"2.9.0"}}' >> /opt/sdd/package.json \
 && npm --prefix /opt/sdd install --omit=dev --no-audit --no-fund \
 && chmod +x /opt/sdd/dist/cli.js

# --- stage 2: the job --------------------------------------------------------
FROM python:3.12-slim

# libstdc++6 is node's, not python's — copying the binary out of the node image
# does not bring its runtime along.
RUN apt-get update && apt-get install -y --no-install-recommends git libstdc++6 \
    && rm -rf /var/lib/apt/lists/*

COPY --from=sdd /usr/local/bin/node /usr/local/bin/node
COPY --from=sdd /opt/sdd /opt/sdd
RUN ln -s /opt/sdd/dist/cli.js /usr/local/bin/sdd && sdd --help > /dev/null

WORKDIR /app
COPY ingest/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY common/ common/
COPY ingest/ingest.py ingest/schedule.py ./

CMD ["python", "ingest.py"]
