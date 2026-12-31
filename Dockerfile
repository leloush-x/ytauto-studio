FROM oven/bun:1
WORKDIR /app
COPY package.json ./
COPY web ./web
COPY public ./public
COPY blood-worker ./blood-worker
COPY start.sh ./
RUN cp blood-worker/ytauto-worker-linux-x64 blood-worker/ytauto-worker && chmod +x blood-worker/ytauto-worker start.sh
ENV YTAUTO_HOST=0.0.0.0 \
    YTAUTO_PORT=10000 \
    YTAUTO_DATA=/data \
    YTAUTO_WORKER=/app/blood-worker/ytauto-worker
EXPOSE 10000
CMD ["bun", "run", "web/server.ts"]
