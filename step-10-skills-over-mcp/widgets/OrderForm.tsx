import { useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { readCreatedOrder, type CreatedOrder } from "./contracts";
import {
  applyHostContext,
  createApp,
  readToolResult,
  watchHostContext,
} from "./shared";

interface LineItem {
  productId: string;
  quantity: string;
}

const emptyItems = (): LineItem[] => [{ productId: "", quantity: "1" }];

function OrderFormWidget() {
  const [app] = useState(() => createApp("StockroomOrderForm"));
  const [customerId, setCustomerId] = useState("");
  const [items, setItems] = useState<LineItem[]>(emptyItems);
  const [created, setCreated] = useState<CreatedOrder | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const stopWatching = watchHostContext(app);

    const onToolResult = (result: unknown) => {
      const read = readToolResult(result);
      if (!read.ok) {
        // show_order_form never reports an error; a failed create_order does.
        setError(read.error);
        setSubmitting(false);
        return;
      }
      const order = readCreatedOrder(read.data);
      if (order) {
        setCreated(order);
        setError(null);
        setItems(emptyItems());
        setCustomerId("");
      }
      setSubmitting(false);
    };

    app.addEventListener("toolresult", onToolResult);
    app
      .connect()
      .then(() => applyHostContext(app.getHostContext()))
      .catch(() => {
        setError("This widget could not connect to the chat host.");
        setSubmitting(false);
      });

    return () => {
      app.removeEventListener("toolresult", onToolResult);
      stopWatching();
    };
  }, [app]);

  function updateItem(index: number, patch: Partial<LineItem>) {
    setItems((current) =>
      current.map((item, position) =>
        position === index ? { ...item, ...patch } : item,
      ),
    );
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    if (!/^\d+$/.test(customerId.trim())) {
      setError("Enter the numeric customer ID from list_customers.");
      return;
    }

    const lineItems = items
      .map((item) => ({
        productId: item.productId.trim(),
        quantity: Number(item.quantity),
      }))
      .filter((item) => item.productId !== "");

    if (lineItems.length === 0) {
      setError("Add at least one product from list_products.");
      return;
    }
    if (lineItems.some((item) => !/^\d+$/.test(item.productId))) {
      setError("Every product ID must be the numeric ID from list_products.");
      return;
    }
    if (
      lineItems.some(
        (item) => !Number.isInteger(item.quantity) || item.quantity < 1,
      )
    ) {
      setError("Every quantity must be a whole number of 1 or more.");
      return;
    }

    const duplicate = lineItems.find(
      (item, index) =>
        lineItems.findIndex((other) => other.productId === item.productId) !==
        index,
    );
    if (duplicate) {
      setError("Each product can appear once. Combine its quantity instead.");
      return;
    }

    setSubmitting(true);
    try {
      const result = await app.callServerTool({
        name: "create_order",
        arguments: { customerId: customerId.trim(), items: lineItems },
      });
      const read = readToolResult(result);
      if (!read.ok) {
        setError(read.error);
        return;
      }
      const order = readCreatedOrder(read.data);
      if (!order) {
        setError("The server did not confirm the new order.");
        return;
      }
      setCreated(order);
      setItems(emptyItems());
      setCustomerId("");
    } catch {
      setError("The order could not be created. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  function startAnother() {
    setCreated(null);
    setError(null);
    setItems(emptyItems());
    setCustomerId("");
  }

  if (created) {
    const amount = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: created.currency,
    }).format(created.totalAmount);
    return (
      <section className="card" aria-labelledby="order-done-title">
        <h2 id="order-done-title">Order created</h2>
        <p className="notice notice-success" role="status">
          Order {created.id} is confirmed: {created.itemCount} line item
          {created.itemCount === 1 ? "" : "s"}, total {amount}.
        </p>
        <button type="button" className="primary" onClick={startAnother}>
          Create another order
        </button>
      </section>
    );
  }

  return (
    <section className="card" aria-labelledby="order-form-title">
      <h2 id="order-form-title">Create an order</h2>
      <p className="sub">
        Use the customer and product IDs the assistant lists for your company.
        Prices come from the current product records, not from this form.
      </p>

      {error && (
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate>
        <div className="field">
          <label htmlFor="customer-id">Customer ID</label>
          <input
            id="customer-id"
            name="customerId"
            inputMode="numeric"
            autoComplete="off"
            value={customerId}
            onChange={(event) => setCustomerId(event.target.value)}
            disabled={submitting}
            required
          />
          <p className="hint">Ask the assistant for the customer list if you need an ID.</p>
        </div>

        <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
          <legend style={{ fontWeight: 600, marginBottom: 4 }}>Products</legend>
          {items.map((item, index) => (
            <div className="line-item" key={index}>
              <label className="sr-only" htmlFor={`product-${index}`}>
                Product ID for line {index + 1}
              </label>
              <input
                id={`product-${index}`}
                name={`productId-${index}`}
                inputMode="numeric"
                autoComplete="off"
                placeholder="Product ID"
                value={item.productId}
                onChange={(event) =>
                  updateItem(index, { productId: event.target.value })
                }
                disabled={submitting}
              />
              <label className="sr-only" htmlFor={`quantity-${index}`}>
                Quantity for line {index + 1}
              </label>
              <input
                id={`quantity-${index}`}
                name={`quantity-${index}`}
                type="number"
                min="1"
                step="1"
                value={item.quantity}
                onChange={(event) =>
                  updateItem(index, { quantity: event.target.value })
                }
                disabled={submitting}
              />
              <button
                type="button"
                onClick={() =>
                  setItems((current) =>
                    current.length > 1
                      ? current.filter((_, position) => position !== index)
                      : current,
                  )
                }
                disabled={submitting || items.length === 1}
              >
                Remove
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() => setItems((current) => [...current, { productId: "", quantity: "1" }])}
            disabled={submitting || items.length >= 50}
          >
            Add another product
          </button>
          <p className="hint">
            Find product IDs with the assistant's product list. Each product once.
          </p>
        </fieldset>

        <div className="actions">
          <button type="submit" className="primary" disabled={submitting}>
            {submitting ? "Creating…" : "Create order"}
          </button>
        </div>
      </form>
    </section>
  );
}

const container = document.getElementById("root") ?? document.body;
createRoot(container).render(<OrderFormWidget />);
