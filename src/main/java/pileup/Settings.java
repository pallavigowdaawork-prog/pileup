package pileup;

/** Everything that decides what a run does. It is the first thing written to the run's log. */
public record Settings(Scenario scenario, Variant variant, long seed, int rate, int pool, int reportSeconds,
                       int lockTimeoutMs, int retries, boolean sampling) {

    public enum Variant { REPORT_ONLY, MIGRATION_ONLY, BOTH, BOTH_SAFER }

    public static final int REPORT_AT_MS = 1000;
    public static final int MIGRATION_AT_MS = 1500;
    public static final int RETRY_PAUSE_MS = 1000;

    public Settings {
        if (scenario == null || variant == null) throw new IllegalArgumentException("scenario and variant are required");
        if (variant == Variant.BOTH_SAFER && scenario.safer == null) {
            throw new IllegalArgumentException(scenario + " has no safer way to compare with");
        }
        check("rate", rate, 1, 1000);
        check("pool", pool, 1, 80);
        check("reportSeconds", reportSeconds, 1, 30);
        check("lockTimeoutMs", lockTimeoutMs, 10, 10_000);
        check("retries", retries, 0, 20);
    }

    public static Settings of(Scenario scenario, Variant variant) {
        return new Settings(scenario, variant, 1, 400, 40, 5, 100, 6, true);
    }

    public int trafficSeconds() {
        return reportSeconds + 3;
    }

    public boolean runsReport() {
        return variant != Variant.MIGRATION_ONLY;
    }

    public boolean runsMigration() {
        return variant != Variant.REPORT_ONLY;
    }

    String migrationSql() {
        return variant == Variant.BOTH_SAFER ? scenario.safer : scenario.plain;
    }

    /** Whether the migration gives up on a lock after lockTimeoutMs and tries again. */
    boolean retrying() {
        return variant == Variant.BOTH_SAFER && scenario.retries;
    }

    private static void check(String name, int value, int min, int max) {
        if (value < min || value > max) {
            throw new IllegalArgumentException(name + " must be between " + min + " and " + max + ", got " + value);
        }
    }
}
