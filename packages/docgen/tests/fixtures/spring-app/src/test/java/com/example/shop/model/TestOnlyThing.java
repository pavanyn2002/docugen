package com.example.shop.model;

import jakarta.persistence.Entity;
import jakarta.persistence.Id;

// Exists only to exercise a repository in tests; the database has no such table.
@Entity
class TestOnlyThing {
    @Id
    private Long id;

    private String label;
}
