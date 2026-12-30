/* Async local adapter. Keep this contract stable when replacing the mock with Firebase. */
(() => {
  "use strict";

  const keys = {
    session: "dukanpulse-session-v1",
    auth: "dukanpulse-auth-v1",
    stalls: "dukanpulse-stalls-v1",
    language: "dukanpulse-language",
    capital: "dukanpulse-capital-v1",
    loanRequests: "loanRequests"
  };
  const maxAmount = 100000000;
  const maxStock = 1000000;
  const operationTimeoutMs = 9000;
  const popupTimeoutMs = 25000;
  const authTimeoutMs = 30000;
  const wastageCategories = new Set(["spoilage", "unsold", "damaged", "other"]);
  const googleClientMeta = document.querySelector('meta[name="google-client-id"]');
  const googleClientId = googleClientMeta ? googleClientMeta.content.trim() : "";
  let googleTokenClient = null;
  let googleScriptLoading = false;
  let googleSignInPending = null;

  function apiError(code) {
    const error = new Error(code);
    error.code = code;
    return error;
  }

  function safeErrorMessage(error) {
    return String(error && (error.message || error.code) || "Unknown error")
      .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted API key]")
      .replace(/ya29\.[0-9A-Za-z_-]+/g, "[redacted token]")
      .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
      .replace(/access_token=[^&\s]+/gi, "access_token=[redacted]")
      .replace(/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/g, "[redacted email]")
      .slice(0, 240);
  }

  function normalizeOperationError(error, step) {
    const normalized = apiError(String(error && error.code || "OPERATION_FAILED"));
    normalized.step = String(error && error.step || step || "operation");
    normalized.message = safeErrorMessage(error);
    normalized.reported = Boolean(error && error.reported);
    return normalized;
  }

  function reportOperationError(step, error) {
    const normalized = normalizeOperationError(error, step);
    if (!normalized.reported) {
      console.error(`[DukanPulse:${normalized.step}] ${normalized.code}: ${normalized.message}`);
      normalized.reported = true;
      if (error && typeof error === "object") error.reported = true;
    }
    return `${normalized.step} · ${normalized.code}: ${normalized.message}`;
  }

  function withTimeout(operation, step, timeoutMs = operationTimeoutMs) {
    let timer;
    const timeout = new Promise((resolve, reject) => {
      timer = window.setTimeout(() => {
        const error = apiError("REQUEST_TIMEOUT");
        error.step = step;
        error.message = `Timed out after ${timeoutMs} ms.`;
        reject(error);
      }, timeoutMs);
    });
    return Promise.race([Promise.resolve(operation), timeout]).finally(() => {
      window.clearTimeout(timer);
    });
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function readJson(key, fallback) {
    try {
      const saved = localStorage.getItem(key);
      return saved === null ? clone(fallback) : JSON.parse(saved);
    } catch (error) {
      console.warn(`Could not read local ${key} data.`, error);
      return clone(fallback);
    }
  }

  function writeJson(key, value) {
    localStorage.setItem(key, JSON.stringify(value));
    return clone(value);
  }

  function delayMock() {
    return new Promise((resolve) => window.setTimeout(resolve, 140));
  }

  function isGmailAddress(email) {
    return /^[^\s@]+@gmail\.com$/i.test(String(email || "").trim());
  }

  function normalizeStallName(name) {
    return String(name || "").trim().replace(/\s+/g, " ").toLocaleLowerCase();
  }

  function isLocalDemoEnvironment() {
    return !navigator.onLine || location.protocol === "file:" ||
      ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  }

  function readStalls() {
    const saved = readJson(keys.stalls, []);
    if (!Array.isArray(saved)) return [];
    const ids = new Set();
    const pins = new Set();
    return saved.filter((profile) => {
      if (!profile || typeof profile.id !== "string" || !profile.id ||
          typeof profile.shopName !== "string" || !profile.shopName.trim() ||
          typeof profile.joinPin !== "string" || !/^\d{6}$/.test(profile.joinPin) ||
          ids.has(profile.id) || pins.has(profile.joinPin)) return false;
      ids.add(profile.id);
      pins.add(profile.joinPin);
      return true;
    }).map((profile) => ({
      id: profile.id,
      shopName: profile.shopName.trim(),
      joinPin: profile.joinPin,
      locationNote: typeof profile.locationNote === "string" ? profile.locationNote.trim() : "",
      ownerPasscodeHash: typeof profile.ownerPasscodeHash === "string" ? profile.ownerPasscodeHash : "",
      ownerEmail: isGmailAddress(profile.ownerEmail) ? profile.ownerEmail.trim().toLowerCase() : "",
      ownerName: typeof profile.ownerName === "string" ? profile.ownerName.trim() : "",
      createdAt: Number(profile.createdAt) || Date.now()
    }));
  }

  async function hashPasscode(passcode) {
    if (!window.crypto || !window.crypto.subtle || typeof TextEncoder === "undefined") {
      throw apiError("PASSCODE_UNAVAILABLE");
    }
    const bytes = new TextEncoder().encode(passcode);
    const digest = await window.crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function makeUniquePin(profiles, excludeStallId = "") {
    const existing = new Set(profiles
      .filter((profile) => profile.id !== excludeStallId)
      .map((profile) => profile.joinPin));
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const randomValue = new Uint32Array(1);
      window.crypto.getRandomValues(randomValue);
      const pin = String(100000 + randomValue[0] % 900000);
      if (!existing.has(pin)) return pin;
    }
    throw apiError("PIN_GENERATION_FAILED");
  }

  function validSession(saved, profiles) {
    if (!saved || typeof saved !== "object" || !["vendor", "owner"].includes(saved.role) ||
        typeof saved.shopName !== "string" || !saved.shopName.trim()) return null;
    const profile = profiles.find((stall) => stall.id === saved.stallId);
    if (!profile || normalizeStallName(profile.shopName) !== normalizeStallName(saved.shopName)) return null;
    if (saved.role === "vendor" && (typeof saved.vendorName !== "string" || !saved.vendorName.trim())) return null;
    if (!isGmailAddress(saved.email) ||
        (saved.role === "owner" && saved.email.trim().toLowerCase() !== profile.ownerEmail)) return null;
    return {
      role: saved.role,
      shopName: profile.shopName,
      stallId: profile.id,
      vendorName: saved.role === "vendor" ? saved.vendorName.trim() : "",
      email: saved.email.trim().toLowerCase(),
      accountName: typeof saved.accountName === "string" ? saved.accountName.trim() : "",
      provider: saved.provider === "local-demo" ? "local-demo" : "local"
    };
  }

  function getCurrentSession() {
    return validSession(readJson(keys.auth, null), readStalls());
  }

  function isLocalDemoSession() {
    const session = getCurrentSession();
    return Boolean(session && session.provider === "local-demo");
  }

  function requireOwner(stallId) {
    const session = getCurrentSession();
    if (!session || session.role !== "owner" || (stallId && session.stallId !== stallId)) {
      throw apiError("OWNER_ONLY");
    }
    return session;
  }

  function readAppState() {
    const saved = readJson(keys.session, {});
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  }

  function appStateCopy(snapshot = {}) {
    const saved = snapshot && typeof snapshot === "object" ? snapshot : {};
    return {
      stock: saved.stock && typeof saved.stock === "object" ? clone(saved.stock) : {},
      sales: Array.isArray(saved.sales) ? clone(saved.sales) : [],
      customItems: Array.isArray(saved.customItems) ? clone(saved.customItems) : [],
      deletedItemIds: Array.isArray(saved.deletedItemIds) ? [...saved.deletedItemIds] : [],
      online: typeof saved.online === "boolean" ? saved.online : true,
      markedSoldOut: Array.isArray(saved.markedSoldOut) ? [...saved.markedSoldOut] : []
    };
  }

  function readCapitalStore() {
    const saved = readJson(keys.capital, {});
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  }

  function readLoanRequests(stallId) {
    if (!stallId) return [];
    const saved = readJson(keys.loanRequests, {});
    return saved && typeof saved === "object" && !Array.isArray(saved) &&
      Array.isArray(saved[stallId]) ? saved[stallId] : [];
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

  function createWastageRecord(input, session) {
    if (!input || typeof input !== "object" || !wastageCategories.has(input.category) ||
        !["number", "string"].includes(typeof input.amount) ||
        input.amount === null || input.amount === undefined || String(input.amount).trim() === "") {
      throw apiError("WASTAGE_INPUT_INVALID");
    }
    const amount = Number(input.amount);
    const hasQuantity = input.quantity !== "" && input.quantity !== null && input.quantity !== undefined;
    if (hasQuantity && !["number", "string"].includes(typeof input.quantity)) {
      throw apiError("WASTAGE_INPUT_INVALID");
    }
    const quantity = hasQuantity ? Number(input.quantity) : null;
    const itemId = String(input.itemId || "").trim();
    const note = String(input.note || "").trim();
    if (!Number.isFinite(amount) || amount < 0 || amount > maxAmount ||
        (quantity !== null && (!Number.isFinite(quantity) || quantity <= 0 || quantity > maxStock)) ||
        (itemId && !/^[a-z0-9-]+$/.test(itemId)) || note.length > 160 ||
        !session || !["owner", "vendor"].includes(session.role) || !session.stallId) {
      throw apiError("WASTAGE_INPUT_INVALID");
    }
    const createdAt = Date.now();
    return {
      id: `${createdAt}-${Math.random().toString(36).slice(2, 8)}`,
      type: "wastage",
      category: input.category,
      ...(itemId ? { itemId } : {}),
      ...(quantity !== null ? { quantity } : {}),
      amount,
      note,
      actorRole: session.role,
      createdAt,
      at: createdAt,
      stallId: session.stallId
    };
  }

  function getCapitalAdjustments(data) {
    const khata = Array.isArray(data.khata) ? data.khata : [];
    const expenses = Array.isArray(data.expenses) ? data.expenses : [];
    const paid = khata.filter((entry) => entry && entry.status === "paid" && isToday(entry.paidAt));
    const todayExpenses = expenses.filter((entry) => entry && isToday(entry.at ?? entry.createdAt));
    return {
      cash: paid.filter((entry) => entry.payment === "cash").reduce((sum, entry) => sum + Number(entry.amount || 0), 0),
      upi: paid.filter((entry) => entry.payment === "upi").reduce((sum, entry) => sum + Number(entry.amount || 0), 0),
      revenue: paid.reduce((sum, entry) => sum + Number(entry.amount || 0), 0),
      expenses: todayExpenses.reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
    };
  }

  function installGoogleTokenClient() {
    const oauth = window.google && window.google.accounts && window.google.accounts.oauth2;
    if (!oauth) return false;
    googleTokenClient = oauth.initTokenClient({
      client_id: googleClientId,
      scope: "openid email profile",
      callback: async (response) => {
        const pending = googleSignInPending;
        googleSignInPending = null;
        if (!pending) return;
        if (!response || response.error || !response.access_token) {
          pending.reject(apiError("GOOGLE_SIGN_IN_FAILED"));
          return;
        }
        try {
          const userResponse = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
            headers: { Authorization: `Bearer ${response.access_token}` }
          });
          if (!userResponse.ok) throw apiError("GOOGLE_PROFILE_FAILED");
          const account = await userResponse.json();
          if (!account.email_verified || !isGmailAddress(account.email)) {
            throw apiError("GMAIL_INVALID");
          }
          pending.resolve({
            email: account.email.trim().toLowerCase(),
            name: String(account.name || "").trim()
          });
        } catch (error) {
          pending.reject(error.code ? error : apiError("GOOGLE_PROFILE_FAILED"));
        }
      },
      error_callback: () => {
        const pending = googleSignInPending;
        googleSignInPending = null;
        if (pending) pending.reject(apiError("GOOGLE_SIGN_IN_FAILED"));
      }
    });
    return true;
  }

  function initializeGoogleIdentity() {
    if (!googleClientId || !navigator.onLine || googleTokenClient || googleScriptLoading) return;
    if (installGoogleTokenClient()) return;
    googleScriptLoading = true;
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.defer = true;
    script.onload = () => {
      googleScriptLoading = false;
      if (!installGoogleTokenClient()) console.error("Google Identity Services did not initialize.");
    };
    script.onerror = () => {
      googleScriptLoading = false;
      console.error("Google Identity Services could not be loaded.");
    };
    document.head.append(script);
  }

  // Local fallback adapter for missing Firebase configuration and offline previews.
  const localMockAdapter = {
    initializeGoogleIdentity,

    async signInWithGoogle(demoAccount) {
      if (demoAccount && demoAccount.email) {
        const email = String(demoAccount.email).trim().toLowerCase();
        if (!isGmailAddress(email)) throw apiError("GMAIL_INVALID");
        await delayMock();
        return {
          email,
          name: String(demoAccount.name || email.split("@")[0]).trim(),
          provider: "local-demo"
        };
      }
      if (!googleClientId || !navigator.onLine || (!googleTokenClient && isLocalDemoEnvironment())) {
        if (!googleClientId || isLocalDemoEnvironment()) return { demoRequired: true };
        throw apiError(!googleClientId ? "GOOGLE_CONFIG_REQUIRED" : "GOOGLE_LOADING");
      }
      if (!googleTokenClient) throw apiError("GOOGLE_LOADING");
      if (googleSignInPending) throw apiError("GOOGLE_SIGN_IN_PENDING");
      return new Promise((resolve, reject) => {
        googleSignInPending = { resolve, reject };
        try {
          googleTokenClient.requestAccessToken({ prompt: "select_account" });
        } catch (error) {
          googleSignInPending = null;
          reject(apiError("GOOGLE_SIGN_IN_FAILED"));
        }
      });
    },

    async getStalls() {
      return clone(readStalls());
    },

    async restoreSession() {
      return validSession(readJson(keys.auth, null), readStalls());
    },

    async saveSession(session) {
      if (session === null) {
        localStorage.removeItem(keys.auth);
        return null;
      }
      const profiles = readStalls();
      const normalized = validSession(session, profiles);
      if (!normalized) throw apiError("SESSION_INVALID");
      writeJson(keys.auth, normalized);
      return normalized;
    },

    async signOut() {
      localStorage.removeItem(keys.auth);
    },

    async createStall({ shopName, passcode, locationNote, account }) {
      await delayMock();
      const normalizedName = String(shopName || "").trim().replace(/\s+/g, " ");
      const normalizedEmail = String(account && account.email || "").trim().toLowerCase();
      const ownerName = String(account && account.name || "").trim();
      if (!isGmailAddress(normalizedEmail)) throw apiError("ACCOUNT_REQUIRED");
      if (!normalizedName || normalizedName.length > 48) throw apiError("SHOP_NAME_INVALID");
      if (passcode && !/^\d{4}$/.test(passcode)) throw apiError("PASSCODE_INVALID");
      const profiles = readStalls();
      const existing = profiles.find((profile) =>
        normalizeStallName(profile.shopName) === normalizeStallName(normalizedName));
      if (existing && existing.ownerEmail && existing.ownerEmail !== normalizedEmail) {
        throw apiError("OWNER_EMAIL_MISMATCH");
      }
      let passcodeHash = existing ? existing.ownerPasscodeHash : "";
      if (existing && existing.ownerPasscodeHash) {
        if (!passcode) throw apiError("OWNER_PASSCODE_REQUIRED");
        if (await hashPasscode(passcode) !== existing.ownerPasscodeHash) {
          throw apiError("OWNER_PASSCODE_WRONG");
        }
      }
      if (passcode) passcodeHash = await hashPasscode(passcode);
      const joinPin = makeUniquePin(profiles, existing ? existing.id : "");
      const profile = {
        id: existing ? existing.id : `stall-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        shopName: normalizedName,
        joinPin,
        locationNote: String(locationNote || "").trim().slice(0, 80),
        ownerPasscodeHash: passcodeHash,
        ownerEmail: normalizedEmail,
        ownerName: ownerName.slice(0, 80),
        createdAt: existing ? existing.createdAt : Date.now()
      };
      writeJson(keys.stalls, profiles.filter((stall) => stall.id !== profile.id).concat(profile));
      return {
        profile,
        session: {
          role: "owner",
          shopName: profile.shopName,
          stallId: profile.id,
          vendorName: "",
          email: normalizedEmail,
          accountName: profile.ownerName,
          provider: account && account.provider === "local-demo" ? "local-demo" : "local"
        }
      };
    },

    async joinStallWithPin({ shopName, vendorName, joinPin, account }) {
      await delayMock();
      const normalizedName = normalizeStallName(shopName);
      const stall = readStalls().find((profile) => normalizeStallName(profile.shopName) === normalizedName);
      if (!stall) throw apiError("STALL_NOT_FOUND");
      if (!/^\d{6}$/.test(String(joinPin || ""))) throw apiError("PIN_FORMAT_INVALID");
      if (stall.joinPin !== String(joinPin)) throw apiError("PIN_INVALID");
      const name = String(vendorName || "").trim();
      const email = String(account && account.email || "").trim().toLowerCase();
      if (!name || name.length > 48) throw apiError("VENDOR_NAME_REQUIRED");
      if (!isGmailAddress(email)) throw apiError("ACCOUNT_REQUIRED");
      return {
        role: "vendor",
        shopName: stall.shopName,
        stallId: stall.id,
        vendorName: name,
        email,
        accountName: String(account.name || "").trim(),
        provider: account && account.provider === "local-demo" ? "local-demo" : "local"
      };
    },

    async regenerateJoinPin(stallId, ownerEmail) {
      const profiles = readStalls();
      const profile = profiles.find((stall) => stall.id === stallId);
      const session = getCurrentSession();
      if (!profile || profile.ownerEmail !== String(ownerEmail || "").toLowerCase() ||
          (session && (session.role !== "owner" || session.stallId !== stallId))) {
        throw apiError("OWNER_ONLY");
      }
      const joinPin = makeUniquePin(profiles, stallId);
      const updatedProfile = { ...profile, joinPin };
      writeJson(keys.stalls, profiles.map((stall) => stall.id === stallId ? updatedProfile : stall));
      return updatedProfile;
    },

    async getAppState() {
      return clone(readAppState());
    },

    async saveAppState(snapshot) {
      return writeJson(keys.session, appStateCopy(snapshot));
    },

    async getItems(snapshot) {
      const appState = appStateCopy(snapshot || readAppState());
      const deleted = new Set(appState.deletedItemIds);
      const customItems = appState.customItems.filter((item) =>
        item && item.names && typeof item.id === "string");
      const language = localStorage.getItem(keys.language);
      const locale = ["en", "hi", "bn"].includes(language) ? language : "en";
      return [
        ...DUKAN_DATA.items.filter((item) => !deleted.has(item.id)),
        ...customItems
      ].map((item) => ({
        ...item,
        name: item.names[locale] || item.names.en,
        stock: Number(appState.stock[item.id] ?? item.initialStock),
        threshold: 3
      }));
    },

    async addItem(item, snapshot) {
      requireOwner();
      await delayMock();
      const current = appStateCopy(snapshot);
      current.customItems.push(clone(item));
      current.stock[item.id] = item.initialStock;
      return this.saveAppState(current);
    },

    async removeItem(itemId, snapshot) {
      requireOwner();
      const current = appStateCopy(snapshot);
      current.customItems = current.customItems.filter((item) => item.id !== itemId);
      if (DUKAN_DATA.items.some((item) => item.id === itemId) &&
          !current.deletedItemIds.includes(itemId)) current.deletedItemIds.push(itemId);
      delete current.stock[itemId];
      current.markedSoldOut = current.markedSoldOut.filter((id) => id !== itemId);
      return this.saveAppState(current);
    },

    async recordSale(itemId, payment, snapshot, items) {
      const current = appStateCopy(snapshot);
      const item = items.find((entry) => entry.id === itemId);
      if (!item || Number(current.stock[itemId]) <= 0) throw apiError("ITEM_UNAVAILABLE");
      current.sales.push({ itemId, payment: payment === "upi" ? "upi" : "cash", price: item.price, cost: item.cost, at: Date.now() });
      current.stock[itemId] -= 1;
      if (current.stock[itemId] === 0) current.markedSoldOut = current.markedSoldOut.filter((id) => id !== itemId);
      return this.saveAppState(current);
    },

    async restockItem(itemId, snapshot) {
      const current = appStateCopy(snapshot);
      if (!Object.prototype.hasOwnProperty.call(current.stock, itemId) ||
          !Number.isSafeInteger(current.stock[itemId]) || current.stock[itemId] > maxStock - 5) {
        throw apiError("STOCK_LIMIT");
      }
      current.stock[itemId] += 5;
      current.markedSoldOut = current.markedSoldOut.filter((id) => id !== itemId);
      return this.saveAppState(current);
    },

    async markSoldOut(itemId, snapshot) {
      const current = appStateCopy(snapshot);
      if (!Object.prototype.hasOwnProperty.call(current.stock, itemId)) throw apiError("ITEM_NOT_FOUND");
      current.stock[itemId] = 0;
      if (!current.markedSoldOut.includes(itemId)) current.markedSoldOut.push(itemId);
      return this.saveAppState(current);
    },

    async resetDay(snapshot, items) {
      requireOwner();
      const current = appStateCopy(snapshot);
      current.stock = Object.fromEntries(items.map((item) => [item.id, item.initialStock]));
      current.sales = [];
      current.markedSoldOut = [];
      return this.saveAppState(current);
    },

    async setOnline(online, snapshot) {
      const current = appStateCopy(snapshot);
      current.online = Boolean(online);
      return this.saveAppState(current);
    },

    async getLanguage() {
      const saved = localStorage.getItem(keys.language);
      return ["en", "hi", "bn"].includes(saved) ? saved : "en";
    },

    async setLanguage(language) {
      if (!["en", "hi", "bn"].includes(language)) throw apiError("LANGUAGE_INVALID");
      localStorage.setItem(keys.language, language);
      return language;
    },

    async getCapitalStore() {
      return clone(readCapitalStore());
    },

    async saveCapitalData(stallId, data) {
      if (!stallId) throw apiError("SESSION_REQUIRED");
      const session = getCurrentSession();
      if (!session || session.stallId !== stallId) throw apiError("SESSION_REQUIRED");
      const store = readCapitalStore();
      store[stallId] = clone(data);
      return writeJson(keys.capital, store);
    },

    async recordWastage(input) {
      const session = getCurrentSession();
      if (!session) throw apiError("SESSION_REQUIRED");
      const record = createWastageRecord(input, session);
      const store = readCapitalStore();
      const data = store[session.stallId] && typeof store[session.stallId] === "object" &&
        !Array.isArray(store[session.stallId])
        ? store[session.stallId]
        : { khata: [], expenses: [], drawers: {}, loanTracker: null, ownerApplication: null };
      data.expenses = Array.isArray(data.expenses) ? data.expenses : [];
      data.expenses.push(record);
      store[session.stallId] = data;
      writeJson(keys.capital, store);
      return clone(record);
    },

    async getLoanRequests(stallId) {
      return clone(readLoanRequests(stallId));
    },

    async submitLoanRequest(stallId, request) {
      await delayMock();
      if (!stallId) throw apiError("SESSION_REQUIRED");
      if (!request || !Number.isSafeInteger(Number(request.amount)) ||
          Number(request.amount) <= 0 || Number(request.amount) > maxAmount ||
          typeof request.purpose !== "string" || !request.purpose.trim() ||
          request.purpose.trim().length > 120 || ![30, 60, 90].includes(Number(request.repaymentDays)) ||
          String(request.note || "").length > 240) {
        throw apiError("LOAN_REQUEST_INVALID");
      }
      const session = getCurrentSession();
      if (!session || session.role !== "vendor" || session.stallId !== stallId ||
          session.email !== String(request.vendorEmail || "").toLowerCase()) {
        throw apiError("VENDOR_ONLY");
      }
      const requests = readLoanRequests(stallId);
      requests.push(clone(request));
      const all = readJson(keys.loanRequests, {});
      const store = all && typeof all === "object" && !Array.isArray(all) ? all : {};
      store[stallId] = requests;
      writeJson(keys.loanRequests, store);
      return clone(request);
    },

    async reviewLoanRequest(stallId, requestId, status, ownerNote) {
      await delayMock();
      requireOwner(stallId);
      if (!["approved", "changes_requested", "rejected"].includes(status)) throw apiError("REVIEW_STATUS_INVALID");
      if (typeof requestId !== "string" || !requestId ||
          String(ownerNote || "").trim().length > 240) throw apiError("REVIEW_INPUT_INVALID");
      const requests = readLoanRequests(stallId);
      const request = requests.find((entry) => entry.id === requestId && entry.status === "pending");
      if (!request) throw apiError("LOAN_REQUEST_NOT_PENDING");
      request.status = status;
      request.ownerNote = String(ownerNote || "").trim();
      request.reviewedAt = Date.now();
      const all = readJson(keys.loanRequests, {});
      const store = all && typeof all === "object" && !Array.isArray(all) ? all : {};
      store[stallId] = requests;
      writeJson(keys.loanRequests, store);
      return clone(request);
    },

    async markLoanRequestsRead(stallId) {
      requireOwner(stallId);
      const requests = readLoanRequests(stallId);
      let changed = false;
      requests.forEach((request) => {
        if (request.status === "pending" && !request.ownerReadAt) {
          request.ownerReadAt = Date.now();
          changed = true;
        }
      });
      if (changed) {
        const all = readJson(keys.loanRequests, {});
        const store = all && typeof all === "object" && !Array.isArray(all) ? all : {};
        store[stallId] = requests;
        writeJson(keys.loanRequests, store);
      }
      return requests;
    },

    async getExportData() {
      const session = await this.restoreSession();
      const appState = readAppState();
      const capitalStore = readCapitalStore();
      const capitalData = session && capitalStore[session.stallId] || {};
      const adjustments = getCapitalAdjustments(capitalData);
      const sales = Array.isArray(appState.sales) ? appState.sales : [];
      const cashSales = sales.filter((sale) => sale.payment === "cash")
        .reduce((sum, sale) => sum + Number(sale.price || 0), 0);
      const upiSales = sales.filter((sale) => sale.payment === "upi")
        .reduce((sum, sale) => sum + Number(sale.price || 0), 0);
      const revenue = sales.reduce((sum, sale) => sum + Number(sale.price || 0), 0) + adjustments.revenue;
      const costs = sales.reduce((sum, sale) => sum + Number(sale.cost || 0), 0) + adjustments.expenses;
      return {
        date: localDateKey(),
        stallName: session ? session.shopName : "",
        role: session ? session.role : "",
        cash: cashSales + adjustments.cash,
        upi: upiSales + adjustments.upi,
        revenue,
        costs,
        netProfit: revenue - costs,
        orders: sales.length,
        items: (await this.getItems(appState)).map((item) => ({
          name: item.name,
          stock: item.stock,
          threshold: item.threshold
        }))
      };
    }
  };

  const firebaseConfig = window.DUKANPULSE_FIREBASE_CONFIG;
  const firebaseConfigValid = Boolean(firebaseConfig && typeof firebaseConfig === "object" &&
    ["apiKey", "authDomain", "projectId", "appId"].every((key) =>
      typeof firebaseConfig[key] === "string" && firebaseConfig[key].trim()) &&
    /^AIza[0-9A-Za-z_-]{30,}$/.test(firebaseConfig.apiKey) &&
    /^\d+:\d+:(web|ios|android):[0-9a-f]+$/i.test(firebaseConfig.appId));
  let firebase = null;
  let firebaseRedirectResult = Promise.resolve(null);
  let firebaseRedirectError = null;
  let firebaseAuthReadyResolve;
  const firebaseAuthReady = new Promise((resolve) => {
    firebaseAuthReadyResolve = resolve;
  });
  let firstAuthState = false;
  let apiMode = "local";
  let firebaseInitializationError = null;

  function setApiMode(mode) {
    if (apiMode === mode) return;
    apiMode = mode;
  }

  function isLocalPreview() {
    return location.protocol === "file:" || !navigator.onLine;
  }

  async function initializeFirebase() {
    if (!firebaseConfigValid || isLocalPreview()) {
      setApiMode("local");
      return false;
    }
    try {
      const [appSdk, authSdk, firestoreSdk] = await withTimeout(Promise.all([
        import("https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js"),
        import("https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js"),
        import("https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js")
      ]), "firebase_init");
      const app = appSdk.getApps().length
        ? appSdk.getApp()
        : appSdk.initializeApp(firebaseConfig);
      const auth = authSdk.getAuth(app);
      const db = firestoreSdk.getFirestore(app);
      firebase = { appSdk, authSdk, firestoreSdk, auth, db };
      authSdk.onAuthStateChanged(auth, (user) => {
        if (!firstAuthState) {
          firstAuthState = true;
          firebaseAuthReadyResolve();
        }
        const saved = readJson(keys.auth, null);
        if (!user && saved && (saved.provider === "firebase" || saved.uid)) {
          localStorage.removeItem(keys.auth);
        }
        window.dispatchEvent(new CustomEvent("dukanpulse:authstatechange"));
      }, () => {
        if (!firstAuthState) {
          firstAuthState = true;
          firebaseAuthReadyResolve();
        }
      });
      firebaseRedirectResult = withTimeout(
        Promise.resolve().then(() => authSdk.getRedirectResult(auth)),
        "auth_redirect",
        authTimeoutMs
      ).then((result) => {
        firebaseRedirectError = null;
        return result;
      }).catch((error) => {
        const redirectError = normalizeOperationError(error, "auth_redirect");
        if (redirectError.code !== "auth/no-auth-event") {
          firebaseRedirectError = redirectError;
          reportOperationError(redirectError.step, redirectError);
          window.dispatchEvent(new CustomEvent("dukanpulse:autherror", {
            detail: {
              code: redirectError.code,
              message: redirectError.message,
              step: redirectError.step,
              reported: true
            }
          }));
        }
        return null;
      });
      firebaseInitializationError = null;
      firebaseRedirectError = null;
      setApiMode("firebase");
      return true;
    } catch (error) {
      firebaseInitializationError = normalizeOperationError(error, "firebase_init");
      reportOperationError("firebase_init", firebaseInitializationError);
      setApiMode("local");
      return false;
    }
  }

  let firebaseInitialization;
  let firebaseInitInFlight = null;

  function startFirebaseInitialization() {
    if (firebaseInitInFlight) return firebaseInitInFlight;
    firebaseInitInFlight = initializeFirebase().finally(() => {
      firebaseInitInFlight = null;
    });
    firebaseInitialization = firebaseInitInFlight;
    return firebaseInitialization;
  }

  startFirebaseInitialization();

  function isFirebaseLive() {
    if (isLocalPreview()) setApiMode("local");
    return Boolean(firebase && apiMode === "firebase" && !isLocalPreview());
  }

  function shouldFallbackToRedirect(error) {
    return Boolean(error && (
      error.code === "REQUEST_TIMEOUT" ||
      ["auth/popup-blocked", "auth/popup-closed-by-user", "auth/cancelled-popup-request",
        "auth/operation-not-supported-in-this-environment"].includes(error.code)
    ));
  }

  async function withBackend(
    firebaseAction,
    localAction,
    step = "firestore",
    timeoutMs = operationTimeoutMs
  ) {
    try {
      await withTimeout(firebaseInitialization, "firebase_init");
      const localDemo = isLocalDemoSession();
      if (firebaseInitializationError && firebaseConfigValid && !isLocalPreview() && !localDemo) {
        throw firebaseInitializationError;
      }
      const action = isFirebaseLive() && !localDemo ? firebaseAction : localAction;
      return await withTimeout(Promise.resolve().then(action), step, timeoutMs);
    } catch (error) {
      const normalized = normalizeOperationError(error, step);
      reportOperationError(normalized.step, normalized);
      throw normalized;
    }
  }

  async function withLocalAdapter(action, step, timeoutMs = operationTimeoutMs) {
    try {
      return await withTimeout(Promise.resolve().then(action), step, timeoutMs);
    } catch (error) {
      const normalized = normalizeOperationError(error, step);
      reportOperationError(normalized.step, normalized);
      throw normalized;
    }
  }

  function dbApi() {
    return firebase.firestoreSdk;
  }

  /*
   * Cached emails and session labels are display hints, never authentication.
   * Every live write must be backed by Firebase's verified current user.
   */
  async function requireVerifiedAuth({ allowRedirectFallback = true } = {}) {
    if (!firebase) throw apiError("ACCOUNT_REQUIRED");
    if (allowRedirectFallback) {
      await withTimeout(firebaseRedirectResult, "auth_restore", authTimeoutMs);
      if (firebaseRedirectError) throw firebaseRedirectError;
    }
    if (typeof firebase.auth.authStateReady === "function") {
      await withTimeout(
        Promise.resolve().then(() => firebase.auth.authStateReady()),
        "auth_restore",
        authTimeoutMs
      );
    } else {
      await withTimeout(firebaseAuthReady, "auth_restore", authTimeoutMs);
    }
    const user = firebase.auth.currentUser;
    if (!user) throw apiError("ACCOUNT_REQUIRED");
    return user;
  }

  function waitForAuthenticatedUser(timeoutMs) {
    if (firebase && firebase.auth.currentUser) {
      return Promise.resolve(firebase.auth.currentUser);
    }
    return new Promise((resolve, reject) => {
      let unsubscribe = () => {};
      const timer = window.setTimeout(() => {
        unsubscribe();
        resolve(null);
      }, timeoutMs);
      unsubscribe = firebase.authSdk.onAuthStateChanged(firebase.auth, (user) => {
        if (!user) return;
        window.clearTimeout(timer);
        unsubscribe();
        resolve(user);
      }, (error) => {
        window.clearTimeout(timer);
        unsubscribe();
        reject(error);
      });
    });
  }

  async function verifiedBatchCommit(batch) {
    await requireVerifiedAuth();
    return batch.commit();
  }

  async function verifiedSetDoc(...args) {
    await requireVerifiedAuth();
    return dbApi().setDoc(...args);
  }

  async function verifiedUpdateDoc(...args) {
    await requireVerifiedAuth();
    return dbApi().updateDoc(...args);
  }

  async function verifiedRunTransaction(callback) {
    await requireVerifiedAuth();
    return dbApi().runTransaction(firebase.db, callback);
  }

  async function commitFirebaseWrites(writes) {
    for (let index = 0; index < writes.length; index += 450) {
      const batch = dbApi().writeBatch(firebase.db);
      writes.slice(index, index + 450).forEach((write) => write(batch));
      await verifiedBatchCommit(batch);
    }
  }

  function firebaseCollection(name) {
    return dbApi().collection(firebase.db, name);
  }

  function firebaseRef(name, id) {
    return dbApi().doc(firebase.db, name, id);
  }

  function firebaseProfile(snapshot) {
    const data = snapshot.data();
    return {
      id: snapshot.id,
      shopName: data.shopName,
      joinPin: data.joinPin,
      locationNote: data.locationNote || "",
      ownerPasscodeHash: data.ownerPasscodeHash || "",
      ownerEmail: data.ownerEmail || "",
      ownerName: data.ownerName || "",
      createdAt: Number(data.createdAt) || Date.now()
    };
  }

  function firebaseMemberId(stallId, uid) {
    return `${stallId}_${uid}`;
  }

  async function getFirebaseSession() {
    await firebaseRedirectResult;
    if (firebaseRedirectError) throw firebaseRedirectError;
    await firebaseAuthReady;
    const user = firebase.auth.currentUser;
    if (!user || !isGmailAddress(user.email)) return null;
    const fs = dbApi();
    const memberships = await fs.getDocs(fs.query(
      firebaseCollection("stallMembers"),
      fs.where("uid", "==", user.uid)
    ));
    if (memberships.empty) return null;
    const hint = readJson(keys.auth, null);
    const selected = memberships.docs.find((entry) =>
      hint && hint.stallId === entry.data().stallId
    ) || memberships.docs[0];
    const member = selected.data();
    if (!["owner", "vendor"].includes(member.role) || member.uid !== user.uid) return null;
    const stallSnapshot = await fs.getDoc(firebaseRef("stalls", member.stallId));
    if (!stallSnapshot.exists()) return null;
    const profile = firebaseProfile(stallSnapshot);
    return {
      role: member.role,
      shopName: profile.shopName,
      stallId: profile.id,
      vendorName: member.vendorName || "",
      email: String(user.email || "").trim().toLowerCase(),
      accountName: String(user.displayName || "").trim(),
      uid: user.uid,
      provider: "firebase"
    };
  }

  async function requireFirebaseMember(stallId) {
    await requireVerifiedAuth();
    const session = await getFirebaseSession();
    if (!session || (stallId && session.stallId !== stallId)) throw apiError("SESSION_REQUIRED");
    return session;
  }

  async function requireFirebaseOwner(stallId) {
    await requireVerifiedAuth();
    const session = await getFirebaseSession();
    if (!session || session.role !== "owner" || (stallId && session.stallId !== stallId)) {
      throw apiError("OWNER_ONLY");
    }
    return session;
  }

  function firebaseTodayKey() {
    return localDateKey();
  }

  function defaultFirebaseItem(item, stallId) {
    return {
      ...clone(item),
      stallId,
      itemId: item.id,
      stock: Number(item.initialStock),
      deleted: false,
      custom: false,
      markedSoldOut: false
    };
  }

  async function readFirebaseItemDocs(stallId) {
    const fs = dbApi();
    const result = await fs.getDocs(fs.query(
      firebaseCollection("items"),
      fs.where("stallId", "==", stallId)
    ));
    return result.docs.map((snapshot) => ({ id: snapshot.id, ...snapshot.data() }));
  }

  async function getFirebaseAppState(session) {
    const current = session || await getFirebaseSession();
    if (!current) return localMockAdapter.getAppState();
    const fs = dbApi();
    const [itemDocs, salesSnapshot, stallSnapshot] = await Promise.all([
      readFirebaseItemDocs(current.stallId),
      fs.getDocs(fs.query(
        firebaseCollection("salesLogs"),
        fs.where("stallId", "==", current.stallId),
        fs.where("dayKey", "==", firebaseTodayKey())
      )),
      fs.getDoc(firebaseRef("stalls", current.stallId))
    ]);
    const itemsById = new Map(itemDocs.map((item) => [item.itemId || item.id, item]));
    const customItems = itemDocs.filter((item) => item.custom && !item.deleted).map((item) => ({
      id: item.itemId || item.id,
      names: item.names,
      price: Number(item.price),
      cost: Number(item.cost),
      initialStock: Number(item.initialStock),
      icon: item.icon,
      tint: item.tint
    }));
    const deletedItemIds = itemDocs.filter((item) => item.deleted && !item.custom)
      .map((item) => item.itemId || item.id);
    const allItems = [...DUKAN_DATA.items, ...customItems];
    const stock = Object.fromEntries(allItems.map((item) => {
      const saved = itemsById.get(item.id);
      return [item.id, Number.isSafeInteger(Number(saved && saved.stock))
        ? Number(saved.stock) : Number(item.initialStock)];
    }));
    const sales = salesSnapshot.docs.map((snapshot) => {
      const data = snapshot.data();
      return {
        itemId: data.itemId,
        payment: data.payment,
        price: Number(data.price),
        cost: Number(data.cost),
        at: Number(data.at)
      };
    });
    const markedSoldOut = itemDocs.filter((item) => item.markedSoldOut)
      .map((item) => item.itemId || item.id);
    const stallData = stallSnapshot.exists() ? stallSnapshot.data() : {};
    return appStateCopy({
      stock,
      sales,
      customItems,
      deletedItemIds,
      online: typeof stallData.online === "boolean" ? stallData.online : true,
      markedSoldOut
    });
  }

  async function getFirebaseItems(snapshot) {
    const session = await getFirebaseSession();
    if (!session) return localMockAdapter.getItems(snapshot);
    const savedState = snapshot || await getFirebaseAppState(session);
    const docs = await readFirebaseItemDocs(session.stallId);
    const cloudItems = new Map(docs.map((item) => [item.itemId || item.id, item]));
    const deleted = new Set(savedState.deletedItemIds || []);
    const localeValue = localStorage.getItem(keys.language);
    const locale = ["en", "hi", "bn"].includes(localeValue) ? localeValue : "en";
    return [...DUKAN_DATA.items, ...(savedState.customItems || [])]
      .filter((item) => !deleted.has(item.id) && !(cloudItems.get(item.id) || {}).deleted)
      .map((item) => ({
        ...item,
        name: item.names && (item.names[locale] || item.names.en) || item.id,
        stock: Number(savedState.stock[item.id] ?? item.initialStock),
        threshold: 3
      }));
  }

  async function saveFirebaseItem(item) {
    const session = await requireFirebaseOwner();
    if (!item || typeof item.id !== "string" || !/^[a-z0-9-]+$/.test(item.id)) {
      throw apiError("ITEM_INVALID");
    }
    const ref = firebaseRef("items", `${session.stallId}_${item.id}`);
    const existing = await dbApi().getDoc(ref);
    const data = {
      ...clone(item),
      itemId: item.id,
      stallId: session.stallId,
      stock: existing.exists() ? Number(existing.data().stock) : Number(item.initialStock),
      deleted: false,
      custom: !DUKAN_DATA.items.some((entry) => entry.id === item.id),
      markedSoldOut: existing.exists() ? Boolean(existing.data().markedSoldOut) : false,
      updatedAt: Date.now()
    };
    await verifiedSetDoc(ref, data, { merge: true });
    return getFirebaseAppState(session);
  }

  async function updateFirebaseStock(itemId, stock, markedSoldOut = false) {
    const session = await requireFirebaseMember();
    if (!Number.isSafeInteger(stock) || stock < 0 || stock > maxStock) throw apiError("STOCK_LIMIT");
    const ref = firebaseRef("items", `${session.stallId}_${itemId}`);
    await verifiedRunTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists() || snapshot.data().deleted) throw apiError("ITEM_NOT_FOUND");
      transaction.update(ref, { stock, markedSoldOut, updatedAt: Date.now() });
    });
    return getFirebaseAppState(session);
  }

  async function saveFirebaseSnapshot(snapshot) {
    const session = await requireFirebaseOwner();
    const current = appStateCopy(snapshot);
    const writes = [];
    const currentDocs = await readFirebaseItemDocs(session.stallId);
    const docsById = new Map(currentDocs.map((item) => [item.itemId || item.id, item]));
    const items = [
      ...DUKAN_DATA.items.map((item) => ({ ...item, custom: false })),
      ...current.customItems.map((item) => ({ ...item, custom: true }))
    ];
    for (const item of items) {
      const itemId = item.id;
      const old = docsById.get(itemId) || defaultFirebaseItem(item, session.stallId);
      writes.push((batch) => batch.set(firebaseRef("items", `${session.stallId}_${itemId}`), {
        ...old,
        ...clone(item),
        itemId,
        stallId: session.stallId,
        stock: Number(current.stock[itemId] ?? item.initialStock),
        deleted: current.deletedItemIds.includes(itemId),
        custom: Boolean(item.custom),
        markedSoldOut: current.markedSoldOut.includes(itemId),
        updatedAt: Date.now()
      }, { merge: true }));
    }
    await commitFirebaseWrites(writes);
    return getFirebaseAppState(session);
  }

  async function saveFirebaseCapital(stallId, data) {
    const session = await requireFirebaseMember(stallId);
    const fs = dbApi();
    const state = {
      khata: Array.isArray(data.khata) ? clone(data.khata) : [],
      expenses: Array.isArray(data.expenses) ? clone(data.expenses) : [],
      drawers: data.drawers && typeof data.drawers === "object" ? clone(data.drawers) : {},
      loanTracker: data.loanTracker || null,
      ownerApplication: data.ownerApplication || null
    };
    const writes = [];
    for (const [collectionName, records] of [
      ["khataEntries", state.khata],
      ["expenses", state.expenses]
    ]) {
      const existing = await fs.getDocs(fs.query(
        firebaseCollection(collectionName),
        fs.where("stallId", "==", stallId)
      ));
      const recordsById = new Map(records.map((record) => [String(record.id), record]));
      existing.docs.forEach((snapshot) => {
        if (!recordsById.has(String(snapshot.data().id || snapshot.id))) {
          writes.push((batch) => batch.delete(snapshot.ref));
        }
      });
      records.forEach((record) => {
        if (!record || typeof record.id !== "string" || !record.id) return;
        writes.push((batch) => batch.set(
          firebaseRef(collectionName, `${stallId}_${record.id}`),
          { ...record, stallId }
        ));
      });
    }
    writes.push((batch) => batch.set(firebaseRef("stalls", stallId), {
      capitalMeta: {
        drawers: state.drawers,
        loanTracker: state.loanTracker,
        ownerApplication: state.ownerApplication
      }
    }, { merge: true }));
    await commitFirebaseWrites(writes);
    return { [stallId]: await getFirebaseCapitalState(stallId) };
  }

  async function getFirebaseCapitalState(stallId) {
    const session = await requireFirebaseMember(stallId);
    const fs = dbApi();
    const [khataSnapshot, expenseSnapshot, stallSnapshot] = await Promise.all([
      fs.getDocs(fs.query(firebaseCollection("khataEntries"), fs.where("stallId", "==", stallId))),
      fs.getDocs(fs.query(firebaseCollection("expenses"), fs.where("stallId", "==", stallId))),
      fs.getDoc(firebaseRef("stalls", stallId))
    ]);
    const meta = stallSnapshot.exists() ? stallSnapshot.data().capitalMeta || {} : {};
    return {
      khata: khataSnapshot.docs.map((entry) => ({ ...entry.data(), id: entry.data().id || entry.id })),
      expenses: expenseSnapshot.docs.map((entry) => ({ ...entry.data(), id: entry.data().id || entry.id })),
      drawers: meta.drawers && typeof meta.drawers === "object" ? meta.drawers : {},
      loanTracker: meta.loanTracker || null,
      ownerApplication: meta.ownerApplication || null
    };
  }

  async function getFirebaseLoanRequests(stallId) {
    await requireFirebaseMember(stallId);
    const fs = dbApi();
    const result = await fs.getDocs(fs.query(
      firebaseCollection("loanRequests"),
      fs.where("stallId", "==", stallId)
    ));
    return result.docs.map((entry) => ({ ...entry.data(), id: entry.id }))
      .sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
  }

  async function createFirebaseStall({ shopName, passcode, locationNote }) {
    const user = await requireVerifiedAuth();
    if (!isGmailAddress(user.email)) throw apiError("GMAIL_INVALID");
    const normalizedName = String(shopName || "").trim().replace(/\s+/g, " ");
    if (!normalizedName || normalizedName.length > 48) throw apiError("SHOP_NAME_INVALID");
    if (passcode && !/^\d{4}$/.test(passcode)) throw apiError("PASSCODE_INVALID");
    const fs = dbApi();
    const existingSnapshot = await fs.getDocs(fs.query(
      firebaseCollection("stalls"),
      fs.where("normalizedName", "==", normalizeStallName(normalizedName))
    ));
    const existing = existingSnapshot.docs[0] || null;
    const oldProfile = existing ? existing.data() : null;
    if (oldProfile && oldProfile.ownerUid !== user.uid) {
      throw apiError("OWNER_EMAIL_MISMATCH");
    }
    let passcodeHash = oldProfile ? oldProfile.ownerPasscodeHash || "" : "";
    if (oldProfile && passcodeHash) {
      if (!passcode) throw apiError("OWNER_PASSCODE_REQUIRED");
      if (await hashPasscode(passcode) !== passcodeHash) throw apiError("OWNER_PASSCODE_WRONG");
    }
    if (passcode) passcodeHash = await hashPasscode(passcode);
    let joinPin = "";
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const randomValue = new Uint32Array(1);
      window.crypto.getRandomValues(randomValue);
      const candidate = String(100000 + randomValue[0] % 900000);
      const collision = await fs.getDocs(fs.query(
        firebaseCollection("stalls"),
        fs.where("joinPin", "==", candidate),
        fs.limit(1)
      ));
      if (collision.empty) {
        joinPin = candidate;
        break;
      }
    }
    if (!joinPin) throw apiError("PIN_GENERATION_FAILED");
    const stallRef = existing || fs.doc(firebaseCollection("stalls"));
    const stallId = stallRef.id;
    const profile = {
      shopName: normalizedName,
      normalizedName: normalizeStallName(normalizedName),
      joinPin,
      locationNote: String(locationNote || "").trim().slice(0, 80),
      ownerPasscodeHash: passcodeHash,
      ownerEmail: user.email.trim().toLowerCase(),
      ownerUid: user.uid,
      ownerName: String(user.displayName || "").trim().slice(0, 80),
      createdAt: oldProfile ? Number(oldProfile.createdAt) || Date.now() : Date.now(),
      online: true
    };
    const batch = fs.writeBatch(firebase.db);
    batch.set(stallRef, profile, { merge: true });
    batch.set(firebaseRef("stallMembers", firebaseMemberId(stallId, user.uid)), {
      stallId,
      uid: user.uid,
      role: "owner",
      email: profile.ownerEmail,
      accountName: profile.ownerName,
      vendorName: ""
    });
    [...DUKAN_DATA.items].forEach((item) => {
      batch.set(firebaseRef("items", `${stallId}_${item.id}`), defaultFirebaseItem(item, stallId), { merge: true });
    });
    await verifiedBatchCommit(batch);
    const resultProfile = { id: stallId, ...profile };
    const session = {
      role: "owner",
      shopName: profile.shopName,
      stallId,
      vendorName: "",
      email: profile.ownerEmail,
      accountName: profile.ownerName,
      uid: user.uid,
      provider: "firebase"
    };
    writeJson(keys.auth, session);
    return { profile: resultProfile, session };
  }

  async function joinFirebaseStall({ shopName, vendorName, joinPin }) {
    const user = await requireVerifiedAuth();
    if (!isGmailAddress(user.email)) throw apiError("GMAIL_INVALID");
    const normalizedName = normalizeStallName(shopName);
    const fs = dbApi();
    const result = await fs.getDocs(fs.query(
      firebaseCollection("stalls"),
      fs.where("normalizedName", "==", normalizedName)
    ));
    const match = result.docs.find((entry) =>
      normalizeStallName(entry.data().shopName) === normalizedName);
    if (!match) throw apiError("STALL_NOT_FOUND");
    if (!/^\d{6}$/.test(String(joinPin || ""))) throw apiError("PIN_FORMAT_INVALID");
    const stall = firebaseProfile(match);
    if (stall.joinPin !== String(joinPin)) throw apiError("PIN_INVALID");
    const name = String(vendorName || "").trim();
    if (!name || name.length > 48) throw apiError("VENDOR_NAME_REQUIRED");
    const session = {
      role: "vendor",
      shopName: stall.shopName,
      stallId: stall.id,
      vendorName: name,
      email: String(user.email || "").trim().toLowerCase(),
      accountName: String(user.displayName || "").trim(),
      uid: user.uid,
      provider: "firebase"
    };
    await verifiedSetDoc(firebaseRef("stallMembers", firebaseMemberId(stall.id, user.uid)), {
      stallId: stall.id,
      uid: user.uid,
      role: "vendor",
      vendorName: name,
      email: session.email,
      accountName: session.accountName
    });
    writeJson(keys.auth, session);
    return session;
  }

  const firebaseAdapter = Object.assign({}, localMockAdapter, {
    getMode() {
      return apiMode;
    },

    reportError(step, error) {
      return reportOperationError(step, error);
    },

    async requireVerifiedAuth(options) {
      await withTimeout(firebaseInitialization, "firebase_init", authTimeoutMs);
      const user = await requireVerifiedAuth(options);
      return {
        uid: user.uid,
        email: String(user.email || "").trim().toLowerCase(),
        displayName: String(user.displayName || "").trim()
      };
    },

    async initializeGoogleIdentity() {
      await withTimeout(firebaseInitialization, "auth");
      if (firebaseInitializationError && firebaseConfigValid && !isLocalPreview() &&
          !isLocalDemoSession()) {
        throw firebaseInitializationError;
      }
      if (!isFirebaseLive()) initializeGoogleIdentity();
    },

    async signInWithGoogle(demoAccount) {
      if (demoAccount && demoAccount.email) {
        return withLocalAdapter(() => localMockAdapter.signInWithGoogle(demoAccount), "auth");
      }
      return withBackend(async () => {
        const provider = new firebase.authSdk.GoogleAuthProvider();
        provider.setCustomParameters({ prompt: "select_account" });
        let result;
        try {
          result = await withTimeout(
            firebase.authSdk.signInWithPopup(firebase.auth, provider),
            "auth",
            popupTimeoutMs
          );
          firebaseRedirectError = null;
        } catch (error) {
          if (!shouldFallbackToRedirect(error)) throw error;
          let restoredUser = firebase.auth.currentUser;
          if (!restoredUser) {
            restoredUser = await waitForAuthenticatedUser(5000);
          }
          if (restoredUser && isGmailAddress(restoredUser.email)) {
            firebaseRedirectError = null;
            return {
              email: restoredUser.email.trim().toLowerCase(),
              name: String(restoredUser.displayName || "").trim(),
              uid: restoredUser.uid,
              provider: "firebase"
            };
          }
          await withTimeout(
            firebase.authSdk.signInWithRedirect(firebase.auth, provider),
            "auth"
          );
          return { redirecting: true, provider: "firebase" };
        }
        let user;
        try {
          user = await requireVerifiedAuth({ allowRedirectFallback: false });
        } catch (error) {
          if (error.code !== "ACCOUNT_REQUIRED") throw error;
          await waitForAuthenticatedUser(5000);
          user = await requireVerifiedAuth({ allowRedirectFallback: false });
        }
        if (!isGmailAddress(user.email)) {
          await firebase.authSdk.signOut(firebase.auth);
          throw apiError("GMAIL_INVALID");
        }
        return {
          email: user.email.trim().toLowerCase(),
          name: String(user.displayName || "").trim(),
          uid: user.uid,
          provider: "firebase"
        };
      }, () => localMockAdapter.signInWithGoogle(), "auth", authTimeoutMs);
    },

    async getStalls() {
      return withBackend(async () => {
        await firebaseRedirectResult;
        if (firebaseRedirectError) throw firebaseRedirectError;
        await firebaseAuthReady;
        const result = await dbApi().getDocs(firebaseCollection("stalls"));
        return result.docs.map(firebaseProfile);
      }, () => localMockAdapter.getStalls(), "stall_doc", authTimeoutMs);
    },

    async restoreSession() {
      return withBackend(getFirebaseSession, () => localMockAdapter.restoreSession(),
        "auth_restore", authTimeoutMs);
    },

    async getSignedInAccount() {
      return withBackend(async () => {
        await firebaseRedirectResult;
        if (firebaseRedirectError) throw firebaseRedirectError;
        await firebaseAuthReady;
        const user = firebase.auth.currentUser;
        return user && isGmailAddress(user.email) ? {
          email: String(user.email || "").trim().toLowerCase(),
          name: String(user.displayName || "").trim(),
          uid: user.uid,
          provider: "firebase"
        } : null;
      }, async () => null, "auth_restore", authTimeoutMs);
    },

    async saveSession(session) {
      if (session === null) {
        await this.signOut();
        return null;
      }
      if (session.provider === "local-demo") {
        return withLocalAdapter(() => localMockAdapter.saveSession(session), "redirect");
      }
      return withBackend(async () => {
        const user = await requireVerifiedAuth();
        if (session.uid && session.uid !== user.uid ||
            String(session.email || "").toLowerCase() !== String(user.email || "").toLowerCase()) {
          throw apiError("SESSION_INVALID");
        }
        const current = await getFirebaseSession();
        if (!current || current.uid !== user.uid || current.stallId !== session.stallId ||
            current.role !== session.role) throw apiError("SESSION_INVALID");
        writeJson(keys.auth, current);
        return current;
      }, () => localMockAdapter.saveSession(session), "redirect");
    },

    async signOut() {
      try {
        if (firebaseInitInFlight) await withTimeout(firebaseInitInFlight, "auth");
        if (firebase) await withTimeout(firebase.authSdk.signOut(firebase.auth), "auth");
      } catch (error) {
        const normalized = normalizeOperationError(error, "auth");
        reportOperationError(normalized.step, normalized);
        throw normalized;
      } finally {
        localStorage.removeItem(keys.auth);
        await localMockAdapter.signOut();
      }
    },

    async createStall(input) {
      if (input && input.account && input.account.provider === "local-demo") {
        return withLocalAdapter(() => localMockAdapter.createStall(input), "stall_doc");
      }
      return withBackend(() => createFirebaseStall(input), () => localMockAdapter.createStall(input), "stall_doc");
    },

    async joinStallWithPin(input) {
      if (input && input.account && input.account.provider === "local-demo") {
        return withLocalAdapter(() => localMockAdapter.joinStallWithPin(input), "stall_member");
      }
      return withBackend(() => joinFirebaseStall(input), () => localMockAdapter.joinStallWithPin(input), "stall_member");
    },

    async regenerateJoinPin(stallId, ownerEmail) {
      return withBackend(async () => {
        const session = await requireFirebaseOwner(stallId);
        const ref = firebaseRef("stalls", stallId);
        const snapshot = await dbApi().getDoc(ref);
        if (!snapshot.exists() || snapshot.data().ownerUid !== session.uid ||
            snapshot.data().ownerEmail !== String(ownerEmail || "").toLowerCase()) {
          throw apiError("OWNER_ONLY");
        }
        const stalls = await this.getStalls();
        const joinPin = makeUniquePin(stalls, stallId);
        await verifiedUpdateDoc(ref, { joinPin, updatedAt: Date.now() });
        return { ...firebaseProfile(await dbApi().getDoc(ref)), joinPin };
      }, () => localMockAdapter.regenerateJoinPin(stallId, ownerEmail), "stall_doc");
    },

    async getAppState() {
      return withBackend(getFirebaseAppState, () => localMockAdapter.getAppState());
    },

    async saveAppState(snapshot) {
      return withBackend(
        () => saveFirebaseSnapshot(snapshot),
        () => localMockAdapter.saveAppState(snapshot),
        "catalog_write"
      );
    },

    async getItems(snapshot) {
      return withBackend(() => getFirebaseItems(snapshot), () => localMockAdapter.getItems(snapshot));
    },

    async saveItem(item, snapshot) {
      return withBackend(
        () => saveFirebaseItem(item),
        () => localMockAdapter.addItem(item, snapshot),
        "item_write"
      );
    },

    async addItem(item, snapshot) {
      return this.saveItem(item, snapshot);
    },

    async removeItem(itemId, snapshot) {
      return withBackend(async () => {
        const session = await requireFirebaseOwner();
        await verifiedUpdateDoc(firebaseRef("items", `${session.stallId}_${itemId}`), {
          deleted: true,
          updatedAt: Date.now()
        });
        return getFirebaseAppState(session);
      }, () => localMockAdapter.removeItem(itemId, snapshot), "item_write");
    },

    async updateStock(itemId, stock, snapshot) {
      return withBackend(() => updateFirebaseStock(itemId, stock), async () => {
        const current = appStateCopy(snapshot || await localMockAdapter.getAppState());
        current.stock[itemId] = stock;
        return localMockAdapter.saveAppState(current);
      }, "stock_write");
    },

    async recordSale(itemId, payment, snapshot, items) {
      return withBackend(async () => {
        const session = await requireFirebaseMember();
        const item = items.find((entry) => entry.id === itemId);
        if (!item) throw apiError("ITEM_UNAVAILABLE");
        const fs = dbApi();
        const itemRef = firebaseRef("items", `${session.stallId}_${itemId}`);
        const saleRef = fs.doc(firebaseCollection("salesLogs"));
        const at = Date.now();
        await verifiedRunTransaction(async (transaction) => {
          const itemSnapshot = await transaction.get(itemRef);
          if (!itemSnapshot.exists() || itemSnapshot.data().deleted ||
              Number(itemSnapshot.data().stock) <= 0) throw apiError("ITEM_UNAVAILABLE");
          transaction.update(itemRef, {
            stock: Number(itemSnapshot.data().stock) - 1,
            markedSoldOut: false,
            updatedAt: at
          });
          transaction.set(saleRef, {
            stallId: session.stallId,
            uid: session.uid,
            itemId,
            payment: payment === "upi" ? "upi" : "cash",
            price: Number(item.price),
            cost: Number(item.cost),
            at,
            dayKey: localDateKey(new Date(at))
          });
        });
        return getFirebaseAppState(session);
      }, () => localMockAdapter.recordSale(itemId, payment, snapshot, items), "sales_write");
    },

    async restockItem(itemId, snapshot) {
      return withBackend(async () => {
        const session = await requireFirebaseMember();
        const itemSnapshot = await dbApi().getDoc(firebaseRef("items", `${session.stallId}_${itemId}`));
        if (!itemSnapshot.exists()) throw apiError("ITEM_NOT_FOUND");
        const stock = Number(itemSnapshot.data().stock);
        if (!Number.isSafeInteger(stock) || stock > maxStock - 5) throw apiError("STOCK_LIMIT");
        return updateFirebaseStock(itemId, stock + 5, false);
      }, () => localMockAdapter.restockItem(itemId, snapshot), "stock_write");
    },

    async markSoldOut(itemId, snapshot) {
      return withBackend(async () => {
        const session = await requireFirebaseMember();
        const itemSnapshot = await dbApi().getDoc(firebaseRef("items", `${session.stallId}_${itemId}`));
        if (!itemSnapshot.exists()) throw apiError("ITEM_NOT_FOUND");
        return updateFirebaseStock(itemId, 0, true);
      }, () => localMockAdapter.markSoldOut(itemId, snapshot), "stock_write");
    },

    async resetDay(snapshot, items) {
      return withBackend(async () => {
        const session = await requireFirebaseOwner();
        const fs = dbApi();
        const itemDocs = await readFirebaseItemDocs(session.stallId);
        const todaySales = await fs.getDocs(fs.query(
          firebaseCollection("salesLogs"),
          fs.where("stallId", "==", session.stallId),
          fs.where("dayKey", "==", firebaseTodayKey())
        ));
        const writes = [];
        for (const entry of itemDocs.filter((item) => !item.deleted)) {
          const original = items.find((item) => item.id === (entry.itemId || entry.id));
          if (!original) continue;
          writes.push((batch) => batch.update(firebaseRef("items", entry.id), {
            stock: Number(original.initialStock),
            markedSoldOut: false,
            updatedAt: Date.now()
          }));
        }
        todaySales.docs.forEach((sale) => {
          writes.push((batch) => batch.delete(sale.ref));
        });
        for (let index = 0; index < writes.length; index += 450) {
          const batch = fs.writeBatch(firebase.db);
          writes.slice(index, index + 450).forEach((write) => write(batch));
          await verifiedBatchCommit(batch);
        }
        return getFirebaseAppState(session);
      }, () => localMockAdapter.resetDay(snapshot, items), "reset_day");
    },

    async setOnline(online, snapshot) {
      return withBackend(async () => {
        const session = await requireFirebaseMember();
        await verifiedUpdateDoc(firebaseRef("stalls", session.stallId), { online: Boolean(online) });
        return getFirebaseAppState(session);
      }, () => localMockAdapter.setOnline(online, snapshot), "stall_write");
    },

    async getCapitalState(stallId) {
      return withBackend(() => getFirebaseCapitalState(stallId), async () => {
        const store = await localMockAdapter.getCapitalStore();
        return store[stallId] || { khata: [], expenses: [], drawers: {}, loanTracker: null, ownerApplication: null };
      });
    },

    async recordWastage(input) {
      return withBackend(async () => {
        const session = await requireFirebaseMember();
        const record = createWastageRecord(input, session);
        await verifiedSetDoc(firebaseRef("expenses", `${session.stallId}_${record.id}`), {
          ...record,
          uid: session.uid
        });
        return record;
      }, () => localMockAdapter.recordWastage(input), "wastage_write");
    },

    async getCapitalStore() {
      return withBackend(async () => {
        const session = await getFirebaseSession();
        if (!session) return {};
        return { [session.stallId]: await getFirebaseCapitalState(session.stallId) };
      }, () => localMockAdapter.getCapitalStore());
    },

    async saveCapitalData(stallId, data) {
      return withBackend(
        () => saveFirebaseCapital(stallId, data),
        () => localMockAdapter.saveCapitalData(stallId, data),
        "capital_write"
      );
    },

    async getLoanRequests(stallId) {
      return withBackend(
        () => getFirebaseLoanRequests(stallId),
        () => localMockAdapter.getLoanRequests(stallId),
        "loan_read"
      );
    },

    async submitLoanRequest(stallId, request) {
      return withBackend(async () => {
        const session = await requireFirebaseMember(stallId);
        if (session.role !== "vendor" || !request || !Number.isSafeInteger(Number(request.amount)) ||
            Number(request.amount) <= 0 || Number(request.amount) > maxAmount ||
            typeof request.purpose !== "string" || !request.purpose.trim() ||
            request.purpose.trim().length > 120 || ![30, 60, 90].includes(Number(request.repaymentDays)) ||
            String(request.note || "").length > 240) throw apiError("LOAN_REQUEST_INVALID");
        const data = {
          ...clone(request),
          vendorId: session.uid,
          vendorEmail: session.email,
          vendorName: session.vendorName || session.accountName || session.email,
          stallId,
          status: "pending"
        };
        const ref = firebaseRef("loanRequests", request.id || dbApi().doc(firebaseCollection("loanRequests")).id);
        await verifiedSetDoc(ref, data);
        return { ...data, id: ref.id };
      }, () => localMockAdapter.submitLoanRequest(stallId, request), "loan_submit");
    },

    async reviewLoanRequest(stallId, requestId, status, ownerNote) {
      return withBackend(async () => {
        await requireFirebaseOwner(stallId);
        if (!["approved", "changes_requested", "rejected"].includes(status)) throw apiError("REVIEW_STATUS_INVALID");
        if (typeof requestId !== "string" || !requestId ||
            String(ownerNote || "").trim().length > 240) throw apiError("REVIEW_INPUT_INVALID");
        const ref = firebaseRef("loanRequests", requestId);
        let reviewed;
        await verifiedRunTransaction(async (transaction) => {
          const requestSnapshot = await transaction.get(ref);
          if (!requestSnapshot.exists()) throw apiError("LOAN_REQUEST_NOT_PENDING");
          const request = requestSnapshot.data();
          if (request.stallId !== stallId || request.status !== "pending") {
            throw apiError("LOAN_REQUEST_NOT_PENDING");
          }
          reviewed = {
            ...request,
            id: requestId,
            status,
            ownerNote: String(ownerNote || "").trim(),
            reviewedAt: Date.now()
          };
          transaction.update(ref, {
            status: reviewed.status,
            ownerNote: reviewed.ownerNote,
            reviewedAt: reviewed.reviewedAt
          });
        });
        return reviewed;
      }, () => localMockAdapter.reviewLoanRequest(stallId, requestId, status, ownerNote), "loan_review");
    },

    async markLoanRequestsRead(stallId) {
      return withBackend(async () => {
        await requireFirebaseOwner(stallId);
        const requests = await getFirebaseLoanRequests(stallId);
        const fs = dbApi();
        const unreadPending = requests.filter((request) =>
          request.status === "pending" && !request.ownerReadAt);
        if (!unreadPending.length) return requests;
        const batch = fs.writeBatch(firebase.db);
        const now = Date.now();
        unreadPending.forEach((request) =>
          batch.update(firebaseRef("loanRequests", request.id), { ownerReadAt: now }));
        await verifiedBatchCommit(batch);
        return getFirebaseLoanRequests(stallId);
      }, () => localMockAdapter.markLoanRequestsRead(stallId));
    },

    async getExportData() {
      return withBackend(async () => {
        const session = await getFirebaseSession();
        if (!session) return localMockAdapter.getExportData();
        const state = await getFirebaseAppState(session);
        const capital = await getFirebaseCapitalState(session.stallId);
        const adjustments = getCapitalAdjustments(capital);
        const sales = state.sales;
        const cashSales = sales.filter((sale) => sale.payment === "cash")
          .reduce((sum, sale) => sum + Number(sale.price || 0), 0);
        const upiSales = sales.filter((sale) => sale.payment === "upi")
          .reduce((sum, sale) => sum + Number(sale.price || 0), 0);
        const revenue = sales.reduce((sum, sale) => sum + Number(sale.price || 0), 0) + adjustments.revenue;
        const costs = sales.reduce((sum, sale) => sum + Number(sale.cost || 0), 0) + adjustments.expenses;
        return {
          date: localDateKey(),
          stallName: session.shopName,
          role: session.role,
          cash: cashSales + adjustments.cash,
          upi: upiSales + adjustments.upi,
          revenue,
          costs,
          netProfit: revenue - costs,
          orders: sales.length,
          items: (await getFirebaseItems(state)).map((item) => ({
            name: item.name,
            stock: item.stock,
            threshold: item.threshold
          }))
        };
      }, () => localMockAdapter.getExportData());
    }
  });

  window.DukanPulseApi = Object.freeze(firebaseAdapter);
  window.addEventListener("online", () => {
    if (firebase && location.protocol !== "file:") setApiMode("firebase");
    else startFirebaseInitialization();
  });
  window.addEventListener("offline", () => setApiMode("local"));
  firebaseInitialization.then(() => {
    if (!isFirebaseLive()) initializeGoogleIdentity();
  });
})();
