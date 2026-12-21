package pileup;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;

/** A first come, first served pool in which each connection is a numbered lane. */
final class Pool implements AutoCloseable {

    static final class Lane {
        final int number;
        final Connection connection;
        final PreparedStatement read;
        final PreparedStatement write;
        final int pid;
        /** The request using this connection now, 0 when idle. */
        volatile int holder;

        private Lane(int number, Connection connection) throws SQLException {
            this.number = number;
            this.connection = connection;
            read = connection.prepareStatement("select status, amount_paise from orders where id = ?");
            write = connection.prepareStatement("update orders set status = 'paid' where id = ?");
            pid = pid(connection);
        }

        void run(boolean isWrite, int row) throws SQLException {
            PreparedStatement statement = isWrite ? write : read;
            statement.setLong(1, row);
            statement.execute();
        }
    }

    final List<Lane> lanes = new ArrayList<>();
    final BlockingQueue<Lane> idle;

    Pool(Database database, int size) throws SQLException {
        idle = new ArrayBlockingQueue<>(size, true);
        try {
            for (int i = 0; i < size; i++) {
                Lane lane = new Lane(i, database.connect());
                lanes.add(lane);
                warm(lane);
                idle.add(lane);
            }
        } catch (SQLException e) {
            close();
            throw e;
        }
    }

    /** An application's pool is not cold: each backend has loaded the table's definition before traffic starts. */
    private static void warm(Lane lane) throws SQLException {
        for (int i = 1; i <= 50; i++) {
            lane.run(false, i * 97);
            lane.run(true, 0);
        }
    }

    static int pid(Connection connection) throws SQLException {
        try (Statement s = connection.createStatement(); var row = s.executeQuery("select pg_backend_pid()")) {
            row.next();
            return row.getInt(1);
        }
    }

    @Override
    public void close() {
        for (Lane lane : lanes) {
            try {
                lane.connection.close();
            } catch (SQLException e) {
                System.getLogger("pileup").log(System.Logger.Level.WARNING, "closing a connection failed", e);
            }
        }
    }
}
