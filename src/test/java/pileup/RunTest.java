package pileup;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.sql.Connection;
import java.sql.SQLException;
import java.util.HashMap;
import java.util.List;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.Map;
import java.util.function.Predicate;
import java.util.stream.Collectors;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.web.server.ResponseStatusException;
import pileup.Event.Job;
import pileup.Event.Outcome;
import pileup.Event.Status;
import pileup.Settings.Variant;

/** Against the compose Postgres ({@code docker compose up -d --wait db}), in databases of their own. */
@Timeout(120)
class RunTest {

    static final Database DATABASE = new Database("jdbc:postgresql://127.0.0.1:5436/", "practice_test");

    @BeforeAll
    static void template() throws SQLException {
        if (!DATABASE.hasTemplate()) DATABASE.buildTemplate();
    }

    static Settings quick(Variant variant) {
        return quick(Scenario.ADD_COLUMN, variant);
    }

    static Settings quick(Scenario scenario, Variant variant) {
        return new Settings(scenario, variant, 7, 200, 10, 2, 100, 4, true);
    }

    @Test
    void reportAloneDelaysNobody() {
        assertEquals(0, slow(finishedRun(quick(Variant.REPORT_ONLY))));
    }

    @Test
    void migrationAloneDelaysNobody() {
        assertEquals(0, slow(finishedRun(quick(Variant.MIGRATION_ONLY))));
    }

    @Test
    void togetherTheyStallAndTheSamplesSayWhy() {
        var log = finishedRun(quick(Variant.BOTH));

        assertTrue(slow(log) > 100, "slow requests: " + slow(log));
        var samples = of(log, Event.Sample.class);
        assertTrue(samples.stream().anyMatch(s -> List.of("report").equals(s.blocked().get("migration"))),
                "the migration waits behind the report");
        assertTrue(samples.stream().anyMatch(s -> s.blocked().entrySet().stream()
                .anyMatch(e -> e.getKey().startsWith("r") && e.getValue().contains("migration"))),
                "requests wait behind the migration");
        var sent = of(log, Event.Due.class);
        var planned = Traffic.plan(7, 200, 5);
        assertEquals(planned.stream().map(Traffic.Request::due).toList(), sent.stream().map(Event.Due::t).toList(),
                "a request is due when the seed said, however late it left");
        assertEquals(planned.stream().map(Traffic.Request::row).toList(), sent.stream().map(Event.Due::row).toList());
        assertTrue(sent.stream().allMatch(d -> d.sent() >= d.t()));
        var gaps = samples.stream().mapToLong(Event.Sample::t).toArray();
        assertTrue(gaps.length > 40 && (gaps[gaps.length - 1] - gaps[0]) / (gaps.length - 1) < 100_000, "locks are read often");
        assertEveryRequestEndedOnce(log);
    }

    @Test
    void lockTimeoutLetsTrafficPastAndTheMigrationRetries() {
        var log = finishedRun(quick(Variant.BOTH_SAFER));

        var attempts = of(log, Event.JobEnded.class).stream().filter(e -> e.job() == Job.MIGRATION).toList();
        assertEquals(Outcome.LOCK_TIMEOUT, attempts.getFirst().outcome());
        assertEquals(Outcome.COMPLETED, attempts.getLast().outcome());
        assertEquals(0, slow(log));
        var tries = of(log, Event.JobStarted.class).stream().filter(e -> e.job() == Job.MIGRATION).toList();
        assertTrue(tries.get(1).t() - attempts.getFirst().t() > 900_000, "a second passes before the next try");
    }

