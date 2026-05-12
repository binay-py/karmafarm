document.addEventListener("DOMContentLoaded", () => {
  const apiKeyInput = document.getElementById("api-key");
  const apiKeyLabel = document.getElementById("api-key-label");
  const apiKeyHint = document.getElementById("api-key-hint");
  const modelSelect = document.getElementById("model");
  const saveBtn = document.getElementById("save-btn");
  const statusEl = document.getElementById("status");
  const providerSelect = document.getElementById("api-provider");
  const customUrlGroup = document.getElementById("custom-url-group");
  const customUrlInput = document.getElementById("custom-url");
  const customModelGroup = document.getElementById("custom-model-group");
  const customModelInput = document.getElementById("custom-model");

  // Dual AI elements
  const dualAiToggle = document.getElementById("dual-ai-toggle");
  const geminiKeyInput = document.getElementById("gemini-key");
  const geminiModelSelect = document.getElementById("gemini-model");

  // Premium elements
  const licenseKeyInput = document.getElementById("license-key");
  const activateBtn = document.getElementById("activate-btn");
  const licenseStatusEl = document.getElementById("license-status");
  const planBadge = document.getElementById("plan-badge");
  const planDetail = document.getElementById("plan-detail");

  // ===== Provider presets =====
  const PROVIDER_PRESETS = {
    groq: "https://api.groq.com/openai/v1/chat/completions",
    openai: "https://api.openai.com/v1/chat/completions",
    together: "https://api.together.xyz/v1/chat/completions",
    openrouter: "https://openrouter.ai/api/v1/chat/completions",
    ollama: "http://localhost:11434/v1/chat/completions",
    lmstudio: "http://localhost:1234/v1/chat/completions",
  };

  const PROVIDER_HINTS = {
    groq: { label: "Groq API Key", hint: 'Get a free key at <a href="https://console.groq.com/keys" target="_blank" rel="noopener">console.groq.com</a>', placeholder: "gsk_..." },
    openai: { label: "OpenAI API Key", hint: 'Get a key at <a href="https://platform.openai.com/api-keys" target="_blank" rel="noopener">platform.openai.com</a>', placeholder: "sk-..." },
    together: { label: "Together API Key", hint: 'Get a key at <a href="https://api.together.xyz/settings/api-keys" target="_blank" rel="noopener">together.xyz</a>', placeholder: "Paste your Together API key" },
    openrouter: { label: "OpenRouter API Key", hint: 'Get a key at <a href="https://openrouter.ai/keys" target="_blank" rel="noopener">openrouter.ai</a>', placeholder: "sk-or-..." },
    ollama: { label: "API Key (optional)", hint: "No API key needed for local Ollama. Leave blank.", placeholder: "Leave blank for local" },
    lmstudio: { label: "API Key (optional)", hint: "No API key needed for LM Studio. Leave blank.", placeholder: "Leave blank for local" },
    custom: { label: "API Key", hint: "Enter the API key for your custom provider.", placeholder: "Paste your API key" },
  };

  // ===== Provider change handler =====
  providerSelect.addEventListener("change", () => {
    const provider = providerSelect.value;
    const isCustom = provider === "custom";

    customUrlGroup.style.display = isCustom ? "block" : "none";

    const hints = PROVIDER_HINTS[provider] || PROVIDER_HINTS.custom;
    apiKeyLabel.textContent = hints.label;
    apiKeyHint.innerHTML = hints.hint;
    apiKeyInput.placeholder = hints.placeholder;
  });

  // ===== Model change handler =====
  modelSelect.addEventListener("change", () => {
    customModelGroup.style.display = modelSelect.value === "__custom__" ? "block" : "none";
  });

  // ===== Load saved settings =====
  chrome.storage.local.get(["apiKey", "model", "apiProvider", "apiUrl", "customModel", "licenseKey", "isPremium", "dualAiEnabled", "geminiKey", "geminiModel"], (data) => {
    if (data.apiKey) apiKeyInput.value = data.apiKey;
    if (data.apiProvider) {
      providerSelect.value = data.apiProvider;
      providerSelect.dispatchEvent(new Event("change"));
    }
    if (data.apiUrl && data.apiProvider === "custom") {
      customUrlInput.value = data.apiUrl;
    }
    if (data.model) {
      // Check if model exists in select options
      const optionExists = [...modelSelect.options].some(o => o.value === data.model);
      if (optionExists) {
        modelSelect.value = data.model;
      } else {
        modelSelect.value = "__custom__";
        customModelGroup.style.display = "block";
        customModelInput.value = data.model;
      }
    }
    if (data.customModel && data.model === "__custom__") {
      customModelGroup.style.display = "block";
      customModelInput.value = data.customModel;
    }
    if (data.licenseKey) licenseKeyInput.value = data.licenseKey;

    // Dual AI
    if (data.dualAiEnabled) dualAiToggle.checked = true;
    if (data.geminiKey) geminiKeyInput.value = data.geminiKey;
    if (data.geminiModel) geminiModelSelect.value = data.geminiModel;

    // Update premium status display
    updatePremiumDisplay(data.isPremium);
  });

  // ===== Save settings =====
  saveBtn.addEventListener("click", () => {
    const provider = providerSelect.value;
    const apiKey = apiKeyInput.value.trim();

    // Determine API URL
    let apiUrl;
    if (provider === "custom") {
      apiUrl = customUrlInput.value.trim();
      if (!apiUrl) {
        showStatus("Please enter a custom API URL.", "error");
        return;
      }
    } else {
      apiUrl = PROVIDER_PRESETS[provider];
    }

    // Allow empty key for local providers
    const isLocal = provider === "ollama" || provider === "lmstudio";
    if (!apiKey && !isLocal) {
      showStatus("Please enter an API key.", "error");
      return;
    }

    // Determine model
    let model = modelSelect.value;
    let customModel = "";
    if (model === "__custom__") {
      customModel = customModelInput.value.trim();
      if (!customModel) {
        showStatus("Please enter a custom model name.", "error");
        return;
      }
      model = customModel;
    }

    // Dual AI settings
    const dualAiEnabled = dualAiToggle.checked;
    const geminiKey = geminiKeyInput.value.trim();
    const geminiModel = geminiModelSelect.value;

    chrome.storage.local.set({ apiKey, model, apiProvider: provider, apiUrl, customModel, dualAiEnabled, geminiKey, geminiModel }, () => {
      showStatus("Settings saved!", "success");
    });
  });

  // ===== Improvement #1: Activate license via background validation =====
  activateBtn.addEventListener("click", async () => {
    const key = licenseKeyInput.value.trim();

    if (!key) {
      showLicenseStatus("Please enter a license key.", "error");
      return;
    }

    // Validate format: KF- prefix + 17+ alphanumeric chars
    const keyPattern = /^KF-[A-Za-z0-9]{17,}$/;
    if (!keyPattern.test(key)) {
      showLicenseStatus("Invalid key format. Keys start with KF- followed by 17+ characters.", "error");
      return;
    }

    activateBtn.disabled = true;
    activateBtn.textContent = "Validating...";

    try {
      const result = await chrome.runtime.sendMessage({ type: "validateLicense", licenseKey: key });
      if (result && result.valid) {
        showLicenseStatus("Premium activated! Enjoy unlimited access.", "success");
        updatePremiumDisplay(true);
      } else {
        showLicenseStatus(result?.error || "Invalid license key.", "error");
      }
    } catch (err) {
      showLicenseStatus("Validation failed. Try again.", "error");
    } finally {
      activateBtn.disabled = false;
      activateBtn.textContent = "Activate";
    }
  });

  function updatePremiumDisplay(isPremium) {
    if (isPremium) {
      planBadge.textContent = "PRO";
      planBadge.className = "plan-badge pro";
      planDetail.textContent = "Unlimited generations";
    } else {
      planBadge.textContent = "FREE PLAN";
      planBadge.className = "plan-badge free";
      planDetail.textContent = "15 generations/day";
    }
  }

  function showStatus(msg, type) {
    statusEl.textContent = msg;
    statusEl.className = "status " + type;
    setTimeout(() => {
      statusEl.className = "status";
    }, 3000);
  }

  function showLicenseStatus(msg, type) {
    licenseStatusEl.textContent = msg;
    licenseStatusEl.className = "status " + type;
    setTimeout(() => {
      licenseStatusEl.className = "status";
    }, 3000);
  }

  // ===== Your Project (Phase 4 — Promote-my-thing input) =====
  const projectName = document.getElementById("project-name");
  const projectUrl = document.getElementById("project-url");
  const projectPitch = document.getElementById("project-pitch");
  const projectAudience = document.getElementById("project-audience");
  const projectDo = document.getElementById("project-do");
  const projectDont = document.getElementById("project-dont");
  const saveProjectBtn = document.getElementById("save-project-btn");
  const projectStatusEl = document.getElementById("project-status");

  function splitLines(s) {
    return (s || "").split("\n").map((l) => l.trim()).filter(Boolean);
  }
  function joinLines(arr) { return (arr || []).join("\n"); }

  async function loadProject() {
    const { projects = {}, activeProjectId = "" } = await chrome.storage.local.get(["projects", "activeProjectId"]);
    const project = activeProjectId ? projects[activeProjectId] : null;
    if (!project) return;
    projectName.value = project.name || "";
    projectUrl.value = project.url || "";
    projectPitch.value = project.pitch || "";
    projectAudience.value = project.audience || "";
    projectDo.value = joinLines(project.doList);
    projectDont.value = joinLines(project.dontList);
  }
  loadProject();

  function showProjectStatus(msg, type) {
    projectStatusEl.textContent = msg;
    projectStatusEl.className = "status " + type;
    setTimeout(() => { projectStatusEl.className = "status"; }, 3000);
  }

  saveProjectBtn?.addEventListener("click", async () => {
    const pitch = projectPitch.value.trim();
    if (!pitch) {
      showProjectStatus("Pitch is required.", "error");
      return;
    }
    const { projects = {}, activeProjectId = "" } = await chrome.storage.local.get(["projects", "activeProjectId"]);
    const id = activeProjectId || ("proj_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    const project = {
      id,
      name: projectName.value.trim(),
      url: projectUrl.value.trim(),
      pitch,
      audience: projectAudience.value.trim(),
      doList: splitLines(projectDo.value),
      dontList: splitLines(projectDont.value),
      createdAt: projects[id]?.createdAt || Date.now(),
      updatedAt: Date.now(),
    };
    projects[id] = project;
    await chrome.storage.local.set({ projects, activeProjectId: id });
    showProjectStatus("Project saved.", "success");
  });
});
