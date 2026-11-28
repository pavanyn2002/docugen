using Microsoft.EntityFrameworkCore;
using Shop.Api.Models;

namespace Shop.Api.Data;

public class ShopContext : DbContext
{
    public ShopContext(DbContextOptions<ShopContext> options) : base(options) { }

    public DbSet<Customer> Customers { get; set; } = null!;
    public DbSet<Order> Orders => Set<Order>();
    public DbSet<OrderLine> OrderLines { get; set; }
    public DbSet<ExpressOrder> ExpressOrders { get; set; }
    // public DbSet<Removed> Removed { get; set; }

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.ApplyConfiguration(new OrderConfiguration());

        modelBuilder.Entity<OrderLine>(b =>
        {
            b.ToTable("order_lines");
            b.Property(l => l.Quantity).HasColumnName("qty").IsRequired();
        });

        modelBuilder.Entity<Customer>().OwnsOne(c => c.ShippingAddress);
        modelBuilder.Entity<Customer>().HasIndex(c => c.Email).IsUnique();
    }
}
