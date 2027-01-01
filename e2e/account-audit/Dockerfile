# Synthetic preview only. Both MAP artifacts must be the branch images at this commit.
ARG REVISION
FROM ghcr.io/inernoro/prd_agent/prdagent-admin:sha-${REVISION} AS web
FROM ghcr.io/inernoro/prd_agent/prdagent-server:sha-${REVISION} AS api
FROM mongo:8.0-noble AS database

FROM python:3.12-slim-bookworm AS records
RUN pip install --no-cache-dir boto3==1.40.38
COPY --chmod=755 e2e/account-audit/storage/minio /usr/bin/minio
COPY e2e/account-audit/storage/LICENSE /usr/share/doc/minio/LICENSE
LABEL org.opencontainers.image.description="Testing only. MinIO source: https://github.com/minio/minio/tree/RELEASE.2025-10-15T17-29-55Z"
COPY scripts/map_account_ledger.py e2e/account-audit/records.py e2e/account-audit/runtime.py /drill/
ARG REVISION
LABEL org.opencontainers.image.revision=${REVISION}
ENTRYPOINT ["python", "-u", "/drill/records.py"]

FROM mcr.microsoft.com/playwright/python:v1.51.0-noble AS journey
RUN apt-get update && apt-get install -y --no-install-recommends redis-server nginx-light fonts-noto-cjk libcurl4t64 libicu74 && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir playwright==1.51.0 pymongo==4.12.1 cryptography==44.0.3
COPY --from=database /usr/bin/mongod /usr/bin/mongodump /usr/bin/mongorestore /usr/bin/
COPY --from=api /usr/share/dotnet/ /usr/share/dotnet/
COPY --from=api /app/ /drill/map/
COPY --from=web /app/dist/ /usr/share/nginx/html/
COPY e2e/performance/nginx.conf /etc/nginx/nginx.conf
RUN sed -i -e 's/listen 80;/listen 127.0.0.1:8081;/' -e 's/http:\/\/api:8080/http:\/\/127.0.0.1:8080/g' /etc/nginx/nginx.conf
COPY e2e/account-audit/runtime.py e2e/account-audit/journey.py e2e/account-audit/replica.py /drill/
ARG REVISION
RUN echo "${REVISION}" > /drill/commit
LABEL org.opencontainers.image.revision=${REVISION}
ENTRYPOINT ["python", "-u", "/drill/journey.py"]

# No CDS connection, inherited cloud credential or host volume is used by the drill.
FROM journey AS site
RUN pip install --no-cache-dir boto3==1.40.38
COPY --from=records /usr/bin/minio /usr/bin/minio
COPY --from=records /usr/share/doc/minio/LICENSE /usr/share/doc/minio/LICENSE
COPY --from=records /drill/map_account_ledger.py /drill/records.py /drill/
COPY e2e/account-audit/containers.py e2e/account-audit/offsite.py e2e/account-audit/custody.py /drill/
ENTRYPOINT ["python", "-u", "/drill/offsite.py"]
