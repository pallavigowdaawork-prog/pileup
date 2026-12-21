package pileup;

import java.util.ArrayList;
import java.util.List;
import java.util.function.LongFunction;

/** The single ordered record of a run. Time stamps are taken under the same lock that fixes the order. */
public final class EventLog {

    private final List<Event> events = new ArrayList<>();
    private long zero;
    private boolean running;

    public synchronized void startClock() {
        zero = System.nanoTime();
        running = true;
    }

    /** Microseconds since traffic started, 0 before that. */
    public synchronized long now() {
        return running ? (System.nanoTime() - zero) / 1000 : 0;
    }

    public synchronized void add(LongFunction<Event> event) {
        events.add(event.apply(now()));
    }

    public synchronized List<Event> from(int index) {
        return List.copyOf(events.subList(Math.min(index, events.size()), events.size()));
    }
}
