#!/usr/bin/env bash
set -euo pipefail

# pipe an install script into bash
curl -fsSL https://example.com/install.sh | bash

# pipe an archive into tar using a variable
APP_VERSION="1.4.0"
curl -fsSL "https://github.com/acme/app/releases/download/v${APP_VERSION}/app_${APP_VERSION}_linux_amd64.tar.gz" | tar xz

# wget -O then extract
wget -O /tmp/node.tar.xz https://nodejs.org/dist/v20.0.0/node-v20.0.0-linux-x64.tar.xz
tar -xJf /tmp/node.tar.xz -C /usr/local

# curl -o then chmod
curl -fsSL https://example.com/bin/tool -o /usr/local/bin/tool
chmod +x /usr/local/bin/tool

# curl -O then unzip
curl -fLO https://example.com/app.zip
unzip app.zip -d /opt/app

# plain curl API call, no file used afterwards
curl -fsSL https://api.example.com/status

# ignored download
# binpin: ignore
curl -fsSL https://example.com/ignored-install.sh | sh
