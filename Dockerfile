FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY server.js scenario.json ./
USER node
ENV PORT=3000
EXPOSE 3000
CMD ["node", "server.js"]
