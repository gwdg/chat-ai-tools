# Example MCP server for Outlook/Exchange calendars over EWS.
#
#   make          start the HTTP server (asks for the Exchange password)
#   make stdio    start the stdio server (asks for the Exchange password)
#   make test     run the test suite
#
# The example config points at GWDG's EWS endpoint. It contains the username
# but no password, so the server asks for it on the terminal at startup.

SHELL := /bin/bash
NODE ?= node
CONFIG ?= secrets/outlook-calendar.json
EXAMPLE_CONFIG := secrets/outlook-calendar.example.json
PORT ?= 8768
PASSWORD ?= $(OUTLOOK_CALENDAR_PASSWORD)

ifneq ($(strip $(PASSWORD)),)
export OUTLOOK_CALENDAR_PASSWORD = $(PASSWORD)
endif

.DEFAULT_GOAL := run
.PHONY: all run stdio install config test clean

all: run

install:
	@npm install --no-audit --no-fund

config:
	@mkdir -p secrets
	@test -f "$(CONFIG)" || cp "$(EXAMPLE_CONFIG)" "$(CONFIG)"
	@echo "Config ready: $(CONFIG)"

run: install config
	@OUTLOOK_CALENDAR_HTTP_PORT='$(PORT)' \
		$(NODE) server.mjs --http --config "$(CONFIG)"

stdio: install config
	@$(NODE) server.mjs --config "$(CONFIG)"

test: install
	npm test

clean:
	rm -rf node_modules .outlook-calendar-mcp.pid
