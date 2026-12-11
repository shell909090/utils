WORKER := telegram-events-worker.mjs
TESTS := $(wildcard *.test.mjs)
TOOLS := .quality-tools

.PHONY: test coverage complexity mi

test:
	node --test $(TESTS)

coverage:
	node --test --experimental-test-coverage --test-coverage-include=$(WORKER) \
		--test-coverage-lines=50.000001 --test-coverage-branches=50.000001 \
		--test-coverage-functions=50.000001 $(TESTS)

complexity: $(TOOLS)/.installed
	NODE_PATH=$(TOOLS)/node_modules $(TOOLS)/node_modules/.bin/eslint --no-config-lookup --plugin sonarjs \
		--rule 'complexity: [error, 10]' --rule 'sonarjs/cognitive-complexity: [error, 15]' $(WORKER)

mi: $(TOOLS)/.installed
	NODE_PATH=$(TOOLS)/node_modules node -e "\
		const source = require('node:fs').readFileSync(process.argv[1], 'utf8'); \
		const mi = require('typhonjs-escomplex').analyzeModule(source).maintainability; \
		console.log('MI =', mi, '(minimum 30)'); \
		process.exitCode = Number.isFinite(mi) && mi >= 30 ? 0 : 1;" $(WORKER)

$(TOOLS)/.installed: Makefile
	npm install --prefix $(TOOLS) --no-save --ignore-scripts --no-audit --no-fund \
		eslint@9.39.5 eslint-plugin-sonarjs@3.0.7 typescript@5.9.3 ts-api-utils@2.5.0 typhonjs-escomplex@0.1.0
	touch $@
