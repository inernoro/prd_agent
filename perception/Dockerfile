# Build from this directory. The worker does not depend on a CDS build, container or database.
FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PERCEPTION_STATE_DIR=/var/lib/perception
WORKDIR /app
COPY preview.py admission.py __init__.py __main__.py analysis.py ledger.py healing.py receipts.py sources.py literary.py literary_api.py literary_audit.py control.py duty.py changes.py acceptance.py record_boot.py ./perception/
RUN chmod 0555 /app/perception && chmod 0444 /app/perception/*.py \
    && install -d -m 0700 -o 10001 -g 10001 /var/lib/perception
USER 10001:10001
# Mount a persistent, private directory here. Only its view/ subdirectory is shared read-only with CDS.
VOLUME ["/var/lib/perception"]
# A fresh report about a failed source still means that the worker is running.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=2 CMD ["python3", "-m", "perception", "heartbeat"]
ENTRYPOINT ["python3", "-m", "perception"]
CMD ["watch", "--diagnose"]
