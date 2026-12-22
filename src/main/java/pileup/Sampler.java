package pileup;

import java.sql.Array;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Reads who is waiting for a lock, and names each backend by the request or job using it. */
final class Sampler {

    static final int EVERY_MS = 40;

    private final PreparedStatement query;
    private final Map<Integer, Pool.Lane> lanes = new HashMap<>();
    private final Map<Integer, String> jobs;

    Sampler(Connection connection, Pool pool, Map<Integer, String> jobs) throws SQLException {
        query = connection.prepareStatement("""
                select pid, pg_blocking_pids(pid) from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'""");
        pool.lanes.forEach(lane -> lanes.put(lane.pid, lane));
        this.jobs = jobs;
    }

    void sample(EventLog log) throws SQLException {
        Map<Integer, Integer> before = holders();
        long asked = log.now();
        Map<Integer, Integer[]> waiting = new LinkedHashMap<>();
        try (var rows = query.executeQuery()) {
            while (rows.next()) {
                Array blockers = rows.getArray(2);
                waiting.put(rows.getInt(1), (Integer[]) blockers.getArray());
            }
        }
        long answered = log.now();
        Map<Integer, Integer> after = holders();

        Map<String, List<String>> blocked = new LinkedHashMap<>();
        waiting.forEach((pid, blockers) -> {
            String who = name(pid, jobs, before, after);
            if (who.equals("other") || who.equals("outside")) return;
            var by = new ArrayList<String>();
            for (int blocker : blockers) by.add(name(blocker, jobs, before, after));
            blocked.put(who, by);
        });
        long took = answered - asked;
        log.add(t -> new Event.Sample(asked + took / 2, took, blocked));
    }

    private Map<Integer, Integer> holders() {
        Map<Integer, Integer> holders = new HashMap<>();
        lanes.forEach((pid, lane) -> holders.put(pid, lane.holder));
        return holders;
    }

    /**
     * A request is only named if it held the connection both before and after the query; "other" is one of
     * ours that could not be named, "outside" a session this run did not open.
     */
    static String name(int pid, Map<Integer, String> jobs, Map<Integer, Integer> before, Map<Integer, Integer> after) {
        String job = jobs.get(pid);
        if (job != null) return job;
        Integer request = before.get(pid);
        if (request == null) return "outside";
        return request != 0 && request.equals(after.get(pid)) ? "r" + request : "other";
    }
}
