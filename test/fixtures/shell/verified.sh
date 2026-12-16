#!/bin/bash
curl -fsSL https://example.com/tool.tar.gz -o tool.tar.gz
echo "abc  tool.tar.gz" | sha256sum -c -
tar xzf tool.tar.gz
