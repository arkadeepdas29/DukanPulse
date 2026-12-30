/* DukanPulse app state, rendering, and event handlers. */
(() => {
  "use strict";

  const MAX_CURRENCY_AMOUNT = 100000000;
  const MAX_STOCK_COUNT = 1000000;
  const $ = (selector, parent = document) => parent.querySelector(selector);
  const $$ = (selector, parent = document) => [...parent.querySelectorAll(selector)];
  const t = (key) => DUKAN_DATA.translations[state.language][key] || DUKAN_DATA.translations.en[key] || key;
  const formatRupees = (amount) => `₹${Number(amount || 0).toLocaleString("en-IN")}`;

  async function withBusyButton(button, key, action) {
    if (!button || button.disabled) return;
    const label = button.querySelector("[data-i18n]") || button;
    const originalText = label.textContent;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.classList.add("is-loading");
    label.textContent = t(key);
    try {
      return await action();
    } finally {
      label.textContent = originalText;
      button.disabled = false;
      button.removeAttribute("aria-busy");
      button.classList.remove("is-loading");
    }
  }

  let catalogMigrationNeeded = false;
  let pendingDemoSetup = false;
  let stallProfiles = [];
  let activeSession = null;
  let selectedAccount = null;
  let authNeedsSignIn = false;

  function isGmailAddress(email) {
    return /^[^\s@]+@gmail\.com$/i.test(String(email || "").trim());
  }

  function normalizeStallName(name) {
    return String(name || "").trim().replace(/\s+/g, " ").toLocaleLowerCase();
  }

  function findStallByName(name) {
    const normalizedName = normalizeStallName(name);
    return stallProfiles.find((profile) => normalizeStallName(profile.shopName) === normalizedName);
  }

  function createInitialState() {
    return {
      items: [...DUKAN_DATA.items],
      customItems: [],
      deletedItemIds: [],
      stock: Object.fromEntries(DUKAN_DATA.items.map((item) => [item.id, item.initialStock])),
      sales: [],
      payment: "cash",
      online: true,
      role: "vendor",
      shopName: "",
      stallId: "",
      vendorName: "",
      screen: "counter",
      markedSoldOut: []
    };
  }

  function loadState(saved) {
    const initial = createInitialState();
    try {
      if (!saved || typeof saved !== "object") return initial;
      initial.deletedItemIds = Array.isArray(saved.deletedItemIds) ? saved.deletedItemIds.filter((id) =>
        DUKAN_DATA.items.some((item) => item.id === id)
      ) : [];
      const customItemIds = new Set();
      initial.customItems = Array.isArray(saved.customItems) ? saved.customItems.filter((item) => {
        if (!item || typeof item.id !== "string" || !/^[a-z0-9-]+$/.test(item.id) ||
            DUKAN_DATA.items.some((defaultItem) => defaultItem.id === item.id) ||
            !item.names || typeof item.names.en !== "string" || !item.names.en.trim() ||
            !Number.isFinite(Number(item.price)) || Number(item.price) < 0 ||
            Number(item.price) > MAX_CURRENCY_AMOUNT ||
            !Number.isFinite(Number(item.cost)) || Number(item.cost) < 0 ||
            Number(item.cost) > MAX_CURRENCY_AMOUNT ||
            !Number.isSafeInteger(Number(item.initialStock)) || Number(item.initialStock) < 0 ||
            Number(item.initialStock) > MAX_STOCK_COUNT ||
            typeof item.icon !== "string" || customItemIds.has(item.id)) return false;
        customItemIds.add(item.id);
        return true;
      }).map((item, index) => ({
        id: item.id,
        names: {
          en: item.names.en.trim(),
          hi: typeof item.names.hi === "string" && item.names.hi.trim() ? item.names.hi.trim() : item.names.en.trim(),
          bn: typeof item.names.bn === "string" && item.names.bn.trim() ? item.names.bn.trim() : item.names.en.trim()
        },
        price: Number(item.price),
        cost: Number(item.cost),
        initialStock: Number(item.initialStock),
        icon: item.icon,
        tint: ["peach", "yellow", "green", "blue"][index % 4]
      })) : [];
      initial.items = [
        ...DUKAN_DATA.items.filter((item) => !initial.deletedItemIds.includes(item.id)),
        ...initial.customItems
      ];
      const activeItemIds = new Set(initial.items.map((item) => item.id));
      const savedStock = saved.stock && typeof saved.stock === "object" ? saved.stock : {};
      const savedMarkedSoldOut = Array.isArray(saved.markedSoldOut) ? saved.markedSoldOut : [];
      catalogMigrationNeeded = Object.keys(savedStock).some((id) => !activeItemIds.has(id)) ||
        (Array.isArray(saved.deletedItemIds) && saved.deletedItemIds.some((id) =>
          !DUKAN_DATA.items.some((item) => item.id === id)
        )) ||
        savedMarkedSoldOut.some((id) => !activeItemIds.has(id));
      initial.stock = Object.fromEntries(initial.items.map((item) => {
        const value = Number(savedStock[item.id]);
        return [item.id, Number.isSafeInteger(value) && value >= 0 && value <= MAX_STOCK_COUNT
          ? value : item.initialStock];
      }));
      initial.sales = Array.isArray(saved.sales) ? saved.sales.filter((sale) =>
        sale && typeof sale.itemId === "string" && /^[a-z0-9-]+$/.test(sale.itemId) &&
        (sale.payment === "cash" || sale.payment === "upi") &&
        Number.isFinite(Number(sale.price)) && Number(sale.price) >= 0 &&
        Number(sale.price) <= MAX_CURRENCY_AMOUNT &&
        Number.isFinite(Number(sale.cost)) && Number(sale.cost) >= 0 &&
        Number(sale.cost) <= MAX_CURRENCY_AMOUNT
      ) : [];
      initial.online = typeof saved.online === "boolean" ? saved.online : true;
      initial.markedSoldOut = Array.isArray(saved.markedSoldOut) ? saved.markedSoldOut.filter((id) =>
        initial.items.some((item) => item.id === id)
      ) : [];
      return initial;
    } catch (error) {
      console.warn("Could not load saved DukanPulse data; starting a fresh day.", error);
      return initial;
    }
  }

  let state = createInitialState();
  state.language = "en";
  state.role = activeSession ? activeSession.role : "vendor";
  const requestedRole = new URLSearchParams(window.location.search).get("role");
  if (!activeSession && ["vendor", "owner"].includes(requestedRole)) {
    state.role = requestedRole;
    $("#login-role").value = requestedRole;
  }
  state.shopName = activeSession ? activeSession.shopName : "";
  state.stallId = activeSession ? activeSession.stallId : "";
  state.vendorName = activeSession ? activeSession.vendorName : "";
  const knownScreens = ["counter", "stock", "summary", "profit"];
  const requestedScreen = window.location.hash.slice(1);
  if (requestedScreen === "capital") window.location.replace("./capital/finance.html");
  state.screen = activeSession && knownScreens.includes(requestedScreen) &&
    (requestedScreen !== "profit" || state.role === "owner")
    ? requestedScreen
    : state.role === "owner" ? "profit" : "counter";
  let modalItemId = null;
  let toastTimer = null;
  let previousFocus = null;
  let removeMode = false;
  let itemModalPreviousFocus = null;
  let pendingOwnerSession = null;

  function getAppSnapshot() {
    return {
      stock: state.stock,
      sales: state.sales,
      customItems: state.customItems,
      deletedItemIds: state.deletedItemIds,
      online: state.online,
      markedSoldOut: state.markedSoldOut
    };
  }

  function applyAppSnapshot(snapshot) {
    const restored = loadState(snapshot);
    state.items = restored.items;
    state.customItems = restored.customItems;
    state.deletedItemIds = restored.deletedItemIds;
    state.stock = restored.stock;
    state.sales = restored.sales;
    state.online = restored.online;
    state.markedSoldOut = restored.markedSoldOut;
  }

  async function saveAuthSession(session) {
    try {
      if (session) activeSession = await window.DukanPulseApi.saveSession(session);
      else {
        await window.DukanPulseApi.signOut();
        activeSession = null;
      }
      selectedAccount = activeSession
        ? {
          email: activeSession.email,
          name: activeSession.accountName || "",
          uid: activeSession.uid,
          provider: activeSession.provider
        }
        : selectedAccount;
      state.role = activeSession ? activeSession.role : "vendor";
      state.shopName = activeSession ? activeSession.shopName : "";
      state.stallId = activeSession ? activeSession.stallId : "";
      state.vendorName = activeSession ? activeSession.vendorName || "" : "";
      return true;
    } catch (error) {
      showToast(window.DukanPulseApi.reportError(session ? "redirect" : "auth", error));
      return false;
    }
  }

  function isActiveOwner() {
    const profile = stallProfiles.find((stall) => stall.id === state.stallId);
    return Boolean(activeSession && activeSession.role === "owner" && state.role === "owner" &&
      profile && activeSession.stallId === profile.id && activeSession.email === profile.ownerEmail);
  }

  function canManageStall(stallId) {
    const profile = stallProfiles.find((stall) => stall.id === stallId);
    const pendingOwner = pendingOwnerSession && pendingOwnerSession.role === "owner" &&
      pendingOwnerSession.stallId === stallId &&
      profile && pendingOwnerSession.email === profile.ownerEmail;
    return Boolean(pendingOwner || (isActiveOwner() && activeSession.stallId === stallId));
  }

  function requireActiveOwner() {
    if (isActiveOwner()) return true;
    showToast(t("ownerOnly"));
    return false;
  }

  function showLoginError(message) {
    const error = $("#login-error");
    error.textContent = message;
    error.hidden = false;
  }

  function clearLoginError() {
    const error = $("#login-error");
    error.textContent = "";
    error.hidden = true;
  }

  function updateGmailStatus() {
    const status = $("#login-account-status");
    status.hidden = !selectedAccount && !authNeedsSignIn;
    status.textContent = selectedAccount
      ? `${t("gmailSignedIn")}: ${selectedAccount.email}`
      : authNeedsSignIn ? t("signInRequired") : "";
  }

  function updateVendorPinHelper() {
    const profile = findStallByName($("#login-shop-name").value);
    $("#vendor-pin-helper").textContent = profile
      ? t("vendorDemoPin").replace("{pin}", profile.joinPin)
      : t("vendorNoStall");
  }

  function updateLoginMode() {
    const ownerMode = $("#login-role").value === "owner";
    $("#owner-onboarding-fields").hidden = !ownerMode;
    $("#vendor-signin-fields").hidden = ownerMode;
    $("#vendor-name").required = false;
    $("#vendor-join-pin").required = false;
    $("#login-submit-label").textContent = t(ownerMode ? "createStall" : "vendorSignIn");
    $("#demo-login").hidden = !ownerMode;
    $(".login-divider").hidden = !ownerMode;
    $(".login-demo-note").hidden = !ownerMode;
    updateGmailStatus();
    clearLoginError();
    updateVendorPinHelper();
  }

  function saveStallProfileMessage(messageElement, message) {
    messageElement.textContent = message;
  }

  function getItem(itemId) {
    return state.items.find((item) => item.id === itemId);
  }

  function getItemName(item, language = state.language) {
    return item.names[language] || item.names.en;
  }

  function getStatus(item) {
    const stock = state.stock[item.id];
    if (stock <= 0 || state.markedSoldOut.includes(item.id)) return "out";
    if (stock <= 3) return "low";
    return "in";
  }

  function getMetrics() {
    const capital = window.DukanCapital;
    if (!capital || typeof capital.getTodayAdjustments !== "function") {
      throw new Error("The DukanPulse Capital module did not initialize.");
    }
    const adjustments = capital.getTodayAdjustments(state.stallId);
    const cashSales = state.sales.filter((sale) => sale.payment === "cash");
    const upiSales = state.sales.filter((sale) => sale.payment === "upi");
    const attention = state.items.filter((item) => getStatus(item) !== "in");
    const counts = state.sales.reduce((result, sale) => {
      result[sale.itemId] = (result[sale.itemId] || 0) + 1;
      return result;
    }, {});
    const topItem = state.items.reduce((best, item) =>
      (counts[item.id] || 0) > (best ? counts[best.id] : 0) ? item : best, null);
    return {
      cash: cashSales.reduce((sum, sale) => sum + Number(sale.price), 0) + adjustments.cash,
      upi: upiSales.reduce((sum, sale) => sum + Number(sale.price), 0) + adjustments.upi,
      revenue: state.sales.reduce((sum, sale) => sum + Number(sale.price), 0) + adjustments.revenue,
      costs: state.sales.reduce((sum, sale) => sum + Number(sale.cost), 0) + adjustments.expenses,
      orders: state.sales.length,
      attention,
      counts,
      topItem
    };
  }

  function applyTranslations() {
    document.documentElement.lang = state.language;
    $$("[data-i18n]").forEach((element) => {
      const value = t(element.dataset.i18n);
      if (element.matches("h1") && element.querySelector("span")) {
        const icon = element.querySelector("span");
        element.replaceChildren(document.createTextNode(`${value} `), icon);
      } else {
        element.textContent = value;
      }
    });
    $$("[data-i18n-aria]").forEach((element) => element.setAttribute("aria-label", t(element.dataset.i18nAria)));
    updateLoginMode();
    $$(".language-switch button").forEach((button) => {
      const selected = button.dataset.language === state.language;
      button.classList.toggle("is-selected", selected);
      button.setAttribute("aria-pressed", String(selected));
    });
    document.title = `DukanPulse — ${state.language === "en" ? "Shop pulse" : state.language === "hi" ? "दुकान की धड़कन" : "দোকানের হালচাল"}`;
    render();
  }

  function renderProducts() {
    const grid = $("#product-grid");
    grid.replaceChildren();
    grid.classList.toggle("is-remove-mode", removeMode);
    state.items.forEach((item) => {
      const stock = state.stock[item.id];
      const unavailable = stock <= 0 || state.markedSoldOut.includes(item.id);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "product-card";
      button.disabled = unavailable && !removeMode;
      button.dataset.itemId = item.id;
      const itemName = getItemName(item);
      button.setAttribute("aria-label", removeMode ? `${t("removeItem")}: ${itemName}` :
        `${itemName}, ${formatRupees(item.price)}, ${unavailable ? t("unavailable") : `${stock} ${t("remaining")}`}`);
      const visual = document.createElement("span");
      visual.className = `product-visual tint-${item.tint}`;
      visual.setAttribute("aria-hidden", "true");
      visual.textContent = item.icon;
      button.append(visual);
      if (unavailable && !removeMode) {
        const out = document.createElement("span");
        out.className = "product-out";
        out.textContent = t("soldOut");
        button.append(out);
      }
      const name = document.createElement("span");
      name.className = "product-name";
      name.textContent = itemName;
      const bottom = document.createElement("span");
      bottom.className = "product-bottom";
      const price = document.createElement("strong");
      price.className = "product-price";
      price.textContent = formatRupees(item.price);
      const stockLabel = document.createElement("span");
      stockLabel.className = "product-stock";
      stockLabel.textContent = removeMode ? t("removeItem") :
        unavailable ? t("unavailable") : `${stock} ${t("remaining")}`;
      bottom.append(price, stockLabel);
      button.append(name, bottom);
      button.addEventListener("click", () => removeMode ? removeItem(item.id) : recordSale(item.id));
      grid.append(button);
    });
    const removeButton = $("#remove-item-toggle");
    removeButton.classList.toggle("is-active", removeMode);
    removeButton.setAttribute("aria-pressed", String(removeMode));
  }

  function makeStatusBadge(item) {
    const status = getStatus(item);
    const badge = document.createElement("span");
    badge.className = `status-badge status-${status}`;
    const dot = document.createElement("i");
    const label = document.createElement("span");
    label.textContent = t(status === "in" ? "inStock" : status === "low" ? "lowStock" : "soldOut");
    badge.append(dot, label);
    return badge;
  }

  function makeRestockButton(item, compact = false) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "restock-button";
    button.textContent = compact ? "+5" : `${t("restock")} +5`;
    button.setAttribute("aria-label", `${t("restock")} ${getItemName(item)} +5`);
    button.addEventListener("click", () => restock(item.id));
    return button;
  }

  function renderStock() {
    const list = $("#stock-list");
    list.replaceChildren();
    $("#inventory-count").textContent = `${state.items.length} ${t("stockCount")}`;
    state.items.forEach((item) => {
      const row = document.createElement("article");
      row.className = "stock-row";
      const emoji = document.createElement("span");
      emoji.className = "stock-emoji";
      emoji.setAttribute("aria-hidden", "true");
      emoji.textContent = item.icon;
      const details = document.createElement("span");
      details.className = "stock-details";
      const name = document.createElement("span");
      name.className = "stock-name";
      name.textContent = getItemName(item);
      const meta = document.createElement("span");
      meta.className = "stock-meta";
      meta.textContent = `${state.stock[item.id]} ${t("remaining")} · ${formatRupees(item.price)}`;
      details.append(name, meta);
      row.append(emoji, details, makeStatusBadge(item));
      if (getStatus(item) !== "in") row.append(makeRestockButton(item, true));
      list.append(row);
    });
  }

  function renderAttention(metrics) {
    const list = $("#attention-list");
    list.replaceChildren();
    $("#attention-count").textContent = metrics.attention.length;
    if (metrics.attention.length === 0) {
      const empty = document.createElement("p");
      empty.className = "attention-empty";
      empty.textContent = t("noAttention");
      list.append(empty);
      return;
    }
    metrics.attention.forEach((item) => {
      const row = document.createElement("div");
      row.className = "attention-row";
      const emoji = document.createElement("span");
      emoji.className = "stock-emoji";
      emoji.setAttribute("aria-hidden", "true");
      emoji.textContent = item.icon;
      const details = document.createElement("span");
      details.className = "stock-details";
      const name = document.createElement("span");
      name.className = "stock-name";
      name.textContent = getItemName(item);
      const meta = document.createElement("span");
      meta.className = "stock-meta";
      meta.textContent = `${state.stock[item.id]} ${t("remaining")}`;
      details.append(name, meta);
      row.append(emoji, details, makeRestockButton(item, true));
      list.append(row);
    });
  }

  function render() {
    const authenticated = Boolean(activeSession);
    $("#login-screen").hidden = authenticated;
    $("#app-shell").hidden = !authenticated;
    $("#account-badge").hidden = !authenticated || !activeSession.email;
    $("#account-badge").textContent = activeSession ? activeSession.email : "";
    updateGmailStatus();
    $("#shop-name-display").hidden = !state.shopName;
    $("#shop-name-display").textContent = state.vendorName ? `${state.shopName} · ${state.vendorName}` : state.shopName;
    const metrics = getMetrics();
    $("#header-revenue").textContent = formatRupees(metrics.revenue);
    $("#header-orders").textContent = metrics.orders;
    $("#header-attention").textContent = metrics.attention.length;
    $("#summary-cash").textContent = formatRupees(metrics.cash);
    $("#summary-upi").textContent = formatRupees(metrics.upi);
    $("#summary-orders").textContent = metrics.orders;
    $("#summary-net").textContent = formatRupees(metrics.revenue - metrics.costs);
    $("#mix-cash").textContent = formatRupees(metrics.cash);
    $("#mix-upi").textContent = formatRupees(metrics.upi);
    const collected = metrics.cash + metrics.upi;
    $("#cash-bar").style.width = `${collected ? metrics.cash / collected * 100 : 0}%`;
    $("#upi-bar").style.width = `${collected ? metrics.upi / collected * 100 : 0}%`;
    $("#profit-net").textContent = formatRupees(metrics.revenue - metrics.costs);
    $("#profit-revenue").textContent = formatRupees(metrics.revenue);
    $("#profit-costs").textContent = formatRupees(metrics.costs);
    $("#top-item-name").textContent = metrics.topItem && metrics.counts[metrics.topItem.id] ? getItemName(metrics.topItem) : t("noTopItem");
    $("#top-item-count").textContent = metrics.topItem ? metrics.counts[metrics.topItem.id] || 0 : 0;
    $("#connection-label").textContent = t(state.online ? "online" : "offline");
    $("#connection-toggle").classList.toggle("is-offline", !state.online);
    $("#connection-toggle").setAttribute("aria-pressed", String(!state.online));
    $("#offline-banner").hidden = state.online;
    $("#role-switch-label").textContent = t(state.role === "owner" ? "roleOwner" : "roleVendor");
    const ownerActionsAllowed = isActiveOwner();
    if (!ownerActionsAllowed) removeMode = false;
    $("#add-item-open").hidden = !ownerActionsAllowed;
    $("#remove-item-toggle").hidden = !ownerActionsAllowed;
    $("#reset-day").hidden = !ownerActionsAllowed;
    $$(".role-option").forEach((option) => {
      option.setAttribute("aria-selected", String(option.dataset.role === state.role));
    });
    const loginRoleSelect = $("#login-role");
    loginRoleSelect.options[0].textContent = t("roleVendor");
    loginRoleSelect.options[1].textContent = t("roleOwner");
    const ownerProfile = state.role === "owner"
      ? stallProfiles.find((profile) => profile.id === state.stallId)
      : null;
    $("#owner-stall-panel").hidden = !ownerProfile;
    if (ownerProfile) {
      $("#owner-stall-name").textContent = ownerProfile.shopName;
      $("#owner-stall-note").textContent = ownerProfile.locationNote || t("noStallNote");
      $("#owner-account").textContent = ownerProfile.ownerEmail
        ? `${t("ownerAccountLabel")}: ${ownerProfile.ownerEmail}`
        : "";
      $("#owner-join-pin").textContent = ownerProfile.joinPin;
    }
    if (modalItemId) $("#modal-item-name").textContent = getItemName(getItem(modalItemId));
    $$(".payment-option").forEach((button) => {
      const selected = button.dataset.payment === state.payment;
      button.classList.toggle("is-selected", selected);
      button.setAttribute("aria-pressed", String(selected));
    });
    $$(".nav-item").forEach((button) => {
      const selected = button.dataset.screen === state.screen;
      button.classList.toggle("is-active", selected);
      if (selected) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
    $$(".screen").forEach((screen) => {
      const selected = screen.id === `screen-${state.screen}`;
      screen.hidden = !selected;
      screen.classList.toggle("is-visible", selected);
    });
    renderProducts();
    renderStock();
    renderAttention(metrics);
    if (window.DukanCapital) window.DukanCapital.refresh();
  }

  window.DukanPulse = {
    refresh: render,
    getExportData() {
      const metrics = getMetrics();
      const now = new Date();
      const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
      return {
        date,
        stallName: state.shopName,
        role: state.role,
        cash: metrics.cash,
        upi: metrics.upi,
        revenue: metrics.revenue,
        costs: metrics.costs,
        netProfit: metrics.revenue - metrics.costs,
        orders: metrics.orders,
        items: state.items.map((item) => ({ name: getItemName(item), stock: state.stock[item.id], threshold: 3 }))
      };
    }
  };

  function openGmailPicker() {
    $("#gmail-picker-error").hidden = true;
    $("#gmail-picker-error").textContent = "";
    $("#gmail-address").value = selectedAccount ? selectedAccount.email : "";
    $("#gmail-picker").hidden = false;
    $("#gmail-address").focus();
  }

  function closeGmailPicker() {
    $("#gmail-picker").hidden = true;
    pendingDemoSetup = false;
    $("#gmail-signin").focus();
  }

  function showSignInError(error) {
    const messages = {
      GMAIL_INVALID: "gmailInvalid",
      GOOGLE_CONFIG_REQUIRED: "googleConfigRequired",
      GOOGLE_LOADING: "googleLoading"
    };
    const translated = t(messages[error && error.code] || "googleSignInError");
    const detail = window.DukanPulseApi.reportError("auth", error);
    if (error && typeof error.code === "string" && error.code.startsWith("auth/")) {
      showLoginError(`${translated} (${detail})`);
    } else {
      showToast(detail);
    }
  }

  async function acceptGmailAccount(account) {
    selectedAccount = {
      email: account.email,
      name: account.name,
      uid: account.uid,
      provider: account.provider
    };
    authNeedsSignIn = false;
    const shouldCreateDemo = pendingDemoSetup;
    $("#gmail-picker").hidden = true;
    pendingDemoSetup = false;
    clearLoginError();
    updateGmailStatus();
    if (shouldCreateDemo) {
      const form = $("#login-form");
      if (form.reportValidity()) {
        await createOwnerStall($("#login-shop-name").value.trim(), "", $("#stall-location").value.trim());
      }
    }
  }

  async function selectGmailAccount(email, name) {
    try {
      const account = await window.DukanPulseApi.signInWithGoogle({ email, name });
      await acceptGmailAccount(account);
    } catch (error) {
      if (error.code === "GMAIL_INVALID" && !$("#gmail-picker").hidden) {
        const detail = window.DukanPulseApi.reportError("auth", error);
        showToast(`${t("gmailInvalid")} (${detail})`);
      } else {
        showSignInError(error);
      }
    }
  }

  async function beginGmailSignIn() {
    clearLoginError();
    await withBusyButton($("#gmail-signin"), "signingIn", async () => {
      try {
        const account = await window.DukanPulseApi.signInWithGoogle();
        if (account.redirecting) return;
        if (account.demoRequired) {
          openGmailPicker();
          return;
        }
        await acceptGmailAccount(account);
      } catch (error) {
        showSignInError(error);
      }
    });
  }

  async function recordSale(itemId) {
    const item = getItem(itemId);
    if (!item || state.stock[itemId] <= 0) return;
    try {
      applyAppSnapshot(await window.DukanPulseApi.recordSale(
        itemId, state.payment, getAppSnapshot(), state.items
      ));
      render();
      showToast(t("added"));
      if (state.stock[itemId] === 0) openSoldOutModal(itemId);
    } catch (error) {
      showToast(window.DukanPulseApi.reportError("sales_write", error));
    }
  }

  async function restock(itemId) {
    if (!getItem(itemId)) return;
    if (!Number.isSafeInteger(state.stock[itemId]) || state.stock[itemId] > MAX_STOCK_COUNT - 5) {
      showToast(t("itemInputInvalid"));
      return;
    }
    try {
      applyAppSnapshot(await window.DukanPulseApi.restockItem(itemId, getAppSnapshot()));
      render();
      closeSoldOutModal();
      showToast(t("restocked"));
    } catch (error) {
      showToast(window.DukanPulseApi.reportError("stock_write", error));
    }
  }

  async function markSoldOut(itemId) {
    if (!itemId) return;
    try {
      applyAppSnapshot(await window.DukanPulseApi.markSoldOut(itemId, getAppSnapshot()));
      render();
      closeSoldOutModal();
      showToast(t("markedSoldOut"));
    } catch (error) {
      showToast(window.DukanPulseApi.reportError("stock_write", error));
    }
  }

  function openSoldOutModal(itemId) {
    modalItemId = itemId;
    previousFocus = document.activeElement;
    $("#modal-item-name").textContent = getItemName(getItem(itemId));
    $("#sold-out-modal").hidden = false;
    $("#modal-restock").focus();
  }

  function closeSoldOutModal() {
    $("#sold-out-modal").hidden = true;
    modalItemId = null;
    if (previousFocus && typeof previousFocus.focus === "function") previousFocus.focus();
  }

  function openItemModal() {
    if (!requireActiveOwner()) return;
    itemModalPreviousFocus = document.activeElement;
    $("#item-modal").hidden = false;
    $('input[name="nameEn"]', $("#item-form")).focus();
  }

  function closeItemModal() {
    $("#item-modal").hidden = true;
    if (itemModalPreviousFocus && typeof itemModalPreviousFocus.focus === "function") itemModalPreviousFocus.focus();
  }

  async function addItem(event) {
    event.preventDefault();
    if (!requireActiveOwner()) return;
    const form = $("#item-form");
    if (!form.reportValidity()) return;
    const values = new FormData(form);
    const nameEn = String(values.get("nameEn")).trim();
    const nameHi = String(values.get("nameHi") || "").trim();
    const nameBn = String(values.get("nameBn") || "").trim();
    const price = Number(values.get("price"));
    const cost = Number(values.get("cost"));
    const initialStock = Number(values.get("initialStock"));
    const icon = String(values.get("icon") || "");
    const iconSelect = $('select[name="icon"]', form);
    const validIcon = iconSelect && [...iconSelect.options].some((option) => option.value === icon);
    if (!nameEn || nameEn.length > 60 || nameHi.length > 60 || nameBn.length > 60 ||
        !Number.isFinite(price) || price < 0 || price > MAX_CURRENCY_AMOUNT ||
        !Number.isFinite(cost) || cost < 0 || cost > MAX_CURRENCY_AMOUNT ||
        !Number.isSafeInteger(initialStock) || initialStock < 0 || initialStock > MAX_STOCK_COUNT ||
        !validIcon) {
      showToast(t("itemInputInvalid"));
      return;
    }
    const slug = nameEn.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "item";
    const item = {
      id: `${slug}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      names: {
        en: nameEn,
        hi: nameHi,
        bn: nameBn
      },
      price,
      cost,
      initialStock,
      icon,
      tint: ["peach", "yellow", "green", "blue"][state.items.length % 4]
    };
    await withBusyButton($('button[type="submit"]', form), "saving", async () => {
      try {
        applyAppSnapshot(await window.DukanPulseApi.addItem(item, getAppSnapshot()));
        form.reset();
        closeItemModal();
        render();
        showToast(t("itemAdded"));
      } catch (error) {
        showToast(window.DukanPulseApi.reportError("item_write", error));
      }
    });
  }

  async function removeItem(itemId) {
    if (!requireActiveOwner()) return;
    const item = getItem(itemId);
    if (!item || !window.confirm(t("confirmRemove").replace("{name}", getItemName(item)))) return;
    try {
      applyAppSnapshot(await window.DukanPulseApi.removeItem(itemId, getAppSnapshot()));
      render();
      showToast(t("itemRemoved"));
    } catch (error) {
      showToast(window.DukanPulseApi.reportError("item_write", error));
    }
  }

  async function createOwnerStall(shopName, passcode, locationNote) {
    clearLoginError();
    if (!selectedAccount || !isGmailAddress(selectedAccount.email)) {
      showLoginError(t("gmailRequired"));
      return;
    }
    try {
      const result = await window.DukanPulseApi.createStall({
        shopName,
        passcode,
        locationNote,
        account: selectedAccount
      });
      stallProfiles = stallProfiles.filter((stall) => stall.id !== result.profile.id).concat(result.profile);
      pendingOwnerSession = result.session;
      $("#pending-stall-name").textContent = result.profile.shopName;
      $("#pending-join-pin").textContent = result.profile.joinPin;
      $("#pending-pin-message").textContent = "";
      $("#login-form").hidden = true;
      $("#pin-confirmation").hidden = false;
      render();
    } catch (error) {
      const detail = window.DukanPulseApi.reportError("stall_doc", error);
      const errorKeys = {
        OWNER_EMAIL_MISMATCH: "ownerEmailMismatch",
        OWNER_PASSCODE_REQUIRED: "ownerPasscodeRequired",
        OWNER_PASSCODE_WRONG: "ownerPasscodeWrong",
        PASSCODE_UNAVAILABLE: "passcodeUnavailable",
        PASSCODE_INVALID: "ownerPasscodeInvalid",
        SHOP_NAME_INVALID: "shopNameRequired",
        PIN_GENERATION_FAILED: "pinGenerationFailed"
      };
      showToast(`${t(errorKeys[error.code] || "stallSaveError")} (${detail})`);
    }
  }

  async function completeLogin(session) {
    const profile = session ? stallProfiles.find((stall) => stall.id === session.stallId) : null;
    if (!session || !["vendor", "owner"].includes(session.role) ||
        !profile || !isGmailAddress(session.email) ||
        (session.role === "owner" && profile.ownerEmail !== session.email) ||
        (session.role === "vendor" && !String(session.vendorName || "").trim())) {
      showLoginError(t("vendorStallMissing"));
      return;
    }
    if (!await saveAuthSession(session)) {
      return;
    }
    state.screen = session.role === "owner" ? "profit" : "counter";
    replaceScreenHash(state.screen);
    pendingOwnerSession = null;
    $("#login-form").hidden = false;
    $("#pin-confirmation").hidden = true;
    clearLoginError();
    render();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function submitLogin(event) {
    event.preventDefault();
    const form = $("#login-form");
    const values = new FormData(form);
    const role = String(values.get("role"));
    const shopName = String(values.get("shopName") || "").trim();
    if (!selectedAccount) {
      showLoginError(t("gmailRequired"));
      return;
    }
    if (!shopName) {
      showLoginError(t("shopNameRequired"));
      return;
    }
    if (role === "owner") {
      if (!form.reportValidity()) return;
      await withBusyButton($('button[type="submit"]', form), "saving", () => createOwnerStall(
        shopName,
        String(values.get("ownerPasscode") || "").trim(),
        String(values.get("locationNote") || "").trim()
      ));
      return;
    }

    const vendorName = String(values.get("vendorName") || "").trim();
    const joinPin = String(values.get("joinPin") || "").trim();
    if (!/^\d{6}$/.test(joinPin)) {
      showLoginError(t("vendorPinFormat"));
      return;
    }
    if (!vendorName) {
      showLoginError(t("vendorNameRequired"));
      return;
    }
    const button = $('button[type="submit"]', form);
    await withBusyButton(button, "verifyingPin", async () => {
      try {
        const session = await window.DukanPulseApi.joinStallWithPin({
          shopName,
          vendorName,
          joinPin,
          account: selectedAccount
        });
        await completeLogin(session);
      } catch (error) {
        const errorKeys = {
          STALL_NOT_FOUND: "vendorStallMissing",
          PIN_FORMAT_INVALID: "vendorPinFormat",
          PIN_INVALID: "vendorPinWrong"
        };
        const detail = window.DukanPulseApi.reportError("stall_member", error);
        showToast(`${t(errorKeys[error.code] || "authError")} (${detail})`);
      }
    });
  }

  function demoLogin() {
    $("#login-role").value = "owner";
    updateLoginMode();
    $("#login-shop-name").value = $("#login-shop-name").value.trim() || t("demoStallName");
    $("#owner-passcode").value = "";
    $("#stall-location").value = t("demoLocation");
    const form = $("#login-form");
    if (!form.reportValidity()) return;
    if (!selectedAccount) {
      pendingDemoSetup = true;
      openGmailPicker();
      return;
    }
    withBusyButton($("#demo-login"), "saving", () =>
      createOwnerStall($("#login-shop-name").value.trim(), "", $("#stall-location").value.trim()));
  }

  async function copyJoinPin(stallId, messageElement) {
    if (!canManageStall(stallId)) return;
    const profile = stallProfiles.find((stall) => stall.id === stallId);
    if (!profile) {
      saveStallProfileMessage(messageElement, t("vendorStallMissing"));
      return;
    }
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
      saveStallProfileMessage(messageElement, t("copyPinManual"));
      return;
    }
    try {
      await navigator.clipboard.writeText(profile.joinPin);
      saveStallProfileMessage(messageElement, t("pinCopied"));
    } catch (error) {
      console.warn("Could not copy the DukanPulse Stall Join PIN.", error);
      saveStallProfileMessage(messageElement, t("copyPinManual"));
    }
  }

  async function regenerateJoinPin(stallId, messageElement, isPending = false) {
    const authorized = canManageStall(stallId) && (isPending
      ? Boolean(pendingOwnerSession && pendingOwnerSession.stallId === stallId)
      : Boolean(activeSession && activeSession.stallId === stallId));
    const profile = stallProfiles.find((stall) => stall.id === stallId);
    if (!authorized || !profile) return;
    if (!window.confirm(t("confirmRegeneratePin"))) return;
    try {
      const updatedProfile = await window.DukanPulseApi.regenerateJoinPin(stallId, activeSession
        ? activeSession.email
        : pendingOwnerSession.email);
      stallProfiles = await window.DukanPulseApi.getStalls();
      saveStallProfileMessage(messageElement, t("pinRegenerated"));
      if (isPending) $("#pending-join-pin").textContent = updatedProfile.joinPin;
      render();
    } catch (error) {
      const detail = window.DukanPulseApi.reportError("stall_doc", error);
      saveStallProfileMessage(messageElement, error.code === "OWNER_ONLY"
        ? `${t("ownerOnlyAction")} (${detail})`
        : `${t("stallSaveError")} (${detail})`);
    }
  }

  function roleOptions() {
    return $$(".role-option");
  }

  function openRoleMenu(focusSelected = false) {
    const menu = $("#role-options");
    menu.hidden = false;
    $("#role-switch").setAttribute("aria-expanded", "true");
    if (focusSelected) {
      const selectedIndex = roleOptions().findIndex((option) => option.dataset.role === state.role);
      if (selectedIndex >= 0) roleOptions()[selectedIndex].focus();
    }
  }

  function closeRoleMenu(restoreFocus = false) {
    $("#role-options").hidden = true;
    $("#role-switch").setAttribute("aria-expanded", "false");
    if (restoreFocus) $("#role-switch").focus();
  }

  function focusRoleOption(index) {
    const options = roleOptions();
    if (!options.length) return;
    const wrappedIndex = (index + options.length) % options.length;
    options[wrappedIndex].focus();
  }

  function moveRoleOptionFocus(event) {
    const options = roleOptions();
    const currentIndex = options.indexOf(document.activeElement);
    if (event.key === "Home") {
      event.preventDefault();
      focusRoleOption(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusRoleOption(options.length - 1);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const startIndex = currentIndex >= 0
        ? currentIndex
        : options.findIndex((option) => option.dataset.role === state.role);
      focusRoleOption(startIndex + (event.key === "ArrowDown" ? 1 : -1));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const option = options[currentIndex];
      if (option) selectHeaderRole(option.dataset.role);
    }
  }

  async function selectHeaderRole(nextRole) {
    if (!activeSession || nextRole === activeSession.role) {
      closeRoleMenu(true);
      return;
    }
    closeRoleMenu();
    await returnToLogin(nextRole);
    $("#login-role").focus();
  }

  async function returnToLogin(role) {
    if (!activeSession) return;
    const previousSession = activeSession;
    const profile = stallProfiles.find((stall) => stall.id === previousSession.stallId);
    if (!await saveAuthSession(null)) return;
    pendingOwnerSession = null;
    $("#login-form").hidden = false;
    $("#pin-confirmation").hidden = true;
    $("#login-role").value = role;
    $("#login-shop-name").value = previousSession.shopName;
    $("#owner-passcode").value = "";
    $("#stall-location").value = profile ? profile.locationNote : "";
    $("#vendor-name").value = previousSession.vendorName || "";
    $("#vendor-join-pin").value = "";
    state.screen = "counter";
    replaceScreenHash("");
    updateLoginMode();
    render();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function logout() {
    if (activeSession) {
      await returnToLogin(activeSession.role);
      selectedAccount = null;
      updateGmailStatus();
    }
  }

  function showToast(message) {
    const toast = $("#toast");
    toast.textContent = message;
    toast.classList.add("is-visible");
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toast.classList.remove("is-visible"), 1700);
  }

  function setScreen(screen) {
    if (screen === "profit" && state.role !== "owner") {
      showToast(t("ownerOnly"));
      return;
    }
    if (!knownScreens.includes(screen)) return;
    state.screen = screen;
    if (activeSession && window.location.hash !== `#${screen}`) {
      try {
        window.history.pushState({ screen }, "", `#${screen}`);
      } catch (error) {
        console.warn("Could not update the DukanPulse screen history.", error);
        window.location.hash = screen;
      }
    }
    render();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function replaceScreenHash(screen) {
    try {
      const url = new URL(window.location.href);
      url.hash = screen ? `#${screen}` : "";
      window.history.replaceState({ screen }, "", url.href);
    } catch (error) {
      console.warn("Could not update the DukanPulse screen URL.", error);
      window.location.hash = screen ? screen : "";
    }
  }

  function restoreScreenFromHistory() {
    const screen = window.location.hash.slice(1);
    if (activeSession && knownScreens.includes(screen) &&
      (screen !== "profit" || state.role === "owner")) {
      state.screen = screen;
    } else {
      state.screen = state.role === "owner" ? "profit" : "counter";
    }
    render();
  }

  async function initialize() {
    try {
      activeSession = await window.DukanPulseApi.restoreSession();
      stallProfiles = await window.DukanPulseApi.getStalls();
      selectedAccount = activeSession
        ? {
          email: activeSession.email,
          name: activeSession.accountName || "",
          uid: activeSession.uid,
          provider: activeSession.provider
        }
        : await window.DukanPulseApi.getSignedInAccount();
      authNeedsSignIn = !activeSession && !selectedAccount;
      state.language = await window.DukanPulseApi.getLanguage();
      const savedState = await window.DukanPulseApi.getAppState();
      applyAppSnapshot(savedState);
      if (catalogMigrationNeeded) {
        await window.DukanPulseApi.saveAppState(getAppSnapshot());
        catalogMigrationNeeded = false;
      }
      if (activeSession) {
        state.role = activeSession.role;
        state.shopName = activeSession.shopName;
        state.stallId = activeSession.stallId;
        state.vendorName = activeSession.vendorName;
      }
      state.screen = activeSession && knownScreens.includes(window.location.hash.slice(1)) &&
        (window.location.hash.slice(1) !== "profit" || state.role === "owner")
        ? window.location.hash.slice(1)
        : state.role === "owner" ? "profit" : "counter";
      await window.DukanPulseApi.initializeGoogleIdentity();
      applyTranslations();
      render();
    } catch (error) {
      const detail = window.DukanPulseApi.reportError("startup", error);
      applyTranslations();
      render();
      if (error && typeof error.code === "string" && error.code.startsWith("auth/")) {
        showLoginError(detail);
      } else {
        showToast(detail);
      }
    }
  }

  async function handleAuthStateChange() {
    try {
      const account = await window.DukanPulseApi.getSignedInAccount();
      if (account) {
        if (activeSession && activeSession.provider === "firebase" &&
            activeSession.uid !== account.uid) {
          activeSession = null;
        }
        selectedAccount = account;
        authNeedsSignIn = false;
        const restored = await window.DukanPulseApi.restoreSession();
        if (restored) activeSession = restored;
        else if (activeSession && activeSession.provider === "firebase") activeSession = null;
      } else if ((activeSession && activeSession.provider === "firebase") ||
          (selectedAccount && selectedAccount.provider === "firebase")) {
        activeSession = null;
        selectedAccount = null;
        pendingOwnerSession = null;
        authNeedsSignIn = true;
      } else if (!activeSession) {
        selectedAccount = null;
        authNeedsSignIn = true;
      }
      state.role = activeSession ? activeSession.role : "vendor";
      state.shopName = activeSession ? activeSession.shopName : "";
      state.stallId = activeSession ? activeSession.stallId : "";
      state.vendorName = activeSession ? activeSession.vendorName || "" : "";
      if (!activeSession) state.screen = "counter";
      render();
    } catch (error) {
      showToast(window.DukanPulseApi.reportError("auth_restore", error));
    }
  }

  window.addEventListener("popstate", restoreScreenFromHistory);
  window.addEventListener("hashchange", () => {
    if (window.location.hash.slice(1) !== state.screen) restoreScreenFromHistory();
  });
  $$(".nav-item").forEach((button) => button.addEventListener("click", () => setScreen(button.dataset.screen)));
  $$(".payment-option").forEach((button) => button.addEventListener("click", () => {
    state.payment = button.dataset.payment;
    render();
  }));
  $$(".language-switch button").forEach((button) => button.addEventListener("click", async () => {
    try {
      state.language = await window.DukanPulseApi.setLanguage(button.dataset.language);
      applyTranslations();
      window.dispatchEvent(new CustomEvent("dukanpulse:languagechange"));
    } catch (error) {
      showToast(window.DukanPulseApi.reportError("language", error));
    }
  }));
  $("#login-form").addEventListener("submit", submitLogin);
  $("#gmail-signin").addEventListener("click", beginGmailSignIn);
  $("#gmail-picker-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    await withBusyButton($('button[type="submit"]', $("#gmail-picker-form")), "signingIn", () =>
      selectGmailAccount($("#gmail-address").value));
  });
  $$(".gmail-account-option").forEach((button) => button.addEventListener("click", () => {
    selectGmailAccount(button.dataset.demoEmail);
  }));
  $("#gmail-picker-close").addEventListener("click", closeGmailPicker);
  $("#gmail-picker").addEventListener("click", (event) => {
    if (event.target === $("#gmail-picker")) closeGmailPicker();
  });
  $("#demo-login").addEventListener("click", demoLogin);
  $("#logout-button").addEventListener("click", logout);
  $("#login-role").addEventListener("change", updateLoginMode);
  $("#login-shop-name").addEventListener("input", updateVendorPinHelper);
  $("#continue-owner").addEventListener("click", async () => {
    if (pendingOwnerSession) {
      await withBusyButton($("#continue-owner"), "saving", () => completeLogin(pendingOwnerSession));
    }
  });
  $("#copy-pending-pin").addEventListener("click", () => {
    if (pendingOwnerSession) copyJoinPin(pendingOwnerSession.stallId, $("#pending-pin-message"));
  });
  $("#regenerate-pending-pin").addEventListener("click", () => {
    if (pendingOwnerSession) regenerateJoinPin(pendingOwnerSession.stallId, $("#pending-pin-message"), true);
  });
  $("#copy-owner-pin").addEventListener("click", () => {
    if (activeSession) copyJoinPin(activeSession.stallId, $("#owner-pin-message"));
  });
  $("#regenerate-owner-pin").addEventListener("click", () => {
    if (activeSession) regenerateJoinPin(activeSession.stallId, $("#owner-pin-message"));
  });
  $("#role-switch").addEventListener("click", () => {
    if ($("#role-options").hidden) openRoleMenu(true);
    else closeRoleMenu();
  });
  $("#role-switch").addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if ($("#role-options").hidden) openRoleMenu(true);
    else moveRoleOptionFocus(event);
  });
  $$(".role-option").forEach((option) => {
    option.addEventListener("click", () => selectHeaderRole(option.dataset.role));
    option.addEventListener("keydown", moveRoleOptionFocus);
  });
  $("#role-select-wrap").addEventListener("focusout", (event) => {
    if (!$("#role-select-wrap").contains(event.relatedTarget)) closeRoleMenu();
  });
  document.addEventListener("pointerdown", (event) => {
    if (!$("#role-select-wrap").contains(event.target)) closeRoleMenu();
  });
  $("#connection-toggle").addEventListener("click", async () => {
    try {
      applyAppSnapshot(await window.DukanPulseApi.setOnline(!state.online, getAppSnapshot()));
      render();
    } catch (error) {
      showToast(window.DukanPulseApi.reportError("stall_write", error));
    }
  });
  $("#add-item-open").addEventListener("click", openItemModal);
  $("#remove-item-toggle").addEventListener("click", () => {
    if (!requireActiveOwner()) return;
    removeMode = !removeMode;
    renderProducts();
  });
  $("#item-form").addEventListener("submit", addItem);
  $("#item-modal-close").addEventListener("click", closeItemModal);
  $("#item-modal-cancel").addEventListener("click", closeItemModal);
  $("#item-modal").addEventListener("click", (event) => {
    if (event.target === $("#item-modal")) closeItemModal();
  });
  $("#reset-day").addEventListener("click", async () => {
    if (!requireActiveOwner()) return;
    if (!window.confirm(t("confirmReset"))) return;
    try {
      applyAppSnapshot(await window.DukanPulseApi.resetDay(getAppSnapshot(), state.items));
      render();
      showToast(t("noSales"));
    } catch (error) {
      showToast(window.DukanPulseApi.reportError("reset_day", error));
    }
  });
  $("#modal-restock").addEventListener("click", () => restock(modalItemId));
  $("#modal-mark").addEventListener("click", () => markSoldOut(modalItemId));
  $("#modal-cancel").addEventListener("click", closeSoldOutModal);
  $("#modal-close").addEventListener("click", closeSoldOutModal);
  $("#sold-out-modal").addEventListener("click", (event) => {
    if (event.target === $("#sold-out-modal")) closeSoldOutModal();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("#role-options").hidden) {
      event.preventDefault();
      closeRoleMenu(true);
      return;
    }
    if (event.key === "Escape" && !$("#gmail-picker").hidden) closeGmailPicker();
    if (event.key === "Escape" && !$("#sold-out-modal").hidden) closeSoldOutModal();
    if (event.key === "Escape" && !$("#item-modal").hidden) closeItemModal();
  });

  window.addEventListener("online", () => {
    window.DukanPulseApi.initializeGoogleIdentity().catch((error) => {
      const detail = window.DukanPulseApi.reportError("auth", error);
      if (error && typeof error.code === "string" && error.code.startsWith("auth/")) {
        showLoginError(detail);
      } else {
        showToast(detail);
      }
    });
  });
  window.addEventListener("dukanpulse:autherror", (event) => {
    const error = event.detail;
    const detail = window.DukanPulseApi.reportError("auth_redirect", error);
    if (error && typeof error.code === "string" && error.code.startsWith("auth/")) {
      showLoginError(detail);
    } else {
      showToast(detail);
    }
  });
  window.addEventListener("dukanpulse:authstatechange", handleAuthStateChange);
  initialize();
})();
