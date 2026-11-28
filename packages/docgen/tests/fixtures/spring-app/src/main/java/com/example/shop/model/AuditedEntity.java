package com.example.shop.model;

import jakarta.persistence.*;
import java.time.Instant;

@MappedSuperclass
public abstract class AuditedEntity extends BaseEntity {

	@Column(name = "created_at", nullable = false, updatable = false)
	private Instant createdAt;
}
