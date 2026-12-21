package pileup;

import java.util.ArrayList;
import java.util.List;
import java.util.Random;

/** The requests of a run, fixed by the seed before anything starts, so two runs can be compared. */
final class Traffic {

    /** {@code due} is in microseconds since traffic started. */
    record Request(int id, long due, boolean write, int row) {}

    static List<Request> plan(long seed, int rate, int seconds) {
        var random = new Random(seed);
        var requests = new ArrayList<Request>(rate * seconds);
        double due = 0;
        while (true) {
            due += -Math.log(1 - random.nextDouble()) / rate * 1_000_000;
            if (due >= seconds * 1_000_000L) return requests;
            requests.add(new Request(requests.size() + 1, (long) due,
                    random.nextInt(5) == 0, 1 + random.nextInt(Database.ROWS)));
        }
    }
}
