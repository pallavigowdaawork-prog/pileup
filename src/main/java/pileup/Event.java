package pileup;

import com.fasterxml.jackson.annotation.JsonTypeInfo;
import java.util.List;
import java.util.Map;

/**
 * One line of a run's log. {@code t} is microseconds since traffic started. Requests are numbered from 1;
 * in a lock sample a backend is named "r12", "report", "migration", "other" (ours, but not named) or "outside".
 */
@JsonTypeInfo(use = JsonTypeInfo.Id.SIMPLE_NAME, property = "type")
public sealed interface Event {

    long t();

    enum Job { REPORT, MIGRATION }

    enum Outcome { COMPLETED, FAILED, CANCELLED, LOCK_TIMEOUT }

    enum Status { DONE, STOPPED, FAILED }

    record RunStarted(long t, long run, Settings settings, int migrationAtMs, int reportAtMs,
                      String reportSql, String migrationSql) implements Event {}

    record Preparing(long t, String step) implements Event {}

    record TrafficStarted(long t) implements Event {}

    /** {@code t} is when the request was due; {@code sent} is when it actually left, and is never earlier. */
    record Due(long t, int id, boolean write, int row, long sent) implements Event {}

    /** The request got a connection; {@code lane} is that connection's number. */
    record Started(long t, int id, int lane) implements Event {}

    record Finished(long t, int id, Outcome outcome, String error) implements Event {}

    record JobStarted(long t, Job job, int attempt) implements Event {}

    record JobEnded(long t, Job job, int attempt, Outcome outcome, String error) implements Event {}

    /** Who was waiting for a lock, and behind whom. {@code took} is what reading it cost. */
    record Sample(long t, long took, Map<String, List<String>> blocked) implements Event {}

    record SteppedIn(long t, String action) implements Event {}

    record RunEnded(long t, Status status, String message) implements Event {}
}
