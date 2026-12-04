#!/bin/sh
scripts/build-web.sh && docker compose down && docker compose up --build --force-recreate
