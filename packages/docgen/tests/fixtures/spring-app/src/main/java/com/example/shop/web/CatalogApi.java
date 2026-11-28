package com.example.shop.web;

import org.springframework.web.bind.annotation.GetMapping;

public interface CatalogApi {

	@GetMapping("/api/catalog")
	List<ProductDto> catalog();
}