    @Test
    void everyScenarioRunsBothWaysAndLeavesTheTableAsPromised() throws SQLException {
        var promised = Map.of(
                Scenario.INDEX, "select indisvalid from pg_index where indexrelid = 'orders_customer'::regclass",
                Scenario.NOT_NULL, """
                        select attnotnull and not exists (select from pg_constraint where conname = 'orders_customer_present')
                        from pg_attribute where attrelid = 'orders'::regclass and attname = 'customer_id'""",
                Scenario.COLUMN_TYPE, "select atttypid = 'bigint'::regtype from pg_attribute "
                        + "where attrelid = 'orders'::regclass and attname = 'customer_id'");
        for (var entry : promised.entrySet()) {
            for (var variant : List.of(Variant.BOTH, Variant.BOTH_SAFER)) {
                if (variant == Variant.BOTH_SAFER && entry.getKey().safer == null) continue;
                var log = finishedRun(quick(entry.getKey(), variant));
                var what = entry.getKey() + " " + variant;
                assertEquals(Outcome.COMPLETED, of(log, Event.JobEnded.class).stream()
                        .filter(e -> e.job() == Job.MIGRATION).toList().getLast().outcome(), what);
                assertEveryRequestEndedOnce(log);
                try (var c = DATABASE.connect(); var row = c.createStatement().executeQuery(entry.getValue())) {
                    assertTrue(row.next() && row.getBoolean(1), what);
                }
            }
        }
    }

    @Test
    void theSaferWaysDoNotMakeTrafficQueueBehindTheReport() {
        // neither waits in front of the traffic for longer than lock_timeout, if it waits in front of it at all
        assertEquals(0, slow(finishedRun(quick(Scenario.INDEX, Variant.BOTH_SAFER))));
        assertEquals(0, slow(finishedRun(quick(Scenario.NOT_NULL, Variant.BOTH_SAFER))));
        assertTrue(slow(finishedRun(quick(Scenario.NOT_NULL, Variant.BOTH))) > 100);
    }

    @Test
    void theCheckedRouteCanBeRunAgainAfterGivingUpPartWay() throws SQLException {
        DATABASE.restore(Scenario.NOT_NULL.setup);
        try (var c = DATABASE.connect(); var statement = c.createStatement()) {
            // as a try that gave up after its first step leaves the table
            statement.execute("alter table orders add constraint orders_customer_present "
                    + "check (customer_id is not null) not valid");
            statement.execute(Scenario.NOT_NULL.safer);
            var row = statement.executeQuery("select attnotnull, (select count(*) from pg_constraint "
                    + "where conname = 'orders_customer_present') from pg_attribute "
                    + "where attrelid = 'orders'::regclass and attname = 'customer_id'");
            assertTrue(row.next() && row.getBoolean(1));
            assertEquals(0, row.getInt(2));
        }
    }

    @Test
    void aTypeChangeHasNoSaferWayToAskFor() {
        assertThrows(IllegalArgumentException.class, () -> quick(Scenario.COLUMN_TYPE, Variant.BOTH_SAFER));
    }

    @Test
    void stoppingCancelsWhatWasStillWaiting() throws Exception {
        var run = new Run(DATABASE, quick(Variant.BOTH));
        var thread = Thread.ofPlatform().start(run::execute);
        awaitBlockedRequests(run);
        Thread.sleep(300);
        run.stop();
        thread.join();

        var log = run.log().from(0);
        assertEveryRequestEndedOnce(log);
        assertTrue(of(log, Event.Finished.class).stream().anyMatch(f -> f.outcome() == Outcome.CANCELLED));
        assertEquals(Status.STOPPED, of(log, Event.RunEnded.class).getFirst().status());
        assertTrue(!of(log, Event.SteppedIn.class).isEmpty());
        assertEquals(false, hasNoteColumn(), "stopping must not let the migration through");
    }

    @Test
    void requestsOnKilledConnectionsAreRecordedAsFailed() throws Exception {
        var run = new Run(DATABASE, quick(Variant.BOTH));
        var thread = Thread.ofPlatform().start(run::execute);
        awaitBlockedRequests(run);
        try (var c = DATABASE.connect(); var s = c.createStatement()) {
            s.execute("""
                    select pg_terminate_backend(pid) from pg_stat_activity
                    where datname = current_database() and wait_event_type = 'Lock' and query like 'select status%'""");
        }
        thread.join();

        var log = run.log().from(0);
        assertEveryRequestEndedOnce(log);
        assertTrue(of(log, Event.Finished.class).stream().anyMatch(f -> f.outcome() == Outcome.FAILED));
    }

