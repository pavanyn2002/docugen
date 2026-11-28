package com.example.shop.model;

import com.vendor.persistence.ExternalBase;
import jakarta.persistence.*;

@Entity
@Table(name = "legacy_records")
public class LegacyRecord extends ExternalBase {

	@Id
	private String code;
}
