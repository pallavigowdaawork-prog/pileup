package pileup;

import java.io.IOException;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/** One run at a time, so two runs never compete for the processor. */
@RestController
@RequestMapping("/api")
class Api {

    record Start(Scenario scenario, Settings.Variant variant, Long seed, Integer rate, Integer pool, Integer reportSeconds,
                 Integer lockTimeoutMs, Integer retries, Boolean sampling) {
        Settings settings() {
            Scenario chosen = scenario == null ? Scenario.ADD_COLUMN : scenario;
            Settings d = Settings.of(chosen, Settings.Variant.BOTH);
            return new Settings(chosen, variant, seed == null ? d.seed() : seed, rate == null ? d.rate() : rate,
                    pool == null ? d.pool() : pool, reportSeconds == null ? d.reportSeconds() : reportSeconds,
                    lockTimeoutMs == null ? d.lockTimeoutMs() : lockTimeoutMs,
                    retries == null ? d.retries() : retries, sampling == null ? d.sampling() : sampling);
        }
    }

    record Cancel(String target) {}

    record State(boolean database, String problem, boolean running, boolean hasRun) {}

    record Batch(long run, int from, List<Event> events) {}

    /** A finished run, enough to choose it by and to count it among runs with the same settings. */
    record Summary(long run, Settings settings, Event.Status status, boolean steppedIn, int sent, int slow) {
        static Summary of(long run, List<Event> log) {
            var due = new HashMap<Integer, Long>();
            Settings settings = null;
            Event.Status status = null;
            boolean steppedIn = false;
            int slow = 0;
            for (Event event : log) {
                switch (event) {
                    case Event.RunStarted e -> settings = e.settings();
                    case Event.Due e -> due.put(e.id(), e.t());
                    case Event.Finished e -> slow += e.t() - due.get(e.id()) > 500_000 ? 1 : 0;
                    case Event.SteppedIn e -> steppedIn = true;
                    case Event.RunEnded e -> status = e.status();
                    default -> { }
                }
            }
            return new Summary(run, settings, status, steppedIn, due.size(), slow);
        }
    }

    /** Logs are kept in memory, newest last; the oldest is dropped beyond this many. */
    static final int KEPT = 20;

    private final Database database;
    private final LinkedHashMap<Long, Run> runs = new LinkedHashMap<>();
    private Run run;
    private Thread thread;

    Api(Database database) {
        this.database = database;
    }

    @GetMapping("/state")
    State state() {
        synchronized (this) {
            // no extra connections while a run is being timed
            if (running()) return new State(true, null, true, true);
        }
        String problem = null;
        try {
            database.ping();
        } catch (SQLException e) {
            problem = "Postgres does not answer at " + database.serverUrl() + " (" + e.getMessage() + ")";
        }
        synchronized (this) {
            return new State(problem == null, problem, false, run != null);
        }
    }

    @PostMapping("/runs")
    ResponseEntity<Map<String, Long>> start(@RequestBody Start start) {
        State state = state();
        if (!state.database()) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, state.problem());
        synchronized (this) {
            if (running()) throw new ResponseStatusException(HttpStatus.CONFLICT, "A run is already going");
            run = new Run(database, start.settings());
            runs.put(run.number(), run);
            if (runs.size() > KEPT) runs.pollFirstEntry();
            thread = Thread.ofPlatform().name("run").start(run::execute);
            return ResponseEntity.accepted().body(Map.of("run", run.number()));
        }
    }

    @PostMapping("/runs/current/cancel")
    void cancel(@RequestBody Cancel cancel) {
        // cancelling takes a while, and the event stream needs this monitor meanwhile
        Run run;
        boolean running;
        synchronized (this) {
            run = this.run;
            running = running();
        }
        boolean done = running && switch (cancel.target()) {
            case "report" -> run.cancelReport();
            case "migration" -> run.cancelMigration();
            case "run" -> {
                run.stop();
                yield true;
            }
            default -> throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Unknown target");
        };
        if (!done) throw new ResponseStatusException(HttpStatus.CONFLICT, "That is not running any more");
    }

    @GetMapping("/runs/current/log")
    synchronized List<Event> log() {
        if (run == null) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "No run yet");
        return run.log().from(0);
    }

    @GetMapping("/runs")
    List<Summary> runs() {
        var finished = new ArrayList<Run>();
        synchronized (this) {
            finished.addAll(runs.values());
            if (running()) finished.remove(run);
        }
        return finished.stream().map(r -> Summary.of(r.number(), r.log().from(0))).toList();
    }

    @GetMapping("/runs/{number}/log")
    synchronized List<Event> log(@PathVariable long number) {
        Run kept = runs.get(number);
        if (kept == null) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "That run is no longer kept");
        return kept.log().from(0);
    }

    /** The log from its start and then as it grows, for whichever run is current. */
    @GetMapping(value = "/events", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    SseEmitter events() {
        var emitter = new SseEmitter(0L);
        Thread.ofVirtual().start(() -> follow(emitter));
        return emitter;
    }

    private void follow(SseEmitter emitter) {
        long number = 0;
        int sent = 0;
        int quiet = 0;
        try {
            while (true) {
                Run current;
                synchronized (this) {
                    current = run;
                }
                if (current != null) {
                    if (current.number() != number) {
                        number = current.number();
                        sent = 0;
                    }
                    List<Event> events = current.log().from(sent);
                    if (!events.isEmpty()) {
                        emitter.send(new Batch(number, sent, events), MediaType.APPLICATION_JSON);
                        sent += events.size();
                        quiet = 0;
                    }
                }
                // a comment now and then is how a closed tab gets noticed
                if (++quiet > 100) {
                    emitter.send(SseEmitter.event().comment("still here"));
                    quiet = 0;
                }
                Thread.sleep(50);
            }
        } catch (IOException | IllegalStateException e) {
            emitter.complete();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    @ExceptionHandler
    ResponseEntity<Map<String, String>> explain(ResponseStatusException e) {
        return ResponseEntity.status(e.getStatusCode()).body(Map.of("message", e.getReason()));
    }

    @ExceptionHandler
    ResponseEntity<Map<String, String>> invalid(IllegalArgumentException e) {
        return ResponseEntity.badRequest().body(Map.of("message", e.getMessage()));
    }

    private synchronized boolean running() {
        return thread != null && thread.isAlive();
    }
}
