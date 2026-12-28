# Node (for the Probot app itself) + the extra language tools autofix-bot needs to
# auto-fix files with. Adding a new language later = adding one more apt-get/pip line here.
FROM node:18-slim

# Stops `ruby-full` (which pulls in tzdata) from hanging the build asking for a timezone.
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential \
        git \
        golang-go \
        python3 \
        python3-pip \
        ruby-full \
    && pip3 install --break-system-packages black \
    && gem install rubocop --no-document \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .

ENV PORT=3000
EXPOSE 3000
CMD ["npm", "start"]
