FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
# SQLite lives on a persistent volume mounted at /data (Railway) or a disk.
ENV AGENTEX_DB=/data/agentex.db
ENV PORT=3000
EXPOSE 3000
CMD ["npm", "start"]
