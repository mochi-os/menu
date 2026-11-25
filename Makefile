# Makefile for Mochi apps
# Copyright © 2026 Mochisoft OÜ
# SPDX-License-Identifier: AGPL-3.0-only
# This file is part of Mochi, licensed under the GNU AGPL v3 with the
# Mochi Application Interface Exception - see license.txt and license-exception.md.
#
# Written by claude/scripts/makefiles.py from one template for every app: change
# the template there and rerun it, rather than editing this file.

APP = $(notdir $(CURDIR))
VERSION = $(shell grep -m1 '"version"' app.json | sed 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/')
RELEASE = ../../release
# The sandbox wrapper lives in the umbrella repo, which a standalone checkout
# (CI, a build server holding only the app repos) does not have - fall back to
# plain pnpm there rather than failing on a path outside this repo.
SAFE_PNPM = $(abspath ../../claude/scripts/safe-pnpm.sh)

.PHONY: all clean vendor release deploy install dev i18n-extract test

all: vendor web/dist/index.html

# The shared Starlark library reaches the app as a symlink into lib/starlark.
# The link is committed, so a fresh checkout has it; this recreates it if it
# was removed. The release zip materialises it through zip -r.
vendor:
	mkdir -p lib
	ln -sf ../../../lib/starlark/assets.star lib/assets.star

clean:
	rm -rf web/dist

# Everything the web build reads: the source and public trees, the shared
# library (its build configuration included), the files at the top of web/
# (index.html, package.json, the vite and tsconfig files) and the workspace
# lockfile.
web/dist/index.html: $(shell find web/src web/public ../../lib/web/src -type f 2>/dev/null) $(shell find web -maxdepth 1 -type f 2>/dev/null) $(wildcard ../../pnpm-lock.yaml)
	bash -c 'cd web && if [ -x "$(SAFE_PNPM)" ]; then "$(SAFE_PNPM)" run build; else pnpm run build; fi'

release: vendor web/dist/index.html
	rm -f $(RELEASE)/$(APP)_*.zip
	zip -r $(RELEASE)/$(APP)_$(VERSION).zip app.json *.star lib labels web/dist
	# Tagged by claude/scripts/commit.sh when the version bump is committed:
	# tagging here runs before that commit, so the tag named the one before it.

deploy:
	../../claude/scripts/deploy.sh $(APP)

install:
	bash -c 'cd web && $(SAFE_PNPM) install'

dev:
	bash -c 'cd web && $(SAFE_PNPM) run dev'

i18n-extract:
	bash -c 'cd web && $(SAFE_PNPM) i18n:extract --clean'

# Integration tests, run against the local dev instances: they drive real HTTP
# and the event pipeline, so they need mochi1 running (and mochi2 for the dual
# flows and scripts).
test:
	python3 ../../claude/scripts/p2p-test.py --app $(APP)
