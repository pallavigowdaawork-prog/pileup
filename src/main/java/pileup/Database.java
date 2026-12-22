package pileup;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.Properties;

/** The practice database and the template it is restored from. */
public final class Database {

    public static final int ROWS = 500_000;

    private final String serverUrl;
    private final String name;

    public Database(String serverUrl, String name) {
        this.serverUrl = serverUrl;
        this.name = name;
    }

    public String serverUrl() {
        return serverUrl;
    }

    public Connection connect() throws SQLException {
        return open(name);
    }

    public void ping() throws SQLException {
        open("postgres").close();
    }

    public boolean hasTemplate() throws SQLException {
        try (var c = open("postgres");
             var found = c.createStatement().executeQuery(
                     "select 1 from pg_database where datname = '" + name + "_template'")) {
            return found.next();
        }
    }

    /** Built under another name and renamed when whole, so a crash part way cannot leave half a template. */
    public void buildTemplate() throws SQLException {
        String building = name + "_building";
        admin("drop database if exists " + building + " with (force)", "create database " + building);
        try (var c = open(building); Statement s = c.createStatement()) {
            s.execute("""
                    create table orders (
                        id bigint primary key,
                        customer_id integer not null,
                        status text not null,
                        amount_paise bigint not null,
                        created_at timestamptz not null)""");
            // autovacuum takes a lock that would get in the migration's way and blur the control runs
            s.execute("alter table orders set (autovacuum_enabled = false)");
            s.execute("""
                    insert into orders
                    select n, n %% 20000, (array['new', 'paid', 'shipped'])[1 + n %% 3], 100 + (n * 7919::bigint) %% 500000,
                           timestamptz '2026-01-01' + n * interval '1 second'
                    from generate_series(1, %d) n""".formatted(ROWS));
            s.execute("vacuum (freeze, analyze) orders");
        }
        admin("alter database " + building + " rename to " + name + "_template");
    }

    /**
     * Throws away whatever the last run left, including its open sessions and their locks, then runs what this
     * run needs done to the fresh copy first, if anything.
     */
    public void restore(String setup) throws SQLException {
        admin("drop database if exists " + name + " with (force)",
                "create database " + name + " template " + name + "_template");
        if (setup != null) {
            try (var c = connect(); Statement s = c.createStatement()) {
                s.execute(setup);
            }
        }
    }

    private void admin(String... statements) throws SQLException {
        try (var c = open("postgres"); Statement s = c.createStatement()) {
            for (String sql : statements) s.execute(sql);
        }
    }

    private Connection open(String database) throws SQLException {
        var properties = new Properties();
        properties.setProperty("user", "pileup");
        properties.setProperty("password", "pileup");
        properties.setProperty("connectTimeout", "5");
        properties.setProperty("ApplicationName", "pileup");
        return DriverManager.getConnection(serverUrl + database, properties);
    }
}
