VERSION = 2.0.0
BIN_DIR := /usr/local/bin
URL ?= https://example.com/tool-$(VERSION).tar.gz

.PHONY: install
install:
	curl -fsSL $(URL) -o /tmp/tool.tgz
	tar -xzf /tmp/tool.tgz -C $(BIN_DIR)
	curl -fsSL https://example.com/verified.tgz -o /tmp/v.tgz && echo "abc  /tmp/v.tgz" | sha256sum -c -
	curl -fsSL https://example.com/make-install.sh | sh
