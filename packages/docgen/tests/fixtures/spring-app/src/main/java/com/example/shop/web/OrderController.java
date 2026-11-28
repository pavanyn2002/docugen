package com.example.shop.web;

import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/orders")
@PreAuthorize("isAuthenticated()")
public class OrderController {

	private static final String EXPORT_PATH = "/export";

	@GetMapping
	public List<OrderDto> list() {
		return service.list();
	}

	@GetMapping("/{id}")
	public OrderDto get(@PathVariable Long id) {
		String notARoute = "@PostMapping(\"/in-a-string\")";
		return service.get(id);
	}

	@PostMapping
	public OrderDto create(@Valid @RequestBody CreateOrderRequest request) {
		return service.create(request);
	}

	@DeleteMapping("/{id}")
	@PreAuthorize("hasRole('ADMIN')")
	public void delete(@PathVariable Long id) {
		service.delete(id);
	}

	// @GetMapping("/legacy")
	// public OrderDto legacy() { return null; }

	/*
	@GetMapping("/removed")
	public OrderDto removed() { return null; }
	*/

	@RequestMapping(value = { "/search", "/find" }, method = { RequestMethod.GET, RequestMethod.POST })
	public List<OrderDto> search(@RequestParam String q) {
		return service.search(q);
	}

	@PutMapping(
		path = "/{id:\d+}/status",
		consumes = "application/json"
	)
	public OrderDto updateStatus(@PathVariable Long id, @RequestBody Map<String, Object> body) {
		return service.updateStatus(id, body);
	}

	@GetMapping(EXPORT_PATH)
	public byte[] export() {
		return service.export();
	}

	@GetMapping(ExternalRoutes.REPORT)
	public byte[] report() {
		return service.report();
	}
}
