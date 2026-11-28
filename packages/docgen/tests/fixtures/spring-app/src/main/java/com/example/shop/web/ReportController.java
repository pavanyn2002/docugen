package com.example.shop.web;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ReportController extends AuditedController {

    @GetMapping("/reports/daily")
    public String daily() {
        return "ok";
    }
}
