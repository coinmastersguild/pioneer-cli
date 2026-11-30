# Thin wrappers so tests/typecheck run through `make` (house rule: no direct npm/bun invocations).
# Usage: make test                       # whole coding-agent suite
#        make test FILE=test/foo.test.ts # one file (path relative to packages/coding-agent)
#        make typecheck
.PHONY: help test typecheck

help:
	@echo "make test [FILE=test/x.test.ts]  run coding-agent vitest suite"
	@echo "make typecheck                   tsc --noEmit across the workspace"

test:
	cd packages/coding-agent && npx vitest --run $(FILE)

typecheck:
	npx tsc --noEmit
