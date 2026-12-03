FROM node:20-alpine

WORKDIR /app

# Instalar dependencias del sistema para Baileys
RUN apk add --no-cache \
    python3 \
    make \
    g++ \
    git \
    ffmpeg

# Copiar manifesto primero para aprovechar el layer cache
COPY package*.json ./
RUN npm ci --only=production

# Copiar código fuente
COPY . .

# Crear directorios de datos
RUN mkdir -p .baileys_auth public/media

# Puerto del bot
EXPOSE 8080

# Iniciar bot (Cloud Run usa PORT=8080 por defecto)
ENV PORT=8080
ENV NODE_ENV=production

CMD ["node", "baileys_extractor.js"]
