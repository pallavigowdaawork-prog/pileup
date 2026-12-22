# pileup

A migration that takes milliseconds can stall an application for seconds. `alter table ... add column` needs the table to itself; if a long report is reading it, the migration waits, and every request that arrives after it waits behind the migration. pileup rehearses exactly that on a practice database while traffic flows, and shows live which requests are stuck, behind what, and for how long.

Command-line tools that rehearse a migration under load already exist, [imrkale1/pg-rehearse](https://github.com/imrkale1/pg-rehearse) and [Bishu00102/migration-rehearsal](https://github.com/Bishu00102/migration-rehearsal). pileup is about the picture.

> **Status, 22 Dec 2026: early version.** One of four planned scenarios works: live, played back, and two runs side by side. Next: the other three scenarios, then a static page that plays recorded runs.

![The same traffic twice. Without lock_timeout the road fills behind the barrier and a queue builds; with it, the barrier drops briefly six times and traffic keeps moving](docs/side-by-side.png)

![The road in the middle of a pile-up: a barrier half down, forty lanes of stuck requests behind it and a growing queue](docs/mid-pileup.png)

## Run it

Needs Docker. From this folder:

```
docker compose up -d --build     # Postgres on 127.0.0.1:5436, the screen on http://127.0.0.1:8106
docker compose down -v           # stop and delete the practice database
```

The first visit starts a run by itself; the very first one also builds the 500,000-row practice table. Time runs left to right, one lane per connection. Cancel the report or the migration while they run, and point at anything slow to see what held it (with a road focused, arrow keys step through the slow requests).

After a pile-up, "Run it again with lock_timeout" sends the same traffic once more and puts both runs side by side on one clock. A finished run can be played again or scrubbed, and the address keeps the runs, the moment and the traced request.

The report is slowed on purpose. It is `select count(*), sum(amount_paise), (select pg_sleep(n)) from orders`: it holds the lock a slow report would, but sleeps instead of working, so it does not compete for processor or disk.

Tests need Java 21 and Node 24 or later:

```
docker compose up -d --wait db
sh mvnw test                     # engine, against the compose Postgres, in databases of its own
cd web && npm ci && npm test     # the picture, the sentences, playback and comparison, from hand-written logs
```

Run the engine tests with the app idle or stopped: they time things too.

## How it works

Each run restores the practice database from a template (dropping it `with (force)`, so a cancelled or crashed run leaves nothing behind). Arrival times are fixed by a seed before the run starts, and latency counts from the moment a request was due, so a stall cannot slow the traffic that measures it. Four in five requests read a row by key, one in five updates one. They share a first come, first served pool; the report and the migration have connections of their own. Every 40 ms a sampler reads who is waiting for a lock (`pg_stat_activity`, `pg_blocking_pids()`). Everything goes into one ordered log (`Event.java`). The screen follows it live, and playback folds the same events again up to the chosen moment, so it needs nothing but the log (`GET /api/runs/{id}/log`). Java 21, Spring Boot 4.2, plain JDBC, Postgres 16; React and a canvas.

## Figures

Five runs of each, one after another, shown as lowest to highest. Measured with the app and Postgres in Docker on one 16-thread Windows 11 machine and no browser open: `docker compose up -d --build --wait`, then `cd web && node measure.ts`. They were measured before playback was added; the request, pool and sampler code has not changed since. Settings: 400 requests a second (seed 1), 40 connections, traffic for the report's length plus 3 s, report from 1.0 s, migration at 1.5 s; `lock_timeout` 100 ms with 6 retries 1 s apart.

| Run | Report | Sent | Over 500 ms | Slowest | p99 |
|---|---|---|---|---|---|
| Report only | 3 s | 2,489 | 0 | 3 to 7 ms | 2.1 to 2.3 ms |
| Migration only | 3 s | 2,489 | 0 | 3 to 6 ms | 2.1 to 2.2 ms |
| Both | 3 s | 2,489 | 845 to 854 | 2.5 s | 2.4 to 2.5 s |
| Both, `lock_timeout` | 3 s | 2,489 | 0 | 102 to 103 ms | 80 to 82 ms |
| Report only | 5 s | 3,261 | 0 | 3 to 5 ms | 2.1 ms |
| Migration only | 5 s | 3,261 | 0 | 3 to 6 ms | 2.1 to 2.2 ms |
| Both | 5 s | 3,261 | 1,667 to 1,672 | 4.5 s | 4.4 s |
| Both, `lock_timeout` | 5 s | 3,261 | 0 | 101 to 102 ms | 86 to 87 ms |
| Report only, sampler off | 3 s | 2,489 | 0 | 3 to 5 ms | 2.0 to 2.1 ms |
| Both, sampler off | 3 s | 2,489 | 846 to 852 | 2.5 s | 2.5 s |

Every request in all 50 runs completed. With a 3 s report about a third of requests stall and the median is 1.5 ms, which is why the screen never shows a median or an average. With a 5 s report (the screen's default) about half stall, and the median is then 0.6 s. The sampler costs nothing visible: its query takes about 0.5 ms (worst seen 6 ms) and the rows with it off match the rows with it on. Runs of "Both, 5 s" watched in a browser on the same machine counted 1,686 to 1,749 slow requests.

## Known limits

- One scenario: adding a column behind a long report.
- Two runs are compared only if both ran to the end, nobody stepped in, and they were sent the same requests. Each side is one run, not an average; if the server holds several runs with the same settings, the spread of their slow counts is shown.
- "Made N requests take more than half a second" counts requests a lock sample saw behind the migration, or that queued for a connection while they held all of them. An occasional update takes some tens of milliseconds with no lock in sight; tracing it says that no lock explains it.
- Locks are read every 40 ms. A shorter wait is usually not seen; hatching starts where a wait was first seen; "the migration finished in under N ms" is an upper bound from the last sample that saw it waiting.
- Requests are far shorter than a pixel, so they are drawn with a minimum width (the legend says what it is).
- One run at a time. The last 20 are kept, in memory, until the server restarts. Rate, pool size and seed can be set through `POST /api/runs` but not on the screen.
- No login: it is bound to 127.0.0.1 and runs only its own two statements.
- Fonts: Overpass and Overpass Mono, SIL Open Font License (`web/src/fonts/OFL.txt`).
