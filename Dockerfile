# Swift — instead of installing the ~1GB+ official Swift toolchain ourselves (which would
# risk blowing out build time/size on the free Render plan), we borrow the already-built
# `swift-format` binary from a small, prebuilt community image. That image has no shell of
# its own (confirmed: "/bin/sh: no such file or directory"), so we can't `find` inside it
# directly — instead we copy its whole filesystem into a tiny Alpine stage that *does* have
# a shell, locate the binary there, and only that one file crosses into our final image below.
FROM mtgto/swift-format:6.2 AS swiftformat-src

FROM alpine:3.20 AS swiftformat-finder
COPY --from=swiftformat-src / /rootfs
RUN find /rootfs -maxdepth 8 -iname 'swift-format' -type f 2>/dev/null | head -n 1 > /tmp/swiftformat-path \
    && test -s /tmp/swiftformat-path \
    && cp "$(cat /tmp/swiftformat-path)" /swift-format-bin \
    && chmod +x /swift-format-bin \
    && echo "--- DEBUG: swift-format found at $(cat /tmp/swiftformat-path) ---"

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

# .NET SDK, just so we can install CSharpier (a per-file C# formatter — no .csproj needed,
# unlike `dotnet format`). This is the heaviest tool here; if it ever makes the build too slow
# or too big for the free plan, this whole block plus the csharpier LINTERS entry can come out.
ENV DOTNET_ROOT=/usr/share/dotnet \
    PATH="${PATH}:/usr/share/dotnet:/usr/share/dotnet/tools" \
    DOTNET_NOLOGO=true \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1
RUN curl -sSL https://dot.net/v1/dotnet-install.sh -o /tmp/dotnet-install.sh \
    && chmod +x /tmp/dotnet-install.sh \
    && /tmp/dotnet-install.sh --channel 8.0 --install-dir /usr/share/dotnet \
    && rm /tmp/dotnet-install.sh \
    && /usr/share/dotnet/dotnet tool install csharpier --version 0.30.3 --tool-path /usr/share/dotnet/tools

# Swift: copy over just the single swift-format binary found in the stage above.
COPY --from=swiftformat-finder /swift-format-bin /usr/local/bin/swift-format
RUN chmod +x /usr/local/bin/swift-format

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .

ENV PORT=3000
EXPOSE 3000
CMD ["npm", "start"]
