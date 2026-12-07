const el = id => document.getElementById(id);
const buttons = Array.from(document.querySelectorAll("[data-action]"));
let state;
let busy = false;
function records(id, rows) {
  el(id).replaceChildren(...rows.map(row => {
    const entry = document.createElement("li");
    entry.textContent = row;
    return entry;
  }));
}
function controls() {
  for (const button of buttons) {
    const phase = state?.phase;
    const actions = {
      start: phase === "source",
      batch: phase === "dual" && state.cursor < state.ceiling,
      drift: phase === "dual" && state.target > 0,
      repair: phase === "dual" && state.cursor >= state.ceiling && state.parity.count > 0,
      cutover: phase === "dual" && state.cursor >= state.ceiling,
      append: !!state, revise: !!state,
    };
    button.disabled = busy || !actions[button.dataset.action];
  }
}
function show(latest) {
  state = latest;
  for (const phase of document.querySelectorAll("[data-phase]")) {
    if (phase.dataset.phase === latest.phase) phase.setAttribute("aria-current","step");
    else phase.removeAttribute("aria-current");
  }
  el("legacy").textContent = latest.source;
  el("target").textContent = latest.target;
  el("customers").textContent = latest.customers;
  el("checkpoint").textContent = latest.ceiling ? latest.cursor + " / " + latest.ceiling : "Waiting to start";
  el("progress").max = latest.ceiling || 1;
  el("progress").value = latest.cursor;
  const checkpointOpen = latest.phase !== "target" && (latest.phase === "source" || latest.cursor < latest.ceiling);
  const hasDifferences = (latest.parity?.count ?? 0) > 0;
  el("verification").dataset.state = checkpointOpen ? "pending" : hasDifferences ? "failed" : "ready";
  const nextStep = latest.phase === "source" ? "Enable dual writes to capture new orders while the backfill runs."
    : latest.phase === "target" ? "Cutover complete. New orders now write to the normalized schema."
    : checkpointOpen ? "Run the next batch to advance the backfill checkpoint."
    : hasDifferences ? "Repair the differences before switching schemas."
    : "Parity verified. The new schema is ready for cutover.";
  el("next-step").textContent = nextStep;
  el("parity").textContent = latest.parity === null
    ? "Passed at cutover. New writes now go to the normalized schema."
    : latest.parity.count ? latest.parity.count + (latest.parity.count === 1 ? " order differs." : " orders differ.")
    : "All source and target orders match.";
  records("differences", latest.parity?.examples.map(row => "Order " + row.order_id + " · " + row.problem) ?? []);
  records("events", latest.recent.map(row => row.detail));
  el("workbench").hidden = false;
}
async function run(action) {
  if (busy) return;
  busy = true;
  controls();
  const message = el("message");
  message.dataset.error = "false";
  message.textContent = action ? "Applying change…" : "Opening the local database…";
  try {
    const batch = el("batch").valueAsNumber;
    if (action === "batch" && !el("batch").reportValidity()) {
      throw new Error("Enter a batch size from 1 to 100.");
    }
    const response = await fetch(action ? "/api/action" : "/api/state", action ? {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify(action === "batch" ? {action, batch} : {action}),
    } : undefined);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    show(result);
    message.textContent = action ? result.recent[0].detail : "Database ready.";
  } catch (error) {
    message.dataset.error = "true";
    message.textContent = error.message;
  } finally {
    busy = false;
    controls();
  }
}
for (const button of buttons) button.addEventListener("click", () => run(button.dataset.action));
run();
