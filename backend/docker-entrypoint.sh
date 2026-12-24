#!/bin/sh
# Container start: apply pending migrations, then run the app in this process
# (exec) so Docker's SIGTERM reaches Node and the app can shut down cleanly.
set -eu

# Set RUN_MIGRATIONS=false when the schema is managed some other way.
# Concurrent runs are safe: Prisma takes a database lock while it migrates.
if [ "${RUN_MIGRATIONS:-true}" = "true" ]; then
  echo "[entrypoint] applying database migrations"
  node_modules/.bin/prisma migrate deploy
fi

echo "[entrypoint] starting the app (PROCESS_ROLE=${PROCESS_ROLE:-all})"
exec node dist/main.js
