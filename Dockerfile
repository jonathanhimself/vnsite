FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js rdp-proxy.js ./
COPY public ./public
ENV PORT=6080
EXPOSE 6080
CMD ["node", "server.js"]
