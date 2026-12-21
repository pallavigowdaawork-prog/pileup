# Contributing

Issues and pull requests are welcome. For anything larger than a fix, open an issue first.

## Set up

Needs Docker, Java 21 and Node 24 or later.

```
docker compose up -d --wait db
./mvnw verify
cd web && npm ci && npm test
```

## Rules for this project

- Every number on the screen comes from the event log of a run that happened. Nothing is estimated or smoothed.
- Latency counts from the moment a request was due, not from when it was sent.
- The screen names a cause only when the lock samples show it.
- A new scenario needs its two control runs: the report without the migration, and the migration without the report.

## Pull requests

Branch from `main`, keep one change per pull request, and say how you checked it. `main` takes changes only through pull requests with a green `ci` check.
