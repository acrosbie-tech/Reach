FROM node:22-bookworm-slim

WORKDIR /app

RUN apt-get update && \
    apt-get install -y --no-install-recommends iputils-ping libcap2-bin && \
    setcap -r /usr/bin/ping && \
    rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./

RUN npm install --omit=dev

COPY --chown=node:node . .

ENV PORT=3000
EXPOSE 3000

USER node

CMD ["node", "server.js"]