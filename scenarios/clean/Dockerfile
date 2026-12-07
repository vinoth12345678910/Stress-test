FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY server.js panel.html scenario.json ./
RUN mkdir -p /app/state && chown node:node /app/state
USER node
ENV PORT=3000
EXPOSE 3000
CMD ["node", "--max-old-space-size=128", "server.js"]
