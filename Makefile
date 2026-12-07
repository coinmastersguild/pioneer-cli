.PHONY: install models test test-pioneer-tools check mcp-serve

install:
	npm ci

# Regenerate the gitignored provider model data (packages/ai/src/providers/data)
models:
	cd packages/ai && npm run hydrate-model-data

test:
	npm test

# SPEC-059 local Pioneer tools (pioneer mcp serve)
test-pioneer-tools:
	cd packages/coding-agent && npx vitest --run test/pioneer-tools.test.ts

check:
	npm run check

# Run the local Pioneer MCP server from source (what `claude mcp add ... -- pioneer mcp serve` starts)
mcp-serve:
	./pi-test.sh mcp serve
