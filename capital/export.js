(() => {
  "use strict";

  const translations = DUKAN_DATA.translations;

  async function getLanguage() {
    return window.DukanPulseApi.getLanguage();
  }

  async function translate(key) {
    const language = await getLanguage();
    return translations[language][key] || translations.en[key] || key;
  }

  async function getSnapshot() {
    if (!window.DukanPulseApi || typeof window.DukanPulseApi.getExportData !== "function") {
      throw new Error("DukanPulse data services are not available.");
    }
    return window.DukanPulseApi.getExportData();
  }

  function csvCell(value) {
    const text = String(value ?? "");
    const formulaSafeText = /^[\t\r\n]/.test(text) || /^[\u0000-\u0020]*[=+\-@]/.test(text)
      ? `'${text}`
      : text;
    return `"${formulaSafeText.replace(/"/g, '""')}"`;
  }

  function createCsv(snapshot) {
    const rows = [
      ["Date", "Stall", "Role", "Metric", "Value"],
      [snapshot.date, snapshot.stallName, snapshot.role, "Cash", snapshot.cash],
      [snapshot.date, snapshot.stallName, snapshot.role, "UPI", snapshot.upi],
      [snapshot.date, snapshot.stallName, snapshot.role, "Revenue", snapshot.revenue],
      [snapshot.date, snapshot.stallName, snapshot.role, "Costs", snapshot.costs],
      [snapshot.date, snapshot.stallName, snapshot.role, "Net profit", snapshot.netProfit],
      [snapshot.date, snapshot.stallName, snapshot.role, "Orders", snapshot.orders],
      ...snapshot.items.map((item) => [
        snapshot.date, snapshot.stallName, snapshot.role, `Stock: ${item.name}`, item.stock
      ])
    ];
    return `\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}`;
  }

  function setStatus(message) {
    const status = document.querySelector("#export-status");
    if (status) status.textContent = message;
  }

  async function exportCsv() {
    try {
      const snapshot = await getSnapshot();
      const blob = new Blob([createCsv(snapshot)], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `dukanpulse-summary-${snapshot.date}.csv`;
      link.hidden = true;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus(await translate("exportComplete"));
    } catch (error) {
      console.error("Could not export the DukanPulse summary.", error);
      setStatus(await translate("exportFailed"));
    }
  }

  async function createReorderMessage(snapshot) {
    const language = await getLanguage();
    const text = (key) => translations[language][key] || translations.en[key] || key;
    const lowStock = snapshot.items.filter((item) => item.stock <= item.threshold);
    if (!lowStock.length) return text("noItemsToReorder");
    const lines = lowStock.map((item) => `- ${item.name}: ${item.stock} ${text("stockRemaining")}`);
    return `${text("reorderGreeting").replace("{stall}", snapshot.stallName || text("yourStall"))}\n\n${lines.join("\n")}\n\n${text("reorderClosing")}`;
  }

  async function copyReorderMessage() {
    try {
      const [snapshot, language] = await Promise.all([getSnapshot(), getLanguage()]);
      const message = await createReorderMessage(snapshot);
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        try {
          await navigator.clipboard.writeText(message);
        } catch (clipboardError) {
          const field = document.createElement("textarea");
          field.value = message;
          field.setAttribute("readonly", "");
          field.style.position = "fixed";
          field.style.opacity = "0";
          document.body.append(field);
          field.select();
          const copied = document.execCommand("copy");
          field.remove();
          if (!copied) throw clipboardError;
        }
      } else {
        const field = document.createElement("textarea");
        field.value = message;
        field.setAttribute("readonly", "");
        field.style.position = "fixed";
        field.style.opacity = "0";
        document.body.append(field);
        field.select();
        const copied = document.execCommand("copy");
        field.remove();
        if (!copied) throw new Error("Clipboard access is unavailable.");
      }
      setStatus(translations[language].reorderCopied || translations.en.reorderCopied);
    } catch (error) {
      console.error("Could not copy the DukanPulse reorder message.", error);
      setStatus(await translate("copyFailed"));
    }
  }

  window.DukanCapitalExport = {
    createCsv,
    createReorderMessage,
    exportCsv,
    copyReorderMessage
  };

  const csvButton = document.querySelector("#export-summary-csv");
  if (csvButton) csvButton.addEventListener("click", exportCsv);
  const reorderButton = document.querySelector("#copy-reorder-message");
  if (reorderButton) reorderButton.addEventListener("click", copyReorderMessage);
})();
