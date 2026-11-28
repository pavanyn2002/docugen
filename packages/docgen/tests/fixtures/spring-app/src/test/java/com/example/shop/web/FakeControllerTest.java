package com.example.shop.web;

import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

// A stub application that exists only inside the test suite. Nothing here is
// served or scheduled by the shipped application.
class FakeControllerTest {

    @RestController
    static class StubController {
        @GetMapping("/test-only-stub")
        String stub() {
            return "stub";
        }

        @Scheduled(fixedRate = 1000)
        void tick() {}
    }
}
