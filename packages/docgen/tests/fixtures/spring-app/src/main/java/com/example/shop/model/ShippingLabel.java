package com.example.shop.model;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = TableNames.SHIPPING_LABELS)
public class ShippingLabel {

    @Id
    private Long id;

    @Column(name = TableNames.TRACKING_NO, nullable = false)
    private String trackingNumber;
}
