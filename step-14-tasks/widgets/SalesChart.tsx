import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { readChart, type Chart } from "./contracts";
import {
  applyHostContext,
  createApp,
  readToolResult,
  watchHostContext,
} from "./shared";

const currency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 2,
});

const number = new Intl.NumberFormat("en-US");

function formatValue(chart: Chart, value: number): string {
  return chart.format === "currency" ? currency.format(value) : number.format(value);
}

function SalesChartWidget() {
  const [app] = useState(() => createApp("StockroomSalesChart"));
  const [chart, setChart] = useState<Chart | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const stopWatching = watchHostContext(app);

    const onToolResult = (result: unknown) => {
      const read = readToolResult(result);
      if (!read.ok) {
        setError(read.error);
        setLoading(false);
        return;
      }
      const next = readChart(read.data);
      if (!next) {
        setError("The sales result did not include chart data.");
        setLoading(false);
        return;
      }
      setChart(next);
      setError(null);
      setLoading(false);
    };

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

  if (loading) {
    return (
      <section className="card">
        <p className="loading">Loading chart…</p>
      </section>
    );
  }

  if (error) {
    return (
      <section className="card">
        <h2>Sales summary</h2>
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      </section>
    );
  }

  if (!chart || chart.points.length === 0) {
    return (
      <section className="card">
        <h2>Sales summary</h2>
        <p className="empty">No sales data to chart for that period.</p>
      </section>
    );
  }

  const max = Math.max(...chart.points.map((point) => point.value), 0);
  const summary = chart.points
    .map((point) => `${point.label}: ${formatValue(chart, point.value)}`)
    .join("; ");

  return (
    <section className="card" aria-labelledby="chart-title">
      <h2 id="chart-title">{chart.description}</h2>
      <p className="sub">
        Grouped by {chart.groupBy || "value"} · {chart.points.length} point
        {chart.points.length === 1 ? "" : "s"} · total {formatValue(chart, chart.total)}
      </p>

      <ul className="bars" aria-label={`Chart of ${chart.valueColumn} by ${chart.groupBy}`}>
        {chart.points.map((point) => (
          <li className="bar-row" key={`${point.label}-${point.value}`}>
            <span className="bar-label">{point.label}</span>
            <span className="bar-track" aria-hidden="true">
              <span
                className="bar-fill"
                style={{ width: max > 0 ? `${(point.value / max) * 100}%` : "0%" }}
              />
            </span>
            <span className="bar-value">{formatValue(chart, point.value)}</span>
          </li>
        ))}
      </ul>
      <p className="sr-only">{summary}</p>

      <details>
        <summary>Show the numbers as a table</summary>
        <table>
          <caption className="sr-only">
            The same values as the chart, written out.
          </caption>
          <thead>
            <tr>
              <th scope="col">{chart.groupBy || "Group"}</th>
              <th scope="col" className="numeric">
                {chart.valueColumn}
              </th>
            </tr>
          </thead>
          <tbody>
            {chart.points.map((point) => (
              <tr key={`row-${point.label}-${point.value}`}>
                <td>{point.label}</td>
                <td className="numeric">{formatValue(chart, point.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </section>
  );
}

const container = document.getElementById("root") ?? document.body;
createRoot(container).render(<SalesChartWidget />);