    @Test
    void cancellingTheReportLetsTheMigrationThrough() throws InterruptedException {
        var run = new Run(DATABASE, quick(Variant.BOTH));
        var thread = Thread.ofPlatform().start(run::execute);
        awaitBlockedRequests(run);
        assertTrue(run.cancelReport());
        thread.join();

        var ends = of(run.log().from(0), Event.JobEnded.class).stream()
                .collect(Collectors.toMap(Event.JobEnded::job, Event.JobEnded::outcome));
        assertEquals(Map.of(Job.REPORT, Outcome.CANCELLED, Job.MIGRATION, Outcome.COMPLETED), ends);
        assertEveryRequestEndedOnce(run.log().from(0));
    }

    @Test
    void cancellingTheMigrationFreesTheRequestsAndAddsNothing() throws Exception {
        var run = new Run(DATABASE, quick(Variant.BOTH));
        var thread = Thread.ofPlatform().start(run::execute);
        awaitBlockedRequests(run);
        assertTrue(run.cancelMigration());
        thread.join();

        assertTrue(of(run.log().from(0), Event.Finished.class).stream().allMatch(f -> f.outcome() == Outcome.COMPLETED));
        assertEquals(false, hasNoteColumn());
    }

    @Test
    void aCancelThatArrivesAsTheMigrationStartsStillStopsIt() throws Exception {
        var run = new Run(DATABASE, quick(Variant.BOTH));
        var thread = Thread.ofPlatform().start(run::execute);
        await(run, e -> e instanceof Event.JobStarted s && s.job() == Job.MIGRATION);
        assertTrue(run.cancelMigration());
        thread.join();

        assertNothingAfterTheCancel(run.log().from(0));
    }

    @Test
    void noRetryStartsAfterTheMigrationIsCancelled() throws Exception {
        // cancelled in the pause after the first try, and again just as the second one starts
        Predicate<Event> gaveUp = e -> e instanceof Event.JobEnded j && j.outcome() == Outcome.LOCK_TIMEOUT;
        Predicate<Event> retrying = e -> e instanceof Event.JobStarted s && s.job() == Job.MIGRATION && s.attempt() == 2;
        for (var moment : List.of(gaveUp, retrying)) {
            var run = new Run(DATABASE, new Settings(Scenario.ADD_COLUMN, Variant.BOTH_SAFER, 7, 100, 10, 4, 100, 6, true));
            var thread = Thread.ofPlatform().start(run::execute);
            await(run, moment);
            assertTrue(run.cancelMigration());
            thread.join();

            assertNothingAfterTheCancel(run.log().from(0));
        }
    }

    @Test
    void finishedRunsAreKeptWithTheirResult() throws Exception {
        var api = new Api(DATABASE);
        var start = new Api.Start(null, Variant.BOTH, 7L, 200, 10, 2, null, null, null);
        long first = api.start(start).getBody().get("run");
        while (api.runs().isEmpty()) Thread.sleep(100);

        var kept = api.runs().getFirst();
        assertEquals(first, kept.run());
        assertEquals(Status.DONE, kept.status());
        assertEquals(false, kept.steppedIn());
        api.start(start);
        assertEquals(400, assertThrows(ResponseStatusException.class, () -> api.cancel(new Api.Cancel(null)))
                .getStatusCode().value());
        api.cancel(new Api.Cancel("run"));
        while (api.runs().size() < 2) Thread.sleep(100);
        assertEquals(true, api.runs().getLast().steppedIn());
        assertThrows(ResponseStatusException.class, () -> api.log(1L));
    }

    @Test
    void theNextRunStartsCleanAfterACrashedOne() throws Exception {
        finishedRun(quick(Variant.MIGRATION_ONLY));
        assertTrue(hasNoteColumn());
        Connection abandoned = DATABASE.connect();
        abandoned.setAutoCommit(false);
        abandoned.createStatement().execute("lock table orders in access exclusive mode");

        var log = finishedRun(quick(Variant.MIGRATION_ONLY));

        assertEquals(Outcome.COMPLETED, of(log, Event.JobEnded.class).getFirst().outcome());
        assertTrue(abandoned.createStatement().isClosed() || !abandoned.isValid(1), "the leftover session is gone");
    }

