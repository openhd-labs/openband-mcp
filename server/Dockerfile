ARG NODE_IMAGE=node:22-alpine
FROM ${NODE_IMAGE}

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY shared ./shared
COPY server ./server

RUN mkdir -p /data && chown -R node:node /app /data

ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    OPENBAND_DATA_DIR=/data

VOLUME ["/data"]
EXPOSE 8787

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz',{headers:{'User-Agent':'OpenBand-Healthcheck/1.0'}}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
