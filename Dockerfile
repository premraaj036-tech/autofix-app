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
        php-cli \
        php-mbstring \
        php-xml \
        openjdk-17-jre-headless \
        clang-format \
        curl \
        ca-certificates \
    && pip3 install --break-system-packages black \
    && gem install rubocop --no-document \
    && curl -L https://github.com/PHP-CS-Fixer/PHP-CS-Fixer/releases/download/v3.64.0/php-cs-fixer.phar -o /usr/local/bin/php-cs-fixer \
    && chmod +x /usr/local/bin/php-cs-fixer \
    && curl -L https://github.com/google/google-java-format/releases/download/v1.22.0/google-java-format-1.22.0-all-deps.jar -o /usr/local/bin/google-java-format.jar \
    && curl -L https://github.com/pinterest/ktlint/releases/download/1.3.1/ktlint -o /usr/local/bin/ktlint \
    && chmod +x /usr/local/bin/ktlint \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .

ENV PORT=3000
EXPOSE 3000
CMD ["npm", "start"]
