export default function reviewPanel(host) {
  const { ui, mount } = host;
  let visible = false;

  const openReview = key => host.navigate(host.tool, "reviews", { key });
  const back = () => host.navigate(host.tool, "reviews");
  const dispose = (id, as, reason) => host.action({ action: "resolve", id, as, ...(reason ? { reason } : {}) });
  const gateTone = gate => gate === "pass" ? "ok" : gate === "blocked" ? "err" : "neutral";

  function findingDetails(finding) {
    const actions = finding.canResolve ? [
      ui.button("Mark fixed", () => dispose(finding.key, "fixed")),
      ui.h("details", {}, ui.h("summary", {}, "Mark false positive"),
        ui.form([{ name: "reason", label: "Rationale", required: true }], { label: "Preview disposition" },
          ({ reason }) => dispose(finding.key, "false_positive", reason))),
      ui.h("details", {}, ui.h("summary", {}, "Accept finding"),
        ui.form([{ name: "reason", label: "Rationale", required: true }], { label: "Preview disposition" },
          ({ reason }) => dispose(finding.key, "accepted", reason))),
    ] : [];
    return ui.h("section", {},
      ui.h("h3", {}, finding.id),
      ui.h("p", {}, [finding.blocking ? "Blocking" : finding.severity === "important" ? "Important" : "Advisory", finding.disposition, finding.path]
        .filter(Boolean).join(" · ")),
      finding.anchorStatus ? ui.chip(`Anchor: ${finding.anchorStatus}`, "neutral") : null,
      finding.text ? ui.h("pre", {}, finding.text) : null,
      finding.excerpt ? ui.h("section", {},
        ui.h("p", {}, `Reviewed lines ${finding.excerpt.startLine}–${finding.excerpt.endLine}`),
        ui.h("pre", {}, finding.excerpt.text),
        finding.excerpt.shortened ? ui.h("p", {}, "Excerpt shortened.") : null,
      ) : null,
      ...actions,
    );
  }

  function detail(review) {
    const { coverage, findings } = review;
    return ui.detail({
      kind: "Review", title: review.head, summary: review.project,
      state: { text: review.gate, tone: gateTone(review.gate) },
      actions: [ui.button("Back to reviews", back)],
      provenance: [
        { label: "Reviewer", value: `${review.reviewer} (${review.model})` },
        { label: "PR", value: review.pr === undefined ? "None" : String(review.pr) },
        { label: "Open blocking", value: String(review.openBlocking) },
      ],
      sections: [
        ...(review.sameFamilyFallback ? [{ title: "Reviewer selection", body: ui.chip("Same-family fallback", "warn"), open: true }] : []),
        { title: "Coverage", open: true, body: ui.h("ul", {},
          ...coverage.reviewed.map(path => ui.h("li", {}, `Reviewed: ${path}`)),
          ...coverage.skipped.map(({ path, reason }) => ui.h("li", {}, `Skipped: ${path} (${reason})`))) },
        { title: "Findings", open: true, body: findings.length
          ? ui.h("div", {}, ...findings.map(findingDetails))
          : ui.empty("No findings recorded") },
      ],
    });
  }

  host.onSnapshot(data => {
    if (!visible) return;
    if (data.detail) {
      mount.replaceChildren(data.detail.unavailable
        ? ui.h("section", {}, ui.notice(data.detail.message, "err"), ui.button("Back to reviews", back))
        : detail(data.detail));
      return;
    }
    const rows = data.rows ?? [];
    mount.replaceChildren(rows.length ? ui.rows(rows, row => row.unavailable ? ui.row({
      title: row.project, sub: row.message, chip: { text: "Unavailable", tone: "err" },
      onOpen: () => openReview(row.key),
    }) : ui.row({
      title: `${row.project} · ${row.head}`,
      sub: [
        row.pr === undefined ? "No PR" : `PR ${row.pr}`,
        `${row.reviewer} (${row.model})`,
        `${row.openBlocking} open blocking`,
      ].join(" · "),
      chip: { text: row.gate, tone: gateTone(row.gate) },
      verbs: row.sameFamilyFallback ? [ui.chip("Same-family fallback", "warn")] : [],
      onOpen: () => openReview(row.key),
    })) : ui.empty("No recorded reviews", "Record a review with arev to see it here."));
  });

  return {
    show() { visible = true; mount.replaceChildren(ui.notice("Loading reviews")); },
    hide() { visible = false; },
    destroy() { visible = false; mount.replaceChildren(); },
  };
}
