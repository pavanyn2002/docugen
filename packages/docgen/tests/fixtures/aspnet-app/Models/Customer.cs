using System.ComponentModel.DataAnnotations;
using System.ComponentModel.DataAnnotations.Schema;

namespace Shop.Api.Models;

[Table("customers")]
public class Customer : BaseEntity
{
    [Required]
    [MaxLength(200)]
    public string Name { get; set; } = default!;

    [Column("email_address")]
    public string? Email { get; set; }

    [NotMapped]
    public string DisplayName => $"{Name} <{Email}>";

    [NotMapped]
    public int Transient { get; set; }

    public string ReadOnlyCode { get; }

    public ICollection<Order> Orders { get; set; } = new List<Order>();

    public Address ShippingAddress { get; set; } = new();
}

public class Address
{
    public string City { get; set; } = "";
}
