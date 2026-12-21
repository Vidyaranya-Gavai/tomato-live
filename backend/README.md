# Tomato Live: backend

This folder holds the NestJS application. Setup, configuration, test logins, the API
overview, feature status and the AI usage log are in the [repository README](../README.md).

Common commands, run from this folder:

```bash
npm install            # also generates the Prisma client
cp .env.example .env   # then edit the values
npm run db:migrate:deploy
npm run start:dev      # http://localhost:3000, docs at /docs
npm test               # unit tests
npm run test:e2e       # end-to-end tests (needs PostgreSQL and Redis)
```
