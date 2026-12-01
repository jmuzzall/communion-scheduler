FROM node:20-slim

# Production mode: plain error pages, cached views, secure cookies and HSTS
ENV NODE_ENV=production

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

RUN mkdir -p data

EXPOSE 3000

# Starts as root only to take ownership of the mounted /app/data volume, then switches to the
# unprivileged "node" user before opening the database (see dropPrivileges in server.js).
CMD ["node", "server.js"]