    @Test
    void aRequestThatLeftLateIsLoggedWithTheTimeItLeft() throws Exception {
        var run = new Run(DATABASE, quick(Variant.MIGRATION_ONLY));
        var thread = Thread.ofPlatform().start(run::execute);
        await(run, e -> e instanceof Event.TrafficStarted);
        long from;
        long to;
        // the sender reads the clock through the log, so holding the log holds back everything that falls due
        synchronized (run.log()) {
            from = run.log().now();
            Thread.sleep(300);
            to = run.log().now();
        }
        thread.join();

        var held = of(run.log().from(0), Event.Due.class).stream().filter(d -> d.t() > from && d.t() < to).toList();
        assertTrue(!held.isEmpty());
        for (var due : held) assertTrue(due.sent() >= to, "due at " + due.t() + ", logged as sent at " + due.sent());
    }

    @Test
    void theSaferIndexBuildDoesNotBlockUpdates() throws Exception {
        DATABASE.restore(null);
        try (var writer = DATABASE.connect(); var builder = DATABASE.connect(); var other = DATABASE.connect();
             var update = other.createStatement()) {
            // an open write, which either kind of build has to wait for
            writer.setAutoCommit(false);
            writer.createStatement().execute("update orders set status = status where id = 1");
            var build = Thread.ofPlatform().start(() -> {
                try {
                    builder.createStatement().execute(Scenario.INDEX.safer);
                } catch (SQLException e) {
                    throw new IllegalStateException(e);
                }
            });
            try {
                var waiting = "select 1 from pg_stat_activity where datname = current_database() "
                        + "and wait_event_type = 'Lock' and query like 'create index%'";
                while (!update.executeQuery(waiting).next()) Thread.sleep(10);
                update.execute("set lock_timeout = 2000");
                // behind a plain build this gives up and throws
                assertEquals(1, update.executeUpdate("update orders set status = status where id = 2"));
            } finally {
                writer.rollback();
                build.join();
            }
        }
    }

    @Test
    void theCheckIsAddedWithoutScanningTheTable() {
        // without this the constraint is checked while the whole table is locked, which is the thing to avoid
        assertTrue(Scenario.NOT_NULL.safer.contains("check (customer_id is not null) not valid;"));
    }

    @Test
    void thePoolIsFirstComeFirstServed() throws Exception {
        DATABASE.restore(null);
        try (var pool = new Pool(DATABASE, 1)) {
            for (int round = 0; round < 50; round++) {
                var lane = pool.idle.take();
                var order = new LinkedBlockingQueue<String>();
                Runnable takeAndGiveBack = () -> {
                    try {
                        var taken = pool.idle.take();
                        order.add("waiting");
                        pool.idle.add(taken);
                    } catch (InterruptedException e) {
                        throw new IllegalStateException(e);
                    }
                };
                var waiter = Thread.ofPlatform().start(takeAndGiveBack);
                while (waiter.getState() != Thread.State.WAITING) Thread.onSpinWait();
                pool.idle.add(lane);
                var again = pool.idle.take();
                order.add("late");
                pool.idle.add(again);
                waiter.join();
                assertEquals("waiting", order.take(), "a later asker got in first, round " + round);
            }
        }
    }

    @Test
    void aRequestIsNamedOnlyIfItKeptItsConnectionAndOutsidersAreNotPassedOffAsOurs() {
        var jobs = Map.of(1, "migration");
        var before = Map.of(2, 40, 3, 41, 4, 0);
        var after = Map.of(2, 40, 3, 42, 4, 0);
        assertEquals("migration", Sampler.name(1, jobs, before, after));
        assertEquals("r40", Sampler.name(2, jobs, before, after));
        assertEquals("other", Sampler.name(3, jobs, before, after));
        assertEquals("other", Sampler.name(4, jobs, before, after));
        assertEquals("outside", Sampler.name(5, jobs, before, after));
    }

    @Test
    void aSessionFromOutsideTheRunIsRecordedAsOne() throws Exception {
        var run = new Run(DATABASE, quick(Variant.MIGRATION_ONLY));
        var thread = Thread.ofPlatform().start(run::execute);
        await(run, e -> e instanceof Event.TrafficStarted);
        try (var c = DATABASE.connect(); var s = c.createStatement()) {
            c.setAutoCommit(false);
            s.execute("lock table orders in access share mode");
            await(run, e -> e instanceof Event.Sample x && List.of("outside").equals(x.blocked().get("migration")));
            c.rollback();
        }
        thread.join();
        assertEveryRequestEndedOnce(run.log().from(0));
    }

