FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js rdp-proxy.js ssh.js db.js address-book-transfer.js ./
COPY public ./public
RUN chmod -R a+rX /app
ENV PORT=6080
ENV VNSITE_DATA_DIR=/data
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
USER node
EXPOSE 6080
CMD ["node", "server.js"]
