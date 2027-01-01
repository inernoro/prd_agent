FROM map-drill:base
COPY lab.py lab.html probe.py /drill/
COPY investigator.py investigator.html investigator_probe.py /drill/
COPY map-investigate/ /drill/map-investigate/
ARG PULL
ARG LAB_REVISION
ARG MAP_REVISION
RUN test "$(cat /drill/commit)" = "$MAP_REVISION" && echo "$PULL" > /drill/pull && echo "$LAB_REVISION" > /drill/lab-commit
# CDS deploys this harness from the custody branch. The MAP version under test
# remains independently pinned, checked against /api/v and shown in each receipt.
LABEL org.opencontainers.image.source="https://github.com/inernoro/prd_agent"
LABEL org.opencontainers.image.revision=$LAB_REVISION
LABEL org.miduo.map.revision=$MAP_REVISION
ENTRYPOINT ["python", "-u", "/drill/lab.py"]
