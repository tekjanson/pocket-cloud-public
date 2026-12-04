FROM debian:bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ser2net ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY ser2net.yaml /etc/ser2net.yaml
EXPOSE 6638
CMD ["ser2net", "-n", "-c", "/etc/ser2net.yaml"]
