FROM map-drill:base
COPY lab.py lab.html probe.py /drill/
ARG PULL
RUN echo "$PULL" > /drill/pull
LABEL org.opencontainers.image.source="https://github.com/inernoro/prd_agent"
ENTRYPOINT ["python", "-u", "/drill/lab.py"]
