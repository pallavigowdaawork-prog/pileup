package pileup;

import java.sql.Connection;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import pileup.Event.Job;
import pileup.Event.Outcome;
import pileup.Event.Status;

/** One rehearsal: restore, send the traffic, run the report and the migration, and write it all down. */
public final class Run {

    static final String REPORT_SQL = "select count(*), sum(amount_paise), (select pg_sleep(%d)) from orders";
    private static final String LOCK_NOT_AVAILABLE = "55P03";
    private static final String QUERY_CANCELED = "57014";
    /** This long after the last request was sent, anything still waiting is given up on. */
    private static final int OVERRUN_SECONDS = 60;
    private static final int ABORT_AFTER_SECONDS = 3;

    private final Database database;
    private final Settings settings;
    private final EventLog log = new EventLog();
    private final long number = System.currentTimeMillis();

    private final CountDownLatch stopped = new CountDownLatch(1);
    private final CountDownLatch migrationCancelled = new CountDownLatch(1);
    /** Threads queued for a connection; only these may be interrupted. */
    private final Set<Thread> queued = new HashSet<>();
    private final Set<Statement> inFlight = new HashSet<>();
    private Statement report;
    private Statement migration;
    private final List<Connection> connections = new ArrayList<>();
    /** Set when a stopped run gave up waiting for Postgres and cut its connections. */
    private volatile boolean aborted;
    private final CountDownLatch finished = new CountDownLatch(1);
    private volatile boolean reportActive;
    private volatile boolean migrationActive;
    private volatile String failure;

    public Run(Database database, Settings settings) {
        this.database = database;
        this.settings = settings;
        log.add(t -> new Event.RunStarted(t, number, settings, Settings.MIGRATION_AT_MS, Settings.REPORT_AT_MS,
                REPORT_SQL.formatted(settings.reportSeconds()), settings.migrationSql()));
    }

    public EventLog log() {
        return log;
    }

    public long number() {
        return number;
    }

    /** Blocks until every request that was sent has ended. Failures end up in the log, not in an exception. */
    public void execute() {
        try {
            if (!database.hasTemplate()) {
                log.add(t -> new Event.Preparing(t, "Building the practice table of " + Database.ROWS + " rows (first run only)"));
                database.buildTemplate();
            }
            log.add(t -> new Event.Preparing(t, "Restoring the practice database"));
            database.restore(settings.scenario().setup);
            log.add(t -> new Event.Preparing(t, "Opening " + settings.pool() + " connections"));
            if (!isStopped()) drive();
            Status status = failure != null ? Status.FAILED : isStopped() ? Status.STOPPED : Status.DONE;
            log.add(t -> new Event.RunEnded(t, status, failure));
        } catch (SQLException | RuntimeException e) {
            log.add(t -> new Event.RunEnded(t, Status.FAILED, e.getMessage()));
        } catch (InterruptedException e) {
            log.add(t -> new Event.RunEnded(t, Status.STOPPED, "interrupted"));
            Thread.currentThread().interrupt();
        } finally {
            finished.countDown();
        }
    }

    private void drive() throws SQLException, InterruptedException {
        try (Pool pool = new Pool(database, settings.pool());
             Connection reportConnection = database.connect();
             Connection migrationConnection = database.connect();
             Connection samplerConnection = database.connect()) {
            var sampler = new Sampler(samplerConnection, pool,
                    Map.of(Pool.pid(reportConnection), "report", Pool.pid(migrationConnection), "migration"));
            synchronized (this) {
                report = reportConnection.createStatement();
                migration = migrationConnection.createStatement();
                pool.lanes.forEach(lane -> connections.add(lane.connection));
                connections.addAll(List.of(reportConnection, migrationConnection, samplerConnection));
            }
            var requests = Traffic.plan(settings.seed(), settings.rate(), settings.trafficSeconds());
            var trafficOver = new CountDownLatch(1);
            log.startClock();
            log.add(Event.TrafficStarted::new);

            Thread sampling = Thread.ofPlatform().start(() -> {
                if (settings.sampling()) sampleUntil(trafficOver, sampler);
            });
            Thread reporting = Thread.ofVirtual().start(this::runReport);
            Thread migrating = Thread.ofVirtual().start(this::runMigration);
            ExecutorService senders = Executors.newVirtualThreadPerTaskExecutor();
            for (var request : requests) {
                sleepUntil(request.due());
                if (isStopped()) break;
                long sent = log.now();
                log.add(t -> new Event.Due(request.due(), request.id(), request.write(), request.row(), sent));
                senders.execute(() -> send(pool, request));
            }
            senders.shutdown();
            if (!senders.awaitTermination(OVERRUN_SECONDS, TimeUnit.SECONDS)) {
                failure = "Requests were still waiting " + OVERRUN_SECONDS + " s after the traffic ended, so the run was stopped";
                stop();
                senders.close();
            }
            reporting.join();
            migrating.join();
            trafficOver.countDown();
            sampling.join();
        }
    }

