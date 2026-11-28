namespace Shop.Api.Models;

public class Order : BaseEntity
{
    public string Reference { get; set; } = "";
    public decimal Total { get; set; }
    public OrderStatus Status { get; set; }
    public DateTime? ShippedAt { get; set; }

    public int CustomerId { get; set; }
    public Customer Customer { get; set; } = null!;

    public List<OrderLine> Lines { get; set; } = new();

    public string Secret { get; set; } = "";
}

public enum OrderStatus { New, Paid }

public class OrderLine
{
    public Guid OrderLineId { get; set; }
    public int Quantity { get; set; }
    public int OrderId { get; set; }
    public virtual Order Order { get; set; } = null!;
}

public class ExpressOrder : Order
{
    public int Priority { get; set; }
}
