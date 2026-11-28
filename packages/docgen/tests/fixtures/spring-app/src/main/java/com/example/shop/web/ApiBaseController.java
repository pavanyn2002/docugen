package com.example.shop.web;

import org.springframework.web.bind.annotation.RequestMapping;

/** Every internal controller is served under this prefix. */
@RequestMapping(ApiBaseController.PREFIX)
public abstract class ApiBaseController {
    static final String PREFIX = "/internal/v1";
}
