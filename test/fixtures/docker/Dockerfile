FROM debian:12

ARG VERSION=1.2.3
ARG ARCH=amd64

# multi-line RUN with backslash continuation
RUN apt-get update && \
    curl -fsSL https://example.com/tool_${VERSION}_${ARCH}.tar.gz -o /tmp/tool.tar.gz && \
    tar -xzf /tmp/tool.tar.gz -C /usr/local/bin

# && chain with variable in URL, pipe to tar
RUN curl -fsSL "https://github.com/acme/app/releases/download/v${VERSION}/app_${VERSION}_linux_${ARCH}.tar.gz" \
    | tar -xz -C /usr/local/bin

# wget -O
RUN wget -qO /tmp/tool.tgz https://example.com/tool.tgz && tar xzf /tmp/tool.tgz

# ADD url
ADD https://example.com/bin/tool-linux /usr/local/bin/tool

# already verified with sha256sum
RUN curl -fsSL https://example.com/verified.tar.gz -o /tmp/verified.tar.gz \
    && echo "abc123  /tmp/verified.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/verified.tar.gz

# already verified with ADD --checksum
ADD --checksum=sha256:abcdef https://example.com/bin/other /usr/local/bin/other

# plain curl API call, no file used afterwards
RUN curl -fsSL https://api.example.com/health

# package managers, no downloads
RUN apt-get update && apt-get install -y curl wget \
    && pip install requests \
    && npm install -g some-tool

# ENV variable resolution
ENV TOOL_VERSION=2.0.0
RUN curl -fsSL https://example.com/tool-${TOOL_VERSION}.tar.gz -o /tmp/t.tar.gz && tar xf /tmp/t.tar.gz

# unresolved variable stays in the URL
ARG UNKNOWN_VERSION
RUN curl -fsSL https://example.com/releases/${UNKNOWN_VERSION}/app.tar.gz -o /tmp/app.tar.gz && tar xzf /tmp/app.tar.gz
