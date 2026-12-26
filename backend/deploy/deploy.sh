#!/usr/bin/env bash
# Deploy what is on GitHub: the server pulls the branch and rebuilds the production stack.
# Push first, then run from anywhere:   bash backend/deploy/deploy.sh
#
# The server holds a clone of the public repository at $DIR. Its .env lives in
# $DIR/backend/.env, which git ignores, so a pull never touches it.
#
# Port 22 is closed on the server. SSH runs inside an AWS Session Manager tunnel, which needs
# the AWS CLI profile below and the Session Manager plugin on this machine.
set -euo pipefail

INSTANCE="${DEPLOY_INSTANCE:-i-0beb89b99c9d883eb}"
AWS_OPTS="${DEPLOY_AWS_OPTS:---profile tomato --region ap-south-1}"
KEY="${DEPLOY_KEY:-$HOME/.ssh/tomato-live.pem}"
DIR="${DEPLOY_DIR:-/home/ubuntu/tomato-live}"
BRANCH="${DEPLOY_BRANCH:-main}"

ssh -i "$KEY" -o StrictHostKeyChecking=accept-new \
  -o "ProxyCommand=aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p $AWS_OPTS" \
  "ubuntu@$INSTANCE" bash -s -- "$DIR" "$BRANCH" <<'REMOTE'
set -euo pipefail
DIR="$1"; BRANCH="$2"
cd "$DIR"
test -f backend/.env || { echo "missing $DIR/backend/.env (template: backend/deploy/production.env.example)"; exit 1; }

echo "==> pulling $BRANCH"
git fetch --quiet origin "$BRANCH"
git checkout --quiet "$BRANCH"
# Fast-forward only: the server never has commits of its own, so anything else is a mistake.
git merge --ff-only --quiet "origin/$BRANCH"
git log -1 --format='    now at %h %s'

echo "==> building and starting"
cd backend
docker compose -f docker-compose.prod.yml up -d --build --remove-orphans
docker image prune -f >/dev/null
docker compose -f docker-compose.prod.yml ps
REMOTE
