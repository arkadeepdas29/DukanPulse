(() => {
  "use strict";

  const MAX_CURRENCY_AMOUNT = 100000000;
  const $ = (selector, parent = document) => parent.querySelector(selector);
  const $$ = (selector, parent = document) => [...parent.querySelectorAll(selector)];
  const hasFinancePage = Boolean($("#capital-page"));
  let financeSession = null;
  let capitalStore = {};
  let appStateCache = {};
  let requestsByStall = {};
  let currentLanguage = "en";
  let toastTimer = null;
  let reviewingRequestId = null;
  let applicationMode = "vendor";

  function getLanguage() {
    return currentLanguage;
  }

  function t(key) {
    const language = getLanguage();
    return DUKAN_DATA.translations[language][key] ||
      DUKAN_DATA.translations.en[key] || key;
  }

  function formatRupees(amount) {
    return `₹${Number(amount || 0).toLocaleString("en-IN")}`;
  }

  function isValidAmount(value, allowZero = false) {
    const amount = Number(value);
    return Number.isFinite(amount) && (allowZero ? amount >= 0 : amount > 0) &&
      amount <= MAX_CURRENCY_AMOUNT;
  }

  function isValidDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
    const date = new Date(`${value}T00:00:00`);
    return !Number.isNaN(date.getTime()) && localDateKey(date) === value;
  }

  function interpolate(key, values) {
    return Object.entries(values).reduce((text, [name, value]) =>
      text.replace(new RegExp(`\\{${name}\\}`, "g"), String(value)), t(key));
  }

  function localDateKey(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function isToday(timestamp) {
    return Number.isFinite(Number(timestamp)) &&
      localDateKey(new Date(Number(timestamp))) === localDateKey();
  }

  function dateLabel(value) {
    if (!value) return "";
    const date = new Date(`${value}T00:00:00`);
    if (Number.isNaN(date.getTime())) return value;
    const locale = getLanguage() === "hi" ? "hi-IN" : getLanguage() === "bn" ? "bn-IN" : "en-IN";
    return date.toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" });
  }

  function dateTimeLabel(timestamp) {
    const date = new Date(Number(timestamp));
    if (Number.isNaN(date.getTime())) return "";
    const locale = getLanguage() === "hi" ? "hi-IN" : getLanguage() === "bn" ? "bn-IN" : "en-IN";
    return date.toLocaleString(locale, {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit"
    });
  }

  function emptyCapitalData() {
    return { khata: [], expenses: [], drawers: {}, loanTracker: null, ownerApplication: null };
  }

  function getCapitalData(stallId) {
    if (!stallId) return emptyCapitalData();
    let data = capitalStore[stallId];
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      data = emptyCapitalData();
      capitalStore[stallId] = data;
    }
    if (!Array.isArray(data.khata)) data.khata = [];
    if (!Array.isArray(data.expenses)) data.expenses = [];
    if (!data.drawers || typeof data.drawers !== "object" || Array.isArray(data.drawers)) data.drawers = {};
    if (!data.loanTracker || typeof data.loanTracker !== "object") data.loanTracker = null;
    if (!data.ownerApplication || typeof data.ownerApplication !== "object") data.ownerApplication = null;
    return data;
  }

  function loadSession() {
    return financeSession;
  }

  function loadRequests(stallId) {
    return stallId && Array.isArray(requestsByStall[stallId]) ? requestsByStall[stallId] : [];
  }

  function refreshLoanRequestsInBackground(stallId) {
    window.DukanPulseApi.getLoanRequests(stallId).then((requests) => {
      if (!financeSession || financeSession.stallId !== stallId) return;
      requestsByStall[stallId] = requests;
      if (hasFinancePage) renderFinance();
      else renderNotifications();
    }).catch((error) => {
      showToast(window.DukanPulseApi.reportError("loan_read", error));
    });
  }

  function getTodayAdjustments(stallId) {
    const data = getCapitalData(stallId);
    const paidKhataToday = data.khata.filter((entry) => entry.status === "paid" && isToday(entry.paidAt));
    const expensesToday = data.expenses.filter((expense) => isToday(expense.at ?? expense.createdAt));
    return {
      cash: paidKhataToday.filter((entry) => entry.payment === "cash")
        .reduce((sum, entry) => sum + Number(entry.amount || 0), 0),
      upi: paidKhataToday.filter((entry) => entry.payment === "upi")
        .reduce((sum, entry) => sum + Number(entry.amount || 0), 0),
      revenue: paidKhataToday.reduce((sum, entry) => sum + Number(entry.amount || 0), 0),
      expenses: expensesToday.reduce((sum, expense) => sum + Number(expense.amount || 0), 0),
      cashExpenses: expensesToday.filter((expense) => expense.payment === "cash")
        .reduce((sum, expense) => sum + Number(expense.amount || 0), 0),
      paidKhataToday,
      expensesToday
    };
  }

  function readAppState() {
    return appStateCache;
  }

  window.DukanCapital = {
    getTodayAdjustments,
    getExportData: () => window.DukanPulseApi.getExportData(),
    refresh: () => refreshSharedUi(false)
  };

  function getAppMetrics() {
    const appState = readAppState();
    const sales = Array.isArray(appState.sales) ? appState.sales : [];
    const adjustments = getTodayAdjustments(financeSession ? financeSession.stallId : "");
    const cashSales = sales.filter((sale) => sale.payment === "cash")
      .reduce((sum, sale) => sum + Number(sale.price || 0), 0);
    const upiSales = sales.filter((sale) => sale.payment === "upi")
      .reduce((sum, sale) => sum + Number(sale.price || 0), 0);
    const revenue = sales.reduce((sum, sale) => sum + Number(sale.price || 0), 0) + adjustments.revenue;
    const costs = sales.reduce((sum, sale) => sum + Number(sale.cost || 0), 0) + adjustments.expenses;
    return {
      cash: cashSales + adjustments.cash,
      upi: upiSales + adjustments.upi,
      revenue,
      costs,
      orders: sales.length,
      expensesToday: adjustments.expensesToday,
      cashExpenses: adjustments.cashExpenses
    };
  }

  function showToast(message) {
    const toast = $("#capital-toast") || $("#toast");
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add("is-visible");
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toast.classList.remove("is-visible"), 1900);
  }

  function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  async function withBusyButton(button, key, action) {
    if (!button || button.disabled) return;
    const originalText = button.textContent;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.textContent = t(key);
    try {
      return await action();
    } finally {
      button.textContent = originalText;
      button.disabled = false;
      button.removeAttribute("aria-busy");
    }
  }

  function applyTranslations() {
    const language = getLanguage();
    document.documentElement.lang = language;
    $$("[data-i18n]").forEach((element) => {
      if (element.closest("#app-shell") && !hasFinancePage) return;
      element.textContent = t(element.dataset.i18n);
    });
    $$("[data-i18n-aria]").forEach((element) => {
      if (element.closest("#app-shell") && !hasFinancePage) return;
      element.setAttribute("aria-label", t(element.dataset.i18nAria));
    });
    $$(".language-switch button").forEach((button) => {
      const selected = button.dataset.language === language;
      button.classList.toggle("is-selected", selected);
      button.setAttribute("aria-pressed", String(selected));
    });
    if (hasFinancePage) {
      document.title = `DukanPulse — ${t("navCapital")}`;
      renderFinance();
    }
    renderNotifications();
  }

  function setStatus(element, message, statusClass = "") {
    element.className = `capital-status ${statusClass}`.trim();
    element.textContent = message;
  }

  function renderFinance() {
    if (!hasFinancePage) return;
    financeSession = loadSession();
    const warning = $("#capital-auth-warning");
    warning.hidden = Boolean(financeSession);
    $("[data-i18n='capitalSessionRequired']", warning).textContent =
      financeSession ? t("capitalSessionRequired") : t("signInRequired");
    $("#capital-account-badge").hidden = !financeSession || !financeSession.email;
    $("#capital-account-badge").textContent = financeSession ? financeSession.email : "";
    $("#capital-role-wrap").hidden = !financeSession;
    $("#capital-logout").hidden = !financeSession;
    $("#notification-button").hidden = !financeSession;
    $("#capital-role-label").textContent = t(financeSession && financeSession.role === "owner" ? "roleOwner" : "roleVendor");
    $$("#capital-role-options .role-option").forEach((option) => {
      option.setAttribute("aria-selected", String(Boolean(financeSession && option.dataset.role === financeSession.role)));
    });
    $("#capital-shop-name").hidden = !financeSession;
    $("#capital-shop-name").textContent = financeSession
      ? `${financeSession.shopName}${financeSession.vendorName ? ` · ${financeSession.vendorName}` : ""}`
      : "";
    $("#capital-page").hidden = !financeSession;
    if (!financeSession) {
      renderNotifications();
      return;
    }

    const data = getCapitalData(financeSession.stallId);
    const metrics = getAppMetrics();
    const outstanding = data.khata.filter((entry) => entry.status !== "paid")
      .reduce((sum, entry) => sum + Number(entry.amount || 0), 0);
    const netToday = metrics.revenue - metrics.costs;
    $("#capital-outstanding").textContent = formatRupees(outstanding);
    $("#khata-outstanding").textContent = formatRupees(outstanding);
    $("#capital-net-today").textContent = formatRupees(netToday);
    renderKhata(data);
    renderDrawer(data, metrics);
    renderLoanTracker(data, metrics, netToday);
    renderExpenses(metrics.expensesToday);
    renderNotifications();
  }

  function renderKhata(data) {
    const list = $("#khata-list");
    list.replaceChildren();
    const entries = [...data.khata].sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
    if (!entries.length) list.append(makeElement("p", "capital-empty", t("khataEmpty")));
    entries.slice(0, 40).forEach((entry) => {
      const row = makeElement("article", "capital-record");
      const top = makeElement("div", "capital-record-top");
      const details = makeElement("div");
      const paidDetail = entry.status === "paid"
        ? `${t("paidLabel")} · ${t(entry.payment)} · ${dateLabel(localDateKey(new Date(Number(entry.paidAt))))}`
        : `${t("dueLabel")} · ${dateLabel(entry.dueDate)}`;
      details.append(
        makeElement("div", "capital-record-name", entry.name || ""),
        makeElement("div", "capital-record-detail", [entry.phone || "", paidDetail].filter(Boolean).join(" · "))
      );
      top.append(details, makeElement("strong", "capital-record-amount", formatRupees(entry.amount)));
      row.append(top);
      if (entry.status !== "paid") {
        const actions = makeElement("div", "capital-actions");
        const method = document.createElement("select");
        method.setAttribute("aria-label", t("paymentMethod"));
        [["cash", t("cash")], ["upi", t("upi")]].forEach(([value, label]) => {
          const option = document.createElement("option");
          option.value = value;
          option.textContent = label;
          method.append(option);
        });
        const paid = makeElement("button", "capital-button capital-button-green", t("markPaid"));
        paid.type = "button";
        paid.addEventListener("click", () => markKhataPaid(entry.id, method.value));
        actions.append(method, paid);
        row.append(actions);
      } else {
        row.append(makeElement("span", "capital-status capital-status-paid", t("paidLabel")));
      }
      list.append(row);
    });
  }

  function renderDrawer(data, metrics) {
    const drawer = data.drawers[localDateKey()] || { openingCash: 0, actualCash: "" };
    const opening = $("#drawer-opening");
    const actual = $("#drawer-actual");
    if (document.activeElement !== opening) opening.value = drawer.openingCash ?? 0;
    if (document.activeElement !== actual) actual.value = drawer.actualCash ?? "";
    const expected = Number(drawer.openingCash || 0) + metrics.cash - metrics.cashExpenses;
    $("#drawer-expected").textContent = formatRupees(expected);
    const alert = $("#drawer-alert");
    if (drawer.actualCash === "" || drawer.actualCash === null || drawer.actualCash === undefined) {
      setStatus(alert, t("actualCashPrompt"));
      return;
    }
    const difference = Number(drawer.actualCash) - expected;
    if (Math.abs(difference) < 0.005) setStatus(alert, t("cashBalanced"), "capital-status-balanced");
    else if (difference < 0) {
      setStatus(alert, interpolate("cashShortage", { amount: formatRupees(Math.abs(difference)) }), "capital-status-short");
    } else {
      setStatus(alert, interpolate("cashExcess", { amount: formatRupees(difference) }), "capital-status-excess");
    }
  }

  function renderLoanTracker(data, metrics, netToday) {
    const tracker = data.loanTracker;
    const balance = tracker && isValidAmount(tracker.balance, true) ? Number(tracker.balance) : 0;
    const owner = financeSession.role === "owner";
    $("#loan-balance").textContent = formatRupees(balance);
    const status = $("#loan-tracker-status");
    status.textContent = balance > 0 ? t("activeLoanBalance") : t("noActiveLoan");
    status.classList.toggle("capital-status-approved", balance > 0);
    $("#loan-tracker-form").hidden = !owner;
    $("#capital-owner-apply").hidden = !owner;
    $("#capital-vendor-request").hidden = owner;
    if (owner) {
      const balanceInput = $("#loan-tracker-form [name='balance']");
      const emiInput = $("#loan-tracker-form [name='emiDate']");
      if (document.activeElement !== balanceInput) balanceInput.value = tracker ? tracker.balance : 0;
      if (document.activeElement !== emiInput) emiInput.value = tracker ? tracker.emiDate || "" : "";
    }
    const countdown = $("#loan-countdown");
    if (!tracker || balance <= 0 || !tracker.emiDate) countdown.textContent = t("noEmiScheduled");
    else {
      const [year, month, day] = tracker.emiDate.split("-").map(Number);
      const days = Math.round((new Date(year, month - 1, day) - new Date(new Date().setHours(0, 0, 0, 0))) / 86400000);
      countdown.textContent = days === 0 ? t("emiDueToday")
        : days > 0 ? interpolate("emiDueIn", { days })
          : interpolate("emiOverdue", { days: Math.abs(days) });
    }
    const dailyAmount = Math.min(balance, Math.max(0, netToday) * 0.1);
    $("#loan-bucket").textContent = balance <= 0
      ? t("capitalNoActiveLoanHint")
      : dailyAmount > 0
        ? interpolate("loanSetAside", { amount: formatRupees(dailyAmount) })
        : t("loanSetAsideZero");
    const ownerApplication = $("#owner-application-status");
    ownerApplication.hidden = !owner || !data.ownerApplication;
    if (!ownerApplication.hidden) {
      ownerApplication.textContent = `${t("ownerApplicationLogged")} ${formatRupees(data.ownerApplication.amount)} · ${data.ownerApplication.purpose}`;
    }
    const requests = loadRequests(financeSession.stallId);
    const ownRequests = owner ? requests : requests.filter((request) =>
      request.vendorEmail === financeSession.email ||
      request.vendorId === (financeSession.vendorId || financeSession.email));
    const latest = ownRequests.slice().sort((a, b) => Number(b.createdAt) - Number(a.createdAt))[0];
    const vendorStatus = $("#vendor-loan-status");
    vendorStatus.hidden = owner || !latest;
    if (latest) {
      const keys = {
        pending: "loanStatusPending",
        approved: "loanStatusApproved",
        changes_requested: "loanStatusChanges",
        rejected: "loanStatusRejected"
      };
      const classes = {
        approved: "capital-status-approved",
        rejected: "capital-status-rejected",
        changes_requested: "capital-status-changes"
      };
      vendorStatus.className = `application-status capital-status ${classes[latest.status] || ""}`;
      vendorStatus.textContent = t(keys[latest.status] || "loanStatusPending");
      if (latest.ownerNote) vendorStatus.textContent += ` · ${interpolate("ownerNotePrefix", { note: latest.ownerNote })}`;
    }
  }

  function getWastageItems() {
    const deletedIds = new Set(Array.isArray(appStateCache.deletedItemIds) ? appStateCache.deletedItemIds : []);
    const customItems = Array.isArray(appStateCache.customItems) ? appStateCache.customItems : [];
    return [
      ...DUKAN_DATA.items.filter((item) => !deletedIds.has(item.id)),
      ...customItems
    ].filter((item) => item && typeof item.id === "string" && item.names);
  }

  function wastageItemName(itemId) {
    const item = getWastageItems().find((entry) => entry.id === itemId);
    return item ? item.names[currentLanguage] || item.names.en || item.id : itemId;
  }

  function renderWastageItemOptions() {
    const select = $("#wastage-item");
    if (!select) return;
    const selectedId = select.value;
    const placeholder = makeElement("option", "", t("wastageNoItem"));
    placeholder.value = "";
    select.replaceChildren(placeholder);
    getWastageItems().forEach((item) => {
      const names = item.names || {};
      const option = makeElement("option", "", names[currentLanguage] || names.en || item.id);
      option.value = item.id;
      select.append(option);
    });
    if ([...select.options].some((option) => option.value === selectedId)) select.value = selectedId;
  }

  function renderExpenses(expenses) {
    const list = $("#expense-list");
    list.replaceChildren();
    const sorted = expenses.slice().sort((a, b) =>
      Number(b.at ?? b.createdAt) - Number(a.at ?? a.createdAt));
    if (!sorted.length) list.append(makeElement("p", "capital-empty", t("expenseEmpty")));
    sorted.forEach((expense) => {
      const row = makeElement("article", "capital-record");
      const top = makeElement("div", "capital-record-top");
      const category = String(expense.category || "");
      const categoryKey = `${expense.type === "wastage" ? "wastage" : "expense"}${category.charAt(0).toUpperCase()}${category.slice(1)}`;
      const categoryLabel = t(expense.type === "wastage" && !category
        ? "wastageOther" : categoryKey);
      top.append(
        makeElement("div", "capital-record-name", `${categoryLabel}${expense.note ? ` · ${expense.note}` : ""}`),
        makeElement("strong", "capital-record-amount", formatRupees(expense.amount))
      );
      if (expense.type === "wastage") {
        const details = [];
        if (expense.itemId) details.push(wastageItemName(expense.itemId));
        if (expense.quantity !== undefined && expense.quantity !== null && expense.quantity !== "") {
          details.push(interpolate("wastageQuantityValue", { quantity: expense.quantity }));
        }
        if (expense.actorRole === "owner" || expense.actorRole === "vendor") {
          details.push(t(expense.actorRole === "owner" ? "roleOwner" : "roleVendor"));
        }
        row.append(top, makeElement("div", "capital-record-detail", details.join(" · ")));
      } else {
        row.append(top, makeElement("div", "capital-record-detail", t(expense.payment)));
      }
      list.append(row);
    });
  }

  function renderNotifications() {
    const button = $("#notification-button");
    const list = $("#notification-list");
    if (!button || !list) return;
    const session = loadSession();
    button.hidden = !session;
    list.replaceChildren();
    if (!session) {
      list.append(makeElement("p", "capital-empty", t("noNotifications")));
      return;
    }
    const requests = loadRequests(session.stallId);
    const owner = session.role === "owner";
    const visible = owner ? requests : requests.filter((request) =>
      request.vendorEmail === session.email || request.vendorId === (session.vendorId || session.email));
    const unread = owner ? requests.filter((request) => request.status === "pending" && !request.ownerReadAt).length : 0;
    const count = $("#notification-count");
    count.hidden = unread === 0;
    count.textContent = unread > 9 ? "9+" : String(unread);
    button.setAttribute("aria-label", `${t("notificationCentre")}${unread ? ` (${unread})` : ""}`);
    if (!visible.length) {
      list.append(makeElement("p", "capital-empty", t("noNotifications")));
      return;
    }
    const keys = {
      pending: "loanStatusPending",
      approved: "loanStatusApproved",
      changes_requested: "loanStatusChanges",
      rejected: "loanStatusRejected"
    };
    const classes = {
      approved: "capital-status-approved",
      rejected: "capital-status-rejected",
      changes_requested: "capital-status-changes"
    };
    visible.slice().sort((a, b) => Number(b.createdAt) - Number(a.createdAt)).forEach((request) => {
      const card = makeElement("article", "capital-record notification-record");
      card.append(
        makeElement("div", "capital-record-name", owner
          ? request.vendorName || request.vendorEmail || t("vendorNameLabel") : request.purpose),
        makeElement("div", "capital-record-detail", interpolate("requestDetails", {
          amount: formatRupees(request.amount), days: request.repaymentDays
        })),
        makeElement("div", "capital-record-detail", interpolate("requestReason", { reason: request.purpose })),
        makeElement("div", "capital-request-meta",
          `${t(keys[request.status] || "loanStatusPending")} · ${interpolate("notificationTimestamp", {
            date: dateTimeLabel(request.createdAt)
          })}`)
      );
      if (request.note) card.append(makeElement("div", "capital-record-detail", request.note));
      if (request.ownerNote) card.append(makeElement("div", "capital-record-detail",
        interpolate("ownerNotePrefix", { note: request.ownerNote })));
      if (owner && request.status === "pending") {
        const review = makeElement("button", "capital-button capital-button-green", t("reviewApplication"));
        review.type = "button";
        review.addEventListener("click", () => openLoanReview(request));
        card.append(review);
      }
      card.append(makeElement("span", `capital-status ${classes[request.status] || ""}`,
        t(keys[request.status] || "loanStatusPending")));
      list.append(card);
    });
  }

  async function refreshSharedUi(refreshApp = true) {
    financeSession = await window.DukanPulseApi.restoreSession();
    capitalStore = await window.DukanPulseApi.getCapitalStore();
    appStateCache = await window.DukanPulseApi.getAppState();
    currentLanguage = await window.DukanPulseApi.getLanguage();
    if (financeSession) {
      requestsByStall[financeSession.stallId] =
        await window.DukanPulseApi.getLoanRequests(financeSession.stallId);
    }
    if (hasFinancePage) renderFinance();
    else {
      renderNotifications();
      if (refreshApp && window.DukanPulse && typeof window.DukanPulse.refresh === "function") {
        window.DukanPulse.refresh();
      }
    }
  }

  async function persistChange() {
    if (!financeSession || !financeSession.stallId) {
      showToast(t("capitalSessionRequired"));
      return false;
    }
    try {
      capitalStore = await window.DukanPulseApi.saveCapitalData(
        financeSession.stallId, getCapitalData(financeSession.stallId)
      );
      return true;
    } catch (error) {
      const detail = window.DukanPulseApi.reportError("capital_write", error);
      window.DukanPulseApi.getCapitalStore().then((store) => {
        capitalStore = store;
      }).catch((reloadError) => {
        window.DukanPulseApi.reportError("capital_reload", reloadError);
      });
      showToast(detail);
      return false;
    }
  }

  async function markKhataPaid(id, payment) {
    if (!financeSession) return showToast(t("capitalSessionRequired"));
    const entry = getCapitalData(financeSession.stallId).khata.find((record) => record.id === id);
    if (!entry || entry.status === "paid") return;
    entry.status = "paid";
    entry.payment = payment === "upi" ? "upi" : "cash";
    entry.paidAt = Date.now();
    if (!await persistChange()) return;
    renderFinance();
    showToast(t("khataPaidSuccess"));
  }

  async function submitKhata(event) {
    event.preventDefault();
    if (!financeSession) return showToast(t("capitalSessionRequired"));
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const values = new FormData(form);
    const amount = Number(values.get("amount"));
    const name = String(values.get("name") || "").trim();
    const phone = String(values.get("phone") || "").trim();
    const dueDate = String(values.get("dueDate") || "");
    if (!isValidAmount(amount) || !name || name.length > 60 || phone.length > 24 ||
        !isValidDate(dueDate)) return showToast(t("capitalInputInvalid"));
    getCapitalData(financeSession.stallId).khata.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      phone,
      amount,
      dueDate,
      status: "due",
      createdAt: Date.now()
    });
    if (!await persistChange()) return;
    form.reset();
    renderFinance();
    showToast(t("khataSaved"));
  }

  async function submitExpense(event) {
    event.preventDefault();
    if (!financeSession) return showToast(t("capitalSessionRequired"));
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const values = new FormData(form);
    const amount = Number(values.get("amount"));
    const category = String(values.get("category") || "");
    const payment = String(values.get("payment") || "");
    const note = String(values.get("note") || "").trim();
    if (!isValidAmount(amount) || !["gas", "packaging", "oil", "wastage"].includes(category) ||
        !["cash", "upi"].includes(payment) || note.length > 80) {
      return showToast(t("capitalInputInvalid"));
    }
    getCapitalData(financeSession.stallId).expenses.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      category,
      amount,
      payment,
      note,
      at: Date.now()
    });
    if (!await persistChange()) return;
    form.reset();
    renderFinance();
    showToast(t("expenseSaved"));
  }

  async function saveDrawerField(field, value) {
    if (!financeSession) return showToast(t("capitalSessionRequired"));
    const numeric = value === "" && field === "actualCash" ? null : Number(value || 0);
    if (numeric !== null && !isValidAmount(numeric, true)) {
      showToast(t("capitalInputInvalid"));
      return;
    }
    const data = getCapitalData(financeSession.stallId);
    const key = localDateKey();
    const drawer = data.drawers[key] || { openingCash: 0, actualCash: "" };
    if (field === "openingCash") drawer.openingCash = numeric;
    else drawer.actualCash = numeric === null ? "" : numeric;
    data.drawers[key] = drawer;
    if (await persistChange()) renderFinance();
  }

  async function submitLoanTracker(event) {
    event.preventDefault();
    if (!financeSession || financeSession.role !== "owner") return showToast(t("ownerOnly"));
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const values = new FormData(form);
    const balance = Number(values.get("balance"));
    const emiDate = String(values.get("emiDate") || "");
    if (!isValidAmount(balance, true) || !isValidDate(emiDate)) {
      return showToast(t("capitalInputInvalid"));
    }
    getCapitalData(financeSession.stallId).loanTracker = {
      balance,
      emiDate,
      updatedAt: Date.now()
    };
    if (!await persistChange()) return;
    renderFinance();
    showToast(t("trackerSaved"));
  }

  function openLoanApplication(mode) {
    if (!financeSession) return showToast(t("capitalSessionRequired"));
    if (!["owner", "vendor"].includes(mode) ||
        (mode === "owner" && financeSession.role !== "owner") ||
        (mode === "vendor" && financeSession.role !== "vendor")) {
      return showToast(t("ownerOnly"));
    }
    applicationMode = mode;
    const owner = mode === "owner";
    $("#loan-application-title").textContent = t(owner ? "applyForLoan" : "requestLoan");
    $("#loan-application-context").textContent = owner ? t("ownerApplicationLogged") : "";
    $("#loan-application-form [name='note']").parentElement.querySelector("span").textContent =
      t(owner ? "ownerNote" : "vendorNote");
    $("#loan-application-error").hidden = true;
    $("#loan-application-form").reset();
    $("#loan-application-modal").hidden = false;
    $("#loan-application-form [name='amount']").focus();
  }

  async function submitLoanApplication(event) {
    event.preventDefault();
    if (!financeSession) return showToast(t("capitalSessionRequired"));
    if ((applicationMode === "owner" && financeSession.role !== "owner") ||
        (applicationMode === "vendor" && financeSession.role !== "vendor") ||
        !["owner", "vendor"].includes(applicationMode)) return showToast(t("ownerOnly"));
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const values = new FormData(form);
    const amount = Number(values.get("amount"));
    const purpose = String(values.get("purpose") || "").trim();
    const repaymentDays = Number(values.get("repaymentDays"));
    const note = String(values.get("note") || "").trim();
    if (!Number.isSafeInteger(amount) || !isValidAmount(amount) ||
        ![30, 60, 90].includes(repaymentDays) || purpose.length > 120 || note.length > 240) {
      $("#loan-application-error").textContent = t("capitalInputInvalid");
      $("#loan-application-error").hidden = false;
      return;
    }
    if (!purpose) {
      $("#loan-application-error").textContent = t("loanPurposeRequired");
      $("#loan-application-error").hidden = false;
      return;
    }
    await withBusyButton($('button[type="submit"]', form), "saving", async () => {
      try {
        const now = Date.now();
        const request = {
          id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
          vendorId: financeSession.vendorId || financeSession.email,
          vendorEmail: financeSession.email,
          vendorName: financeSession.vendorName || financeSession.accountName || financeSession.email,
          amount,
          purpose,
          repaymentDays,
          note,
          status: "pending",
          createdAt: now
        };
        if (applicationMode === "owner") {
          getCapitalData(financeSession.stallId).ownerApplication = { ...request, status: "local_application" };
          if (!await persistChange()) return;
          showToast(t("ownerApplicationLogged"));
        } else {
          const savedRequest = await window.DukanPulseApi.submitLoanRequest(financeSession.stallId, request);
          requestsByStall[financeSession.stallId] =
            [savedRequest, ...loadRequests(financeSession.stallId)];
          closeOverlay("#loan-application-modal");
          renderFinance();
          showToast(t("loanRequestSaved"));
          refreshLoanRequestsInBackground(financeSession.stallId);
          return;
        }
        closeOverlay("#loan-application-modal");
        renderFinance();
      } catch (error) {
        showToast(window.DukanPulseApi.reportError("loan_submit", error));
      }
    });
  }

  function openLoanReview(request) {
    if (!financeSession || financeSession.role !== "owner" || !request ||
        typeof request.id !== "string") return;
    const currentRequest = loadRequests(financeSession.stallId)
      .find((entry) => entry.id === request.id && entry.status === "pending");
    if (!currentRequest) return;
    reviewingRequestId = currentRequest.id;
    $("#loan-review-summary").textContent =
      `${currentRequest.vendorName || currentRequest.vendorEmail || t("vendorNameLabel")} · ${formatRupees(currentRequest.amount)} · ${currentRequest.purpose}`;
    $("#loan-review-note").value = "";
    $("#loan-review-modal").hidden = false;
    $("#loan-review-note").focus();
  }

  async function updateLoanRequest(status, button) {
    if (!financeSession || financeSession.role !== "owner" || !reviewingRequestId ||
        !["approved", "changes_requested", "rejected"].includes(status)) return;
    const request = loadRequests(financeSession.stallId)
      .find((entry) => entry.id === reviewingRequestId);
    if (!request || request.status !== "pending") {
      closeOverlay("#loan-review-modal");
      await refreshSharedUi();
      return;
    }
    const ownerNote = $("#loan-review-note").value.trim();
    if (ownerNote.length > 240) return showToast(t("capitalInputInvalid"));
    await withBusyButton(button, "saving", async () => {
      try {
        const reviewed = await window.DukanPulseApi.reviewLoanRequest(
          financeSession.stallId, reviewingRequestId, status, ownerNote
        );
        requestsByStall[financeSession.stallId] =
          loadRequests(financeSession.stallId).map((request) =>
            request.id === reviewed.id ? reviewed : request);
        closeOverlay("#loan-review-modal");
        renderFinance();
        showToast(t("loanReviewUpdated"));
        refreshLoanRequestsInBackground(financeSession.stallId);
      } catch (error) {
        showToast(window.DukanPulseApi.reportError("loan_review", error));
      }
    });
  }

  function closeOverlay(selector) {
    const overlay = $(selector);
    if (overlay) overlay.hidden = true;
    if (selector === "#loan-review-modal") reviewingRequestId = null;
  }

  function closeWastageModal(restoreFocus) {
    const modal = $("#wastage-modal");
    if (modal) modal.hidden = true;
    if (restoreFocus && $("#wastage-open")) $("#wastage-open").focus();
  }

  async function openWastageModal() {
    if (!financeSession) {
      try {
        await refreshSharedUi(false);
      } catch (error) {
        showToast(window.DukanPulseApi.reportError("capital_refresh", error));
        return;
      }
    }
    if (!financeSession) return showToast(t("capitalSessionRequired"));
    renderWastageItemOptions();
    const form = $("#wastage-form");
    form.reset();
    $("#wastage-modal").hidden = false;
    form.querySelector("[name='category']").focus();
  }

  async function submitWastage(event) {
    event.preventDefault();
    if (!financeSession) return showToast(t("capitalSessionRequired"));
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const values = new FormData(form);
    const category = String(values.get("category") || "");
    const itemId = String(values.get("itemId") || "");
    const quantityText = String(values.get("quantity") || "").trim();
    const quantity = quantityText ? Number(quantityText) : undefined;
    const amount = Number(values.get("amount"));
    const note = String(values.get("note") || "").trim();
    const item = itemId && getWastageItems().find((entry) => entry.id === itemId);
    if (!["spoilage", "unsold", "damaged", "other"].includes(category) ||
        (itemId && !item) || !Number.isFinite(amount) || amount < 0 ||
        amount > MAX_CURRENCY_AMOUNT ||
        (quantity !== undefined && (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1000000)) ||
        note.length > 160) {
      return showToast(t("capitalInputInvalid"));
    }
    const entry = { category, amount, note };
    if (item) entry.itemId = item.id;
    if (quantity !== undefined) entry.quantity = quantity;
    const submitButton = form.querySelector("button[type='submit']");
    try {
      await withBusyButton(submitButton, "saving", async () => {
        await window.DukanPulseApi.recordWastage(entry);
        form.reset();
        closeWastageModal(true);
        showToast(t("wastageSaved"));
        refreshSharedUi(true).catch((error) => {
          showToast(window.DukanPulseApi.reportError("wastage_refresh", error));
        });
      });
    } catch (error) {
      showToast(window.DukanPulseApi.reportError("wastage_write", error));
    }
  }

  function initializeWastage() {
    const trigger = $("#wastage-open");
    if (!trigger) return;
    const modal = $("#wastage-modal");
    trigger.addEventListener("click", openWastageModal);
    $("#wastage-form").addEventListener("submit", submitWastage);
    $("#wastage-close").addEventListener("click", () => closeWastageModal(true));
    $("#wastage-cancel").addEventListener("click", () => closeWastageModal(true));
    modal.addEventListener("click", (event) => {
      if (event.target === modal) closeWastageModal(true);
    });
  }

  async function openNotificationCentre() {
    const drawer = $("#notification-drawer");
    if (!drawer) return;
    drawer.hidden = false;
    $("#notification-button").setAttribute("aria-expanded", "true");
    const session = loadSession();
    if (session && session.role === "owner") {
      try {
        requestsByStall[session.stallId] =
          await window.DukanPulseApi.markLoanRequestsRead(session.stallId);
      } catch (error) {
        showToast(window.DukanPulseApi.reportError("loan_review", error));
      }
    }
    renderNotifications();
    $("#notification-close").focus();
  }

  function closeNotificationCentre(restoreFocus) {
    const drawer = $("#notification-drawer");
    if (!drawer) return;
    drawer.hidden = true;
    const button = $("#notification-button");
    button.setAttribute("aria-expanded", "false");
    if (restoreFocus) button.focus();
  }

  function openRoleMenu() {
    $("#capital-role-options").hidden = false;
    $("#capital-role-switch").setAttribute("aria-expanded", "true");
    const selected = $$("#capital-role-options .role-option")
      .find((option) => financeSession && option.dataset.role === financeSession.role);
    if (selected) selected.focus();
  }

  function closeRoleMenu(restoreFocus) {
    $("#capital-role-options").hidden = true;
    $("#capital-role-switch").setAttribute("aria-expanded", "false");
    if (restoreFocus) $("#capital-role-switch").focus();
  }

  async function switchRole(role) {
    if (!financeSession || role === financeSession.role) {
      closeRoleMenu(true);
      return;
    }
    try {
      await window.DukanPulseApi.signOut();
    } catch (error) {
      showToast(window.DukanPulseApi.reportError("auth", error));
      return;
    }
    financeSession = null;
    window.location.href = `../index.html?role=${encodeURIComponent(role)}`;
  }

  async function signOut() {
    try {
      await window.DukanPulseApi.signOut();
    } catch (error) {
      showToast(window.DukanPulseApi.reportError("auth", error));
      return;
    }
    financeSession = null;
    window.location.href = "../index.html";
  }

  async function onStorageChange() {
    try {
      await refreshSharedUi();
      applyTranslations();
    } catch (error) {
      showToast(window.DukanPulseApi.reportError("capital_refresh", error));
    }
  }

  function initializeFinance() {
    applyTranslations();
    initializeWastage();
    if (!hasFinancePage) return;
    $("#khata-form").addEventListener("submit", submitKhata);
    $("#expense-form").addEventListener("submit", submitExpense);
    $("#loan-tracker-form").addEventListener("submit", submitLoanTracker);
    $("#drawer-opening").addEventListener("input", (event) => saveDrawerField("openingCash", event.currentTarget.value));
    $("#drawer-actual").addEventListener("input", (event) => saveDrawerField("actualCash", event.currentTarget.value));
    $("#capital-owner-apply").addEventListener("click", () => openLoanApplication("owner"));
    $("#capital-vendor-request").addEventListener("click", () => openLoanApplication("vendor"));
    $("#loan-application-form").addEventListener("submit", submitLoanApplication);
    $("#loan-application-close").addEventListener("click", () => closeOverlay("#loan-application-modal"));
    $("#loan-application-cancel").addEventListener("click", () => closeOverlay("#loan-application-modal"));
    $("#loan-application-modal").addEventListener("click", (event) => {
      if (event.target === $("#loan-application-modal")) closeOverlay("#loan-application-modal");
    });
    $("#capital-role-switch").addEventListener("click", () => {
      if ($("#capital-role-options").hidden) openRoleMenu();
      else closeRoleMenu(false);
    });
    $$("#capital-role-options .role-option").forEach((option) => {
      option.addEventListener("click", () => switchRole(option.dataset.role));
      option.addEventListener("keydown", (event) => {
        const options = $$("#capital-role-options .role-option");
        const index = options.indexOf(event.currentTarget);
        if (event.key === "Escape") {
          event.preventDefault();
          closeRoleMenu(true);
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          options[(index + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length].focus();
        } else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          switchRole(event.currentTarget.dataset.role);
        }
      });
    });
    $("#capital-role-wrap").addEventListener("focusout", (event) => {
      if (!$("#capital-role-wrap").contains(event.relatedTarget)) closeRoleMenu(false);
    });
    $("#capital-logout").addEventListener("click", signOut);
    $$(".language-switch button").forEach((button) => button.addEventListener("click", async () => {
      try {
        currentLanguage = await window.DukanPulseApi.setLanguage(button.dataset.language);
        applyTranslations();
        window.dispatchEvent(new CustomEvent("dukanpulse:languagechange"));
      } catch (error) {
        showToast(window.DukanPulseApi.reportError("language", error));
      }
    }));
  }

  const notificationButton = $("#notification-button");
  if (notificationButton) notificationButton.addEventListener("click", openNotificationCentre);
  const notificationClose = $("#notification-close");
  if (notificationClose) notificationClose.addEventListener("click", () => closeNotificationCentre(true));
  const notificationDrawer = $("#notification-drawer");
  if (notificationDrawer) notificationDrawer.addEventListener("click", (event) => {
    if (event.target === notificationDrawer) closeNotificationCentre(false);
  });
  const loanReviewModal = $("#loan-review-modal");
  if (loanReviewModal) {
    $("#loan-review-close").addEventListener("click", () => closeOverlay("#loan-review-modal"));
    loanReviewModal.addEventListener("click", (event) => {
      if (event.target === loanReviewModal) closeOverlay("#loan-review-modal");
    });
    $$("[data-review-status]").forEach((button) => button.addEventListener("click", () =>
      updateLoanRequest(button.dataset.reviewStatus, button)));
  }
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if ($("#capital-role-options") && !$("#capital-role-options").hidden) closeRoleMenu(true);
    if ($("#notification-drawer") && !$("#notification-drawer").hidden) closeNotificationCentre(true);
    if ($("#loan-application-modal") && !$("#loan-application-modal").hidden) closeOverlay("#loan-application-modal");
    if ($("#loan-review-modal") && !$("#loan-review-modal").hidden) closeOverlay("#loan-review-modal");
    if ($("#wastage-modal") && !$("#wastage-modal").hidden) closeWastageModal(true);
  });
  window.addEventListener("storage", onStorageChange);
  window.addEventListener("dukanpulse:authstatechange", onStorageChange);
  window.addEventListener("dukanpulse:languagechange", async () => {
    currentLanguage = await window.DukanPulseApi.getLanguage();
    applyTranslations();
  });
  initializeFinance();
  refreshSharedUi().then(applyTranslations).catch((error) => {
    showToast(window.DukanPulseApi.reportError("capital_startup", error));
  });
})();
