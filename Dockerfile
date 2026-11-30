FROM node:24-alpine

# Fuseau horaire : la date du jour est calculée à l'heure de Paris
RUN apk add --no-cache tzdata
ENV TZ=Europe/Paris \
    NODE_ENV=production \
    PRIZES_FILENAME=prizes.json \
    REGISTRATIONS_FILENAME=data/registrations.db

WORKDIR /app/backend

# Dépendances (couche mise en cache tant que package*.json ne change pas)
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Code du serveur et données
COPY backend/server.js backend/prizes.json ./

# Dossier de la base des inscriptions, accessible en écriture par node (monté en volume)
RUN mkdir -p data && chown node:node data

# Frontend servi par Express depuis ../frontend
COPY frontend/ /app/frontend/

# Exécution sans les droits root
USER node

EXPOSE 8080

CMD ["node", "server.js"]
