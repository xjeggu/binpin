FROM debian:12

# sha256sum -c
RUN wget -O /tmp/a.tar.gz https://example.com/a.tar.gz \
    && echo "hash  /tmp/a.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/a.tar.gz

# sha512sum -c
RUN curl -fsSL https://example.com/b.tar.gz -o /tmp/b.tar.gz \
    && sha512sum -c /tmp/b.sha512 \
    && tar -xzf /tmp/b.tar.gz

# shasum -a 256 -c
RUN curl -fsSL https://example.com/c.tar.gz -o /tmp/c.tar.gz \
    && shasum -a 256 -c /tmp/c.sha256 \
    && tar -xzf /tmp/c.tar.gz

# gpg --verify
RUN curl -fsSL https://example.com/d.tar.gz -o /tmp/d.tar.gz \
    && gpg --verify /tmp/d.tar.gz.sig /tmp/d.tar.gz \
    && tar -xzf /tmp/d.tar.gz

# cosign verify-blob
RUN curl -fsSL https://example.com/e -o /tmp/e \
    && cosign verify-blob --signature /tmp/e.sig /tmp/e \
    && chmod +x /tmp/e

# ADD --checksum
ADD --checksum=sha256:0123456789abcdef https://example.com/f /usr/local/bin/f
