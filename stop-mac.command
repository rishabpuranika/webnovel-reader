#!/bin/sh
# Double-click to stop Webnovel Reader. Your library stays in the data folder.
cd "$(dirname "$0")" || exit 1
docker compose stop && echo "Reader stopped. Double-click start-mac.command to start it again."
