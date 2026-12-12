import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { readOrders, type Order } from "./contracts";
import {
  applyHostContext,
  createApp,
  readToolResult,
  watchHostContext,
} from "./shared";

const currency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

function formatDate(value: string): string {
  if (!value) return "—";
  // Postgres text timestamps use a space before the time; make them ISO.
  const parsed = new Date(value.includes(" ") ? value.replace(" ", "T") : value);
  return Number.isNaN(parsed.getTime())
    ? value
    : parsed.toLocaleDateString("en-US", {
        year: "numeric",
        month: "short",
        day: "numeric",
      });
}

function statusLabel(status: string): string {
  return status ? status.charAt(0).toUpperCase() + status.slice(1) : "Unknown";
}

function OrdersTableWidget() {
  const [app] = useState(() => createApp("StockroomOrdersTable"));
  const [orders, setOrders] = useState<Order[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined]);
  const [pageIndex, setPageIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const stopWatching = watchHostContext(app);

    const applyResult = (result: unknown) => {
      const read = readToolResult(result);
      if (!read.ok) {
        setError(read.error);
        setLoading(false);
        return;
      }
      const page = readOrders(read.data);
      if (!page) {
        setError("The orders result was not in the expected shape.");
        setLoading(false);
        return;
      }
      setError(null);
      setOrders(page.orders);
      setTotal(page.total);
      setNextCursor(page.nextCursor);
      setLoading(false);
    };

    const onToolResult = (result: unknown) => applyResult(result);
    app.addEventListener("toolresult", onToolResult);

    app
      .connect()
      .then(() => applyHostContext(app.getHostContext()))
      .catch(() => {
        setError("This widget could not connect to the chat host.");
        setLoading(false);
      });

    return () => {
      app.removeEventListener("toolresult", onToolResult);
      stopWatching();
    };
  }, [app]);

  async function loadPage(cursor: string | undefined) {
    setLoading(true);
    try {
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: cursor ? { cursor } : {},
      });
      const read = readToolResult(result);
      if (!read.ok) {
        setError(read.error);
        return;
      }
      const page = readOrders(read.data);
      if (!page) {
        setError("The orders result was not in the expected shape.");
        return;
      }
      setError(null);
      setOrders(page.orders);
      setTotal(page.total);
      setNextCursor(page.nextCursor);
    } catch {
      setError("The next page of orders could not be loaded.");
    } finally {
      setLoading(false);
    }
  }

  async function goNext() {
    if (!nextCursor || loading) return;
    const cursor = nextCursor;
    setCursors((previous) => [...previous.slice(0, pageIndex + 1), cursor]);
    setPageIndex((index) => index + 1);
    await loadPage(cursor);
  }

  async function goPrevious() {
    if (pageIndex === 0 || loading) return;
    const target = pageIndex - 1;
    setPageIndex(target);
    await loadPage(cursors[target]);
  }

  return (
    <section className="card" aria-labelledby="orders-title">
      <h2 id="orders-title">Orders</h2>
      <p className="sub">
        {loading
          ? "Loading orders…"
          : `Showing ${orders.length} of ${total} order${total === 1 ? "" : "s"} for your company.`}
      </p>

      {error && (
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      )}

      {!error && (
        <>
          <table>
            <caption className="sr-only">
              Orders for your company. Status is written out, not shown by colour
              alone.
            </caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Customer</th>
                <th scope="col">Status</th>
                <th scope="col" className="numeric">
                  Total
                </th>
                <th scope="col" className="numeric">
                  Items
                </th>
                <th scope="col">Date</th>
              </tr>
            </thead>
            <tbody>
              {orders.length === 0 ? (
                <tr>
                  <td colSpan={6} className="empty">
                    No orders match that request.
                  </td>
                </tr>
              ) : (
                orders.map((order) => (
                  <tr key={order.id}>
                    <td>{order.id}</td>
                    <td>{order.customerName}</td>
                    <td>
                      <span className={`badge badge-${order.status}`}>
                        {statusLabel(order.status)}
                      </span>
                    </td>
                    <td className="numeric">{currency.format(order.totalAmount)}</td>
                    <td className="numeric">{order.itemCount}</td>
                    <td>{formatDate(order.orderDate)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>

          <div className="pager">
            <button
              type="button"
              onClick={goPrevious}
              disabled={pageIndex === 0 || loading}
            >
              Previous
            </button>
            <span className="spacer" />
            <button type="button" onClick={goNext} disabled={!nextCursor || loading}>
              {loading ? "Loading…" : "Next"}
            </button>
          </div>
        </>
      )}
    </section>
  );
}

const container = document.getElementById("root") ?? document.body;
createRoot(container).render(<OrdersTableWidget />);
