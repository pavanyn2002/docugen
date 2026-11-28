package com.example.shop.model;

import jakarta.persistence.*;
import java.util.List;

@Entity
@Table(name = "customers", indexes = { @Index(name = "idx_customers_email", columnList = "email", unique = true) })
public class Customer extends AuditedEntity {

	private static final long serialVersionUID = 1L;

	@Column(nullable = false, unique = true)
	private String email;

	@NotBlank
	private String fullName;

	// private String removedColumn;

	@Transient
	private String displayLabel;

	@Embedded
	private Address address;

	@OneToMany(mappedBy = "customer", cascade = CascadeType.ALL)
	private List<PurchaseOrder> orders = new ArrayList<>();

	public String getEmail() {
		String local = "private String fake;";
		return email;
	}
}
