package pileup;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class PileupApplication {
    public static void main(String[] args) {
        // the driver sends the JVM's zone name, and some old names (Asia/Calcutta) are unknown to Postgres
        System.setProperty("user.timezone", "UTC");
        SpringApplication.run(PileupApplication.class, args);
    }

    @Bean
    Database database(@Value("${pileup.db.url}") String url) {
        return new Database(url, "practice");
    }
}