    private void send(Pool pool, Traffic.Request request) {
        Outcome outcome = Outcome.FAILED;
        String error = null;
        Pool.Lane lane = null;
        try {
            lane = acquire(pool);
            if (lane == null) {
                outcome = Outcome.CANCELLED;
                return;
            }
            int number = lane.number;
            lane.holder = request.id();
            log.add(t -> new Event.Started(t, request.id(), number));
            var statement = request.write() ? lane.write : lane.read;
            synchronized (this) {
                inFlight.add(statement);
            }
            try {
                lane.run(request.write(), request.row());
                outcome = Outcome.COMPLETED;
            } finally {
                synchronized (this) {
                    inFlight.remove(statement);
                }
            }
        } catch (SQLException e) {
            if (aborted || isStopped() && QUERY_CANCELED.equals(e.getSQLState())) outcome = Outcome.CANCELLED;
            else error = e.getMessage();
        } catch (RuntimeException e) {
            error = e.toString();
        } finally {
            Outcome ended = outcome;
            String why = error;
            log.add(t -> new Event.Finished(t, request.id(), ended, why));
            if (lane != null) {
                lane.holder = 0;
                pool.idle.add(lane);
            }
        }
    }

    /** Null if the run was stopped while the request was still queueing. */
    private Pool.Lane acquire(Pool pool) {
        synchronized (queued) {
            if (isStopped()) return null;
            queued.add(Thread.currentThread());
        }
        Pool.Lane lane = null;
        try {
            lane = pool.idle.take();
        } catch (InterruptedException e) {
            // only stop() interrupts a queued request
        }
        synchronized (queued) {
            queued.remove(Thread.currentThread());
            Thread.interrupted();
        }
        if (lane != null && isStopped()) {
            pool.idle.add(lane);
            return null;
        }
        return lane;
    }

    private void runReport() {
        if (settings.variant() == Settings.Variant.MIGRATION_ONLY || waitUntil(Settings.REPORT_AT_MS * 1000L, stopped)) return;
        synchronized (this) {
            if (isStopped()) return;
            log.add(t -> new Event.JobStarted(t, Job.REPORT, 1));
            reportActive = true;
        }
        Outcome outcome = Outcome.COMPLETED;
        String error = null;
        try {
            report.execute(REPORT_SQL.formatted(settings.reportSeconds()));
        } catch (SQLException e) {
            outcome = aborted || QUERY_CANCELED.equals(e.getSQLState()) ? Outcome.CANCELLED : Outcome.FAILED;
            error = e.getMessage();
        }
        reportActive = false;
        ended(Job.REPORT, 1, outcome, error);
    }

    private void runMigration() {
        if (settings.variant() == Settings.Variant.REPORT_ONLY || waitUntil(Settings.MIGRATION_AT_MS * 1000L, migrationCancelled)) return;
        boolean retrying = settings.retrying();
        int attempts = retrying ? settings.retries() + 1 : 1;
        migrationActive = true;
        try {
            if (retrying) migration.execute("set lock_timeout = " + settings.lockTimeoutMs());
            for (int attempt = 1; attempt <= attempts; attempt++) {
                if (attempt > 1 && waitUntil(log.now() + Settings.RETRY_PAUSE_MS * 1000L, migrationCancelled)) return;
                int current = attempt;
                // under the same monitor as a cancel, so no attempt is ever logged after one
                synchronized (this) {
                    if (migrationCancelled.getCount() == 0) return;
                    log.add(t -> new Event.JobStarted(t, Job.MIGRATION, current));
                }
                try {
                    migration.execute(settings.migrationSql());
                    ended(Job.MIGRATION, attempt, Outcome.COMPLETED, null);
                    return;
                } catch (SQLException e) {
                    boolean timedOut = LOCK_NOT_AVAILABLE.equals(e.getSQLState());
                    Outcome outcome = timedOut ? Outcome.LOCK_TIMEOUT
                            : aborted || QUERY_CANCELED.equals(e.getSQLState()) ? Outcome.CANCELLED : Outcome.FAILED;
                    ended(Job.MIGRATION, attempt, outcome, e.getMessage());
                    if (!timedOut) return;
                }
            }
        } catch (SQLException e) {
            failure = "Could not set lock_timeout: " + e.getMessage();
        } finally {
            migrationActive = false;
        }
    }

