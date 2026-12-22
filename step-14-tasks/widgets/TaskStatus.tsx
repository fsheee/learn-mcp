import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { readTaskStatus, type TaskStatus } from "./contracts";
import {
  applyHostContext,
  createApp,
  readToolResult,
  watchHostContext,
} from "./shared";

function TaskStatusWidget() {
  const [app] = useState(() => createApp("StockroomTaskStatus"));
  const [task, setTask] = useState<TaskStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [cancelling, setCancelling] = useState(false);

  useEffect(() => {
    const stopWatching = watchHostContext(app);

    const onToolResult = (result: unknown) => {
      const read = readToolResult(result);
      if (!read.ok) {
        setError(read.error);
        setLoading(false);
        return;
      }
      const next = readTaskStatus(read.data);
      if (!next) {
        setError("The result did not include task status data.");
        setLoading(false);
        return;
      }
      setTask(next);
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

  const handleCancel = async () => {
    if (!task) return;
    setCancelling(true);
    try {
      // Call tasks/cancel via app.callServerTool or similar if supported,
      // or invoke server tool. Since it's MCP Tasks extension, we can try calling cancel.
      // But typically widgets invoke tools. Let's call tasks/cancel or cancel_sales_report.
      await app.callServerTool({ name: "tasks/cancel", arguments: { taskId: task.id } });
      setTask((prev) => (prev ? { ...prev, status: "cancelled" } : null));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Failed to cancel task");
    } finally {
      setCancelling(false);
    }
  };

  if (loading) {
    return (
      <section className="card">
        <p className="loading">Loading task status…</p>
      </section>
    );
  }

  if (error) {
    return (
      <section className="card">
        <h2>Sales Report Task</h2>
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      </section>
    );
  }

  if (!task) {
    return (
      <section className="card">
        <h2>Sales Report Task</h2>
        <p className="empty">No task information found.</p>
      </section>
    );
  }

  return (
    <section className="card" aria-labelledby="task-title">
      <h2 id="task-title">Sales Report Task</h2>
      <p className="sub">
        Task ID: <code style={{ userSelect: "all" }}>{task.id}</code> · Status:{" "}
        <strong>{task.status}</strong>
      </p>

      <div style={{ margin: "1rem 0" }}>
        <div
          style={{
            background: "var(--color-bg-secondary, #eee)",
            borderRadius: "4px",
            overflow: "hidden",
            height: "12px",
          }}
        >
          <div
            style={{
              width: `${Math.min(Math.max(task.progress, 0), 100)}%`,
              background: task.status === "failed" ? "#d32f2f" : task.status === "completed" ? "#2e7d32" : "#1976d2",
              height: "100%",
              transition: "width 0.3s ease",
            }}
          />
        </div>
        <p style={{ fontSize: "0.85rem", marginTop: "0.25rem", textAlign: "right" }}>
          {task.progress}% complete
        </p>
      </div>

      {task.summary && (
        <div style={{ marginTop: "1rem", padding: "0.75rem", background: "var(--color-bg-secondary, #f9f9f9)", borderRadius: "6px" }}>
          <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{task.summary}</p>
        </div>
      )}

      {task.needsConfirmation && task.status === "input_required" && (
        <div className="notice notice-warning" style={{ marginTop: "1rem" }}>
          <p>
            <strong>Confirmation required:</strong> This report requests large volumes (estimated {task.estimatedYears?.toFixed(1)} years of data). Please confirm to proceed.
          </p>
        </div>
      )}

      {(task.status === "working" || task.status === "input_required") && (
        <div style={{ marginTop: "1rem", display: "flex", justifyContent: "flex-end" }}>
          <button
            onClick={handleCancel}
            disabled={cancelling}
            style={{
              padding: "0.5rem 1rem",
              background: "#d32f2f",
              color: "#fff",
              border: "none",
              borderRadius: "4px",
              cursor: "pointer",
            }}
          >
            {cancelling ? "Cancelling…" : "Cancel Task"}
          </button>
        </div>
      )}
    </section>
  );
}

const container = document.getElementById("root") ?? document.body;
createRoot(container).render(<TaskStatusWidget />);
