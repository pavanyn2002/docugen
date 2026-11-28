package com.example.shop.web;

import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.GetMapping;

// An outbound HTTP client. It calls another service; it serves nothing.
@FeignClient(name = "inventory", url = "${inventory.url}")
public interface InventoryClient {

	@GetMapping("/inventory/{sku}")
	StockLevel stock(@PathVariable String sku);
}
