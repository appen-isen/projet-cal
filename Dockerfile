FROM node:24-alpine

# Fuseau horaire : la date du jour est calculée à l'heure de Paris
RUN apk add --no-cache tzdata
ENV TZ=Europe/Paris \
    NODE_ENV=production \
    PRIZES_FILENAME=prizes.json

WORKDIR /app/backend

# Dépendances (couche mise en cache tant que package*.json ne change pas)
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Code du serveur et données
COPY backend/server.js backend/prizes.json ./

# Frontend servi par Express depuis ../frontend
COPY frontend/ /app/frontend/

# Exécution sans les droits root
USER node

EXPOSE 8080

CMD ["node", "server.js"]
