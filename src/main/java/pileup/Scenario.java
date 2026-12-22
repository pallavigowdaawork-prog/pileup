package pileup;

/**
 * The migrations that can be rehearsed. Each is only SQL: what the practice table needs first, the plain statement,
 * the safer way if there is one, and whether that way gives up on a lock and tries again.
 */
public enum Scenario {

    ADD_COLUMN(null,
            "alter table orders add column note text",
            "alter table orders add column note text",
            true),

    // no lock_timeout: a concurrent build that gives up leaves an invalid index behind
    INDEX(null,
            "create index orders_customer on orders (customer_id)",
            "create index concurrently orders_customer on orders (customer_id)",
            false),

    // a block that commits between its steps, and can be run again after giving up at any of them
    NOT_NULL("alter table orders alter column customer_id drop not null",
            "alter table orders alter column customer_id set not null",
            """
            do $$ begin
              if not exists (select from pg_constraint where conname = 'orders_customer_present') then
                alter table orders add constraint orders_customer_present check (customer_id is not null) not valid;
                commit;
              end if;
              alter table orders validate constraint orders_customer_present;
              commit;
              alter table orders alter column customer_id set not null;
              alter table orders drop constraint orders_customer_present;
            end $$""",
            true),

    // the whole table is rewritten under the lock, and nothing here avoids that
    COLUMN_TYPE(null,
            "alter table orders alter column customer_id type bigint",
            null,
            false);

    final String setup;
    final String plain;
    final String safer;
    final boolean retries;

    Scenario(String setup, String plain, String safer, boolean retries) {
        this.setup = setup;
        this.plain = plain;
        this.safer = safer;
        this.retries = retries;
    }
}
