# Security

Please report problems privately through [a security advisory](https://github.com/pallavigowdaawork-prog/pileup/security/advisories/new), not in a public issue.

The app has no login and `docker compose` binds it to 127.0.0.1. Do not put it on a public address. It drops and rebuilds its practice databases on every run, so point `DB_URL` only at the Postgres that comes with it.

Only the latest version on `main` is supported.
