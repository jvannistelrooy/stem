FROM node:26-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
ENV NODE_ENV=production STEM_DATA_DIR=/data
VOLUME /data
EXPOSE 8080
# Starts as root only to make the data volume writable, then continues as the user "node" (see the file).
CMD ["node", "src/container.ts"]
