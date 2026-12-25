# pileup

A migration that takes milliseconds can stall an application for seconds. `alter table ... add column` needs the table to itself; if a long report is reading it, the migration waits, and every request that arrives after it waits behind the migration. pileup rehearses that and three other migrations on a practice database while traffic flows, and shows live which requests are stuck, behind what, and for how long.

Command-line tools that rehearse a migration under load already exist, [imrkale1/pg-rehearse](https://github.com/imrkale1/pg-rehearse) and [Bishu00102/migration-rehearsal](https://github.com/Bishu00102/migration-rehearsal). pileup is about the picture.

**[Watch recorded runs](https://pallavigowdaawork-prog.github.io/pileup/)**, no setup: each is one real run, played from its log. To send your own traffic and step in while it is stuck, run it yourself.

> **Status, 25 Dec 2026: early version.** The four planned scenarios work: live, played back, and two runs side by side. Two independent tests are done and their findings fixed. Next: fresh figures from an idle machine.

![The same traffic twice. Without lock_timeout the road fills behind the barrier and a queue builds; with it, the barrier drops briefly six times and traffic keeps moving](docs/side-by-side.png)

![The road in the middle of a pile-up: a barrier half down, forty lanes of stuck requests behind it and a growing queue](docs/mid-pileup.png)

## Run it

Needs Docker. From this folder:

```
docker compose up -d --build     # Postgres on 127.0.0.1:5436, the screen on http://127.0.0.1:8106
docker compose down -v           # stop and delete the practice database
```

The first visit starts a run by itself; the very first one also builds the 500,000-row practice table. Time runs left to right, one lane per connection. Cancel the report or the migration while they run, and point at anything slow to see what held it (with a road focused, arrow keys step through the slow requests).

| Migration | Plain | The other way |
|---|---|---|
| Add a column | `alter table ... add column` | the same, with `lock_timeout` and retries |
| Create an index | `create index` | `create index concurrently` |
| Set `NOT NULL` | `set not null` | add a check `not valid`, validate it, set not null, drop it; with `lock_timeout` and retries |
| Change a column's type | `alter column ... type bigint` | none: the whole table is rewritten under the lock |

After a run of both, "Run it again" sends the same traffic with the other way and puts the two side by side on one clock. A finished run can be played again or scrubbed, and the address keeps the runs, the moment and the traced request.

The report is slowed on purpose. It is `select count(*), sum(amount_paise), (select pg_sleep(n)) from orders`: it holds the lock a slow report would, but sleeps instead of working, so it does not compete for processor or disk.

Tests need Java 21 and Node 24 or later:

```
docker compose up -d --wait db
sh mvnw test                     # engine, against the compose Postgres, in databases of its own
cd web && npm ci && npm test     # the picture, the sentences, playback and comparison, from hand-written logs
```

The public page is the same screen built with `npm run build:recorded`: it reads the logs in `web/recordings` instead of the server. With the app running, `node record.ts` records them again; it refuses a run that something else disturbed.

Run the engine tests with the app idle or stopped: they time things too.

## How it works

Each run restores the practice database from a template (dropping it `with (force)`, so a cancelled or crashed run leaves nothing behind). Arrival times are fixed by a seed before the run starts, and latency counts from the moment a request was due, so a stall cannot slow the traffic that measures it. Four in five requests read a row by key, one in five updates one. They share a first come, first served pool; the report and the migration have connections of their own. Every 40 ms a sampler reads who is waiting for a lock (`pg_stat_activity`, `pg_blocking_pids()`). Everything goes into one ordered log (`Event.java`). The migrations are SQL and nothing else (`Scenario.java`); the checked `NOT NULL` route is one `do` block that commits between its steps. The screen follows it live, and playback folds the same events again up to the chosen moment, so it needs nothing but the log (`GET /api/runs/{id}/log`). Java 21, Spring Boot 4.2, plain JDBC, Postgres 16; React and a canvas.

## Figures

Five rounds, each running every row once, shown as lowest to highest. Measured with the app and Postgres in Docker on one 16-thread Windows 11 machine: `docker compose up -d --build --wait`, then `cd web && node measure.ts`. No browser was driving the app, but the machine was not idle: its processor was about 23 to 31% busy just before, and 17 to 29% during the last round, the run included. Settings: 400 requests a second (seed 1, 3,261 requests), 40 connections, report of 5 s from 1.0 s, migration at 1.5 s; `lock_timeout` 100 ms with 6 retries 1 s apart. "Migration" is the time from its first try to its end.

| Run | Over 500 ms | Slowest | p99 | Migration |
|---|---|---|---|---|
| Report only | 0 | 9 to 40 ms | 3.6 to 5.3 ms | |
| Add a column, alone | 0 | 10 to 31 ms | 3.5 to 3.8 ms | 2 to 4 ms |
| Add a column, with report | 1,684 to 1,689 | 4.5 to 4.6 s | 4.5 s | 4.5 to 4.6 s |
| Add a column, with report, `lock_timeout` | 0 | 102 to 104 ms | 88 ms | 5.5 s |
| Create an index, alone | 0 | 212 to 244 ms | 4.1 to 7.3 ms | 231 to 262 ms |
| Create an index, with report | 0 | 232 to 242 ms | 4.4 to 8.3 ms | 251 to 261 ms |
| Create an index `concurrently`, with report | 0 | 9 to 15 ms | 3.4 to 4.0 ms | 4.5 s |
| Set `NOT NULL`, alone | 0 | 66 to 79 ms | 4.2 to 7.7 ms | 67 to 80 ms |
| Set `NOT NULL`, with report | 1,699 to 1,713 | 4.6 s | 4.5 s | 4.6 s |
| Set `NOT NULL` through a check, with report, `lock_timeout` | 0 | 103 to 106 ms | 86 to 87 ms | 5.6 s |
| The same check route, `lock_timeout` 10 s | 1,681 to 1,685 | 4.5 s | 4.5 s | 4.6 s |
| Change a column's type, alone | 91 to 140 | 711 to 818 ms | 630 to 737 ms | 728 to 836 ms |
| Change a column's type, with report | 1,979 to 2,021 | 5.3 to 5.4 s | 5.2 to 5.3 s | 5.3 to 5.4 s |
| Report only, sampler off | 0 | 9 to 27 ms | 3.5 to 4.0 ms | |
| Add a column, with report, sampler off | 1,682 to 1,688 | 4.5 to 4.6 s | 4.5 s | 4.5 to 4.6 s |

The report-only run was measured once per round, on the add-column setup, and stands for all four migrations.

Runs of "add a column, with report" watched in a browser on the same machine counted 1,681 to 1,746 slow requests, a wider spread than the table's.

Every request in all 75 runs completed. What the table says:

- A plain index build hardly hurts on this table: updates wait while it is built, none for half a second. `concurrently` removes even that, and takes as long as the report, because it waits for it.
- Adding the check does not by itself stop the pile-up: with a `lock_timeout` longer than the report, the checked route stalls about as many requests as the plain one, because adding the constraint needs the whole table too. It is the timeout that does it.
- The type change hurts on its own. How many requests cross half a second varies a lot, because the rewrite holds the lock for not much longer than that.
- The sampler costs nothing visible: its query takes about 0.5 ms (worst seen 8 ms) and the rows with it off match the rows with it on.

The screen never leads with a median or an average: about half of all requests can be fine while the other half wait seconds.

## Known limits

- Four fixed migrations on one table of 500,000 rows. Autovacuum is off on it, so that no vacuum gets in the migration's way; a real table would have it on. How long an index build, a check or a rewrite takes depends on the table and the machine.
- Two runs are compared only if both ran to the end, nobody stepped in, and they were sent the same requests. Each side is one run, not an average; if the server holds several runs with the same settings, the spread of their slow counts is shown.
- The page names a cause only if it saw it. A request counts against the migration for the time a lock sample saw it waiting behind the migration, and for the time it queued for a connection while at least half of the connections were held that way, until the queue had drained; it is counted if that time alone is over half a second, or is most of what the request took. Other slow requests are counted apart: the page names a session from outside the run if it saw them wait behind one, a silence of the app or the database if the lock samples stopped, and otherwise says the cause is unknown. It cannot tell the app stopping from the database stopping, and a disturbance shorter than 250 ms is not noticed. An occasional update takes some tens of milliseconds with no lock in sight; tracing it says that no lock explains it.
- For `create index concurrently` the screen draws the wait it saw for other transactions; it does not show the phases of the build.
- Locks are read every 40 ms. A shorter wait is usually not seen; hatching starts where a wait was first seen; "a migration that ran for under N ms" is an upper bound: the time of its last try less the waits the samples saw.
- Requests are far shorter than a pixel, so they are drawn with a minimum width (the legend says what it is).
- One run at a time. The last 20 are kept, in memory, until the server restarts. Rate, pool size and seed can be set through `POST /api/runs` but not on the screen.
- No login: it is bound to 127.0.0.1 and runs only its own statements.
- Fonts: Overpass and Overpass Mono, SIL Open Font License (`web/src/fonts/OFL.txt`).
