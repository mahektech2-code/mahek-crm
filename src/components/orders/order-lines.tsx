import { orderItemLabel, type OrderProducts } from "@/lib/order-lines";

/**
 * An order's products, one to a line, wrapped and never cut short — or the
 * sentence that stands in their place. Spans, so it may sit inside a button, a
 * table cell or a list item.
 */
export function OrderLines({ products, className = "text-body" }: { products: OrderProducts; className?: string }) {
  if (products.note) {
    return (
      <span className="block whitespace-normal text-muted" data-order-note>
        {products.note}
      </span>
    );
  }
  return (
    <span className={`block break-words whitespace-normal ${className}`}>
      {products.heading ? (
        <span className="block font-medium text-ink" data-order-heading>
          {products.heading}
        </span>
      ) : null}
      <span className="block" data-order-lines>
        {products.items.map((item, n) => (
          <span key={n} className="block">
            {orderItemLabel(item)}
          </span>
        ))}
      </span>
    </span>
  );
}
