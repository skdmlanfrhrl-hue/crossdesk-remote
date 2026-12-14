FROM node:22-alpine

WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

ENV NODE_ENV=production
ENV BIND_HOST=0.0.0.0
EXPOSE 8787

CMD ["node", "dist/server.js"]