    @Test
    void stoppingDuringTheRestoreSendsNothing() {
        var run = new Run(DATABASE, quick(Variant.BOTH));
        run.stop();
        run.execute();

        var log = run.log().from(0);
        assertEquals(Status.STOPPED, of(log, Event.RunEnded.class).getFirst().status());
        assertTrue(of(log, Event.TrafficStarted.class).isEmpty());
    }

    @Test
    void theRehearsalTableIsLeftAloneByAutovacuum() throws SQLException {
        DATABASE.restore(null);
        try (var c = DATABASE.connect(); var row = c.createStatement().executeQuery(
                "select reloptions::text from pg_class where oid = 'orders'::regclass")) {
            assertTrue(row.next() && row.getString(1).contains("autovacuum_enabled=false"));
        }
    }

    @Test
    void theSeedFixesTheTraffic() {
        assertEquals(Traffic.plan(3, 400, 6), Traffic.plan(3, 400, 6));
        assertNotEquals(Traffic.plan(3, 400, 6), Traffic.plan(4, 400, 6));
        var writes = Traffic.plan(3, 400, 60).stream().filter(Traffic.Request::write).count();
        assertTrue(Math.abs(writes / 24_000.0 - 0.2) < 0.02, "one in five writes: " + writes);
        assertTrue(Math.abs(Traffic.plan(3, 400, 60).size() - 24_000) < 700);
    }

    private static void assertNothingAfterTheCancel(List<Event> log) throws SQLException {
        var cancel = log.indexOf(of(log, Event.SteppedIn.class).getFirst());
        assertTrue(log.subList(cancel, log.size()).stream()
                .noneMatch(e -> e instanceof Event.JobStarted s && s.job() == Job.MIGRATION));
        assertEquals(false, hasNoteColumn());
        assertEveryRequestEndedOnce(log);
    }

    private static void await(Run run, Predicate<Event> wanted) throws InterruptedException {
        while (run.log().from(0).stream().noneMatch(wanted)) Thread.sleep(1);
    }

    private static boolean hasNoteColumn() throws SQLException {
        try (var c = DATABASE.connect(); var rows = c.getMetaData().getColumns(null, null, "orders", "note")) {
            return rows.next();
        }
    }

    private static List<Event> finishedRun(Settings settings) {
        var run = new Run(DATABASE, settings);
        run.execute();
        var log = run.log().from(0);
        var end = of(log, Event.RunEnded.class).getFirst();
        assertEquals(Status.DONE, end.status(), end.message());
        assertEveryRequestEndedOnce(log);
        return log;
    }

    private static void awaitBlockedRequests(Run run) throws InterruptedException {
        Predicate<Event> blocked = e -> e instanceof Event.Sample s && s.blocked().size() > 5;
        while (run.log().from(0).stream().noneMatch(blocked)) Thread.sleep(20);
    }

    private static void assertEveryRequestEndedOnce(List<Event> log) {
        var endings = new HashMap<Integer, Integer>();
        of(log, Event.Finished.class).forEach(f -> endings.merge(f.id(), 1, Integer::sum));
        var sent = of(log, Event.Due.class);
        assertTrue(!sent.isEmpty());
        sent.forEach(d -> assertEquals(1, endings.get(d.id()), "endings of request " + d.id()));
        assertEquals(sent.size(), endings.size());
    }

    /** Requests that took over half a second from the moment they were due. */
    private static long slow(List<Event> log) {
        var due = of(log, Event.Due.class).stream().collect(Collectors.toMap(Event.Due::id, Event.Due::t));
        return of(log, Event.Finished.class).stream().filter(f -> f.t() - due.get(f.id()) > 500_000).count();
    }

    private static <E extends Event> List<E> of(List<Event> log, Class<E> type) {
        return log.stream().filter(type::isInstance).map(type::cast).toList();
    }
}