    private void ended(Job job, int attempt, Outcome outcome, String error) {
        log.add(t -> new Event.JobEnded(t, job, attempt, outcome, error));
    }

    private void sampleUntil(CountDownLatch over, Sampler sampler) {
        long next = 0;
        try {
            while (over.getCount() > 0) {
                sampler.sample(log);
                next = Math.max(next + Sampler.EVERY_MS * 1000L, log.now());
                waitUntil(next, over);
            }
        } catch (SQLException e) {
            if (!aborted) failure = "The lock sampler failed: " + e.getMessage();
        }
    }

    /** Thread.sleep, unlike a timed wait on a latch, is not held to Windows' 16 ms timer. */
    private void sleepUntil(long micros) throws InterruptedException {
        long left = micros - log.now();
        if (left > 0) Thread.sleep(Duration.ofNanos(left * 1000));
    }

    /** True if the signal fired before the given moment on the run's clock. */
    private boolean waitUntil(long micros, CountDownLatch signal) {
        try {
            long left = micros - log.now();
            return left > 0 ? signal.await(left, TimeUnit.MICROSECONDS) : signal.getCount() == 0;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return true;
        }
    }

    private boolean isStopped() {
        return stopped.getCount() == 0;
    }

    // Cancelling talks to the server, once per statement, and every request needs this object's monitor to
    // finish. So the decision is taken under the monitor and the cancelling is done outside it.

    /** False if there is no report running to cancel. */
    public boolean cancelReport() {
        synchronized (this) {
            if (!reportActive) return false;
            steppedIn("cancelled the report");
        }
        cancelUntil(report, () -> reportActive);
        return true;
    }

    /** Also gives up any retries still to come. */
    public boolean cancelMigration() {
        synchronized (this) {
            if (!migrationActive) return false;
            steppedIn("cancelled the migration");
            migrationCancelled.countDown();
        }
        cancelUntil(migration, () -> migrationActive);
        return true;
    }

    /** Ends the run now. Every request already sent still gets its ending. */
    public void stop() {
        List<Statement> requests;
        synchronized (this) {
            if (isStopped()) return;
            if (failure == null) steppedIn("stopped the run");
            stopped.countDown();
            migrationCancelled.countDown();
            requests = List.copyOf(inFlight);
        }
        Thread.ofVirtual().start(this::abortIfStuck);
        synchronized (queued) {
            queued.forEach(Thread::interrupt);
        }
        // the migration first: without the report it would get the table and go through
        cancelUntil(migration, () -> migrationActive);
        cancelUntil(report, () -> reportActive);
        requests.forEach(this::cancel);
    }

    /** A frozen server answers neither a statement nor its cancel, so the only way out is to hang up. */
    private void abortIfStuck() {
        if (waitUntil(log.now() + ABORT_AFTER_SECONDS * 1_000_000L, finished)) return;
        aborted = true;
        synchronized (this) {
            for (Connection connection : connections) {
                try {
                    connection.abort(Runnable::run);
                } catch (SQLException e) {
                    failure = "Could not hang up: " + e.getMessage();
                }
            }
        }
    }

    /** The driver ignores a cancel for a statement it has not sent yet, so one is not enough. */
    private void cancelUntil(Statement statement, BooleanSupplier active) {
        while (active.getAsBoolean()) {
            cancel(statement);
            try {
                Thread.sleep(20);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }

    private void steppedIn(String action) {
        log.add(t -> new Event.SteppedIn(t, action));
    }

    private void cancel(Statement statement) {
        try {
            statement.cancel();
        } catch (SQLException e) {
            if (!aborted) failure = "Cancel failed: " + e.getMessage();
        }
    }
}
