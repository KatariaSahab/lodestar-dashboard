# Backend image for the QNAP NAS (docker-compose.yml).
# No IITG VPN here: the NAS reaches its own SFTP service directly, so no
# openfortivpn / apt packages are needed (see Dockerfile for the VPN variant).
FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY server.js archive.js ./

ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server.js"]
