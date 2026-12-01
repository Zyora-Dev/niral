import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { privateWrite } from "./auth.js";
import { bedrockEndpoint, listBedrockModels } from "./di-bedrock.js";

const scope = config => JSON.stringify([config.protocol, config.baseURL, config.auth, config.keyEnv, config.region]);
function validateBedrock(config) {
  if (Object.keys(config).some(key => !["protocol", "baseURL", "model", "auth", "region", "maxOutputTokens"].includes(key)) || config.auth !== "iam" || config.baseURL !== bedrockEndpoint(config.region) || typeof config.model !== "string" || config.model.length > 2048 || (config.model !== "" && !config.model.trim())) throw new Error("DI: invalid Bedrock configuration.");
  if (config.maxOutputTokens !== undefined && (!Number.isSafeInteger(config.maxOutputTokens) || config.maxOutputTokens < 1)) throw new Error("DI: maxOutputTokens must be a positive integer");
  return config;
}
function validateCredential(config, value) {
  const names = config.protocol === "bedrock" ? ["accessKeyId", "secretAccessKey", "sessionToken"] : ["apiKey"];
  const required = config.protocol === "bedrock" ? names.slice(0, 2) : names;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !names.includes(key)) || required.some(key => !value[key]) || Object.values(value).some(item => typeof item !== "string" || !item.trim() || item.length > 8192 || /[\r\n]/.test(item))) throw new Error("DI: enter the required credential fields.");
  return value;
}

export function createDISettings({ dataDir, home, env, engine, fetchImpl }) {
  const file = dataDir && join(dataDir, "di-provider.json");
  const shared = join(home, "di.json");
  function local() {
    if (!file || !existsSync(file)) return {};
    const info = lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 512 * 1024) throw new Error("DI: local provider storage is unavailable.");
    try { return JSON.parse(readFileSync(file, "utf8")); }
    catch { throw new Error("DI: local provider storage could not be read."); }
  }
  function read() {
    const stored = local();
    const config = stored.bedrock ? validateBedrock(stored.bedrock) : stored.pending ? { ...engine.validateConfig({ ...stored.pending, model: "validation-only" }), model: "" } : existsSync(shared) ? engine.readConfig(shared) : null;
    const credential = config && stored.credential?.scope === scope(config) ? validateCredential(config, stored.credential.value) : null;
    const available = config && (config.protocol === "bedrock" ? !!(credential || (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY)) : config.auth === "none" || !!(credential || env[config.keyEnv]));
    const presets = [...(engine.DI_PRESETS || []), { id: "bedrock", name: "AWS Bedrock", config: { protocol: "bedrock", auth: "iam", baseURL: "", region: "" } }, { id: "custom", name: "Custom", config: { protocol: "chat-completions", auth: "bearer", baseURL: "" } }];
    const selectedProvider = config && stored.providerScope === scope(config) && presets.some(item => item.id === stored.provider) ? stored.provider : null;
    const provider = selectedProvider || (config?.protocol === "bedrock" ? "bedrock" : presets.find(item => ["openai", "anthropic"].includes(item.id) && Object.entries(item.config).every(([key, value]) => config?.[key] === value))?.id || (config?.auth === "api-key" && ["responses", "chat-completions"].includes(config?.protocol) && /\.(?:openai\.azure\.com|services\.ai\.azure\.com)\/openai\/(?:v1|deployments\/[^/]+)\/?$/.test(config?.baseURL) ? "azure" : "custom"));
    const credentialSource = credential ? "local" : config?.auth === "none" ? "none" : "environment";
    const profiles = (stored.profiles || []).map(item => {
      const saved = item.credential?.scope === scope(item.config);
      return { id: item.id, name: item.name, provider: item.provider, config: item.config, credentialSource: saved ? "local" : item.config.auth === "none" ? "none" : "environment", credentialAvailable: saved || (item.config.protocol === "bedrock" ? !!(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) : item.config.auth === "none" || !!env[item.config.keyEnv]) };
    });
    let activeProfile = profiles.find(item => item.id === stored.activeProfile && JSON.stringify(item.config) === JSON.stringify(config))?.id ?? null;
    if (config && !activeProfile) {
      activeProfile = "current";
      profiles.unshift({ id: activeProfile, name: config.model || provider, config, provider, credentialAvailable: !!available, credentialSource });
    }
    return { config, provider, presets, profiles, activeProfile, revision: config ? createHash("sha256").update(JSON.stringify([config, stored.revision])).digest("hex") : null, credentialAvailable: !!available, credentialSource };
  }
  function credentials(config) {
    const stored = local().credential;
    if (stored?.scope === scope(config)) return validateCredential(config, stored.value);
    return config.protocol === "bedrock" ? { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}) } : { apiKey: env[config.keyEnv] };
  }
  function connection(config) {
    if (config.protocol !== "chat-completions") return config;
    const url = new URL(config.baseURL);
    if (url.origin !== "https://openrouter.ai" || url.pathname.replace(/\/$/, "") !== "/api/v1/chat/completions") return config;
    url.pathname = "/api/v1";
    return { ...config, baseURL: url.href };
  }
  function write(input) {
    const current = read();
    if (input.revision !== current.revision) throw new Error("DI settings changed. Reload settings before saving.");
    const stored = local();
    const profiles = [...(stored.profiles || [])];
    let activeProfile = current.activeProfile;
    if (activeProfile === "current") {
      activeProfile = randomUUID();
      profiles.unshift({ id: activeProfile, name: current.config.model || current.provider, config: current.config, provider: current.provider, credential: stored.credential?.scope === scope(current.config) ? stored.credential : null });
    }
    const selectedId = input.profileId === "current" ? activeProfile : input.profileId ?? activeProfile;
    const selected = profiles.find(item => item.id === selectedId);
    if (input.profileId != null && !selected) throw new Error("DI: saved connection no longer exists. Reload settings.");
    if (input.action === "clear-credentials") {
      if (!selected) throw new Error("DI: select a saved connection.");
      const matches = credential => selected.credential && credential?.scope === selected.credential.scope && JSON.stringify(credential.value) === JSON.stringify(selected.credential.value);
      privateWrite(file, { ...stored, credential: matches(stored.credential) ? null : stored.credential, profiles: profiles.map(item => matches(item.credential) ? { ...item, credential: null } : item), activeProfile, revision: randomUUID() });
      return read();
    }
    if (input.action === "delete-profile") {
      if (!selected || selected.id === activeProfile) throw new Error("DI: switch connections before removing the active connection.");
      privateWrite(file, { ...stored, profiles: profiles.filter(item => item.id !== selected.id), activeProfile, revision: randomUUID() });
      return read();
    }
    if (input.action === "activate-profile") {
      if (!selected) throw new Error("DI: select a saved connection.");
      input = { ...input, config: selected.config, provider: selected.provider };
    }
    if (input.name !== undefined && (typeof input.name !== "string" || !input.name.trim() || input.name.length > 80)) throw new Error("DI: connection name must contain 1 to 80 characters.");
    let config = input.model != null ? { ...current.config, model: input.model } : input.config;
    if (!config || Buffer.byteLength(JSON.stringify(config)) > 8192) throw new Error("DI: invalid configuration.");
    if (input.provider === "bedrock") config = { ...config, baseURL: bedrockEndpoint(config.region) };
    else if (input.provider && input.provider !== "custom") {
      if (!engine.diProviderPreset) throw new Error("Update Niral to use Studio provider presets.");
      config = { ...config, ...engine.diProviderPreset(input.provider, config.baseURL, config) };
    }
    if ((input.provider === "azure" || (input.model != null && current.provider === "azure")) && config.protocol === "chat-completions") {
      const deployment = new URL(config.baseURL).pathname.match(/^\/openai\/deployments\/([^/]+)\/?$/);
      if (deployment && config.model && decodeURIComponent(deployment[1]) !== config.model) throw new Error("DI: Azure deployment URL and model must match. Update both together in Settings.");
    }
    if (config.protocol === "bedrock") validateBedrock(config);
    else engine.validateConfig({ ...config, model: config.model === "" ? "validation-only" : config.model });
    let credential = !input.newProfile && selected?.credential?.scope === scope(config) ? selected.credential : null;
    if (input.credentials !== undefined) credential = input.credentials === null ? null : { scope: scope(config), value: validateCredential(config, input.credentials) };
    if (!file && (credential || config.protocol === "bedrock" || !config.model)) throw new Error("DI: local provider storage requires a Studio data directory.");
    const provider = input.provider ?? (current.config && scope(current.config) === scope(config) ? current.provider : "custom");
    const modelChanged = input.model != null && input.model !== current.config?.model;
    const matching = modelChanged && profiles.find(item => JSON.stringify(item.config) === JSON.stringify(config) && JSON.stringify(item.credential) === JSON.stringify(credential));
    const profileId = matching ? matching.id : input.newProfile || modelChanged || !selected ? randomUUID() : selected.id;
    const profile = { id: profileId, name: input.name?.trim() || (modelChanged ? matching?.name : !input.newProfile && selected?.name) || config.model || provider, config, provider, credential };
    const nextProfiles = profiles.filter(item => item.id !== profileId).map(item => input.credentials === null && selected?.credential && item.credential?.scope === selected.credential.scope && JSON.stringify(item.credential.value) === JSON.stringify(selected.credential.value) ? { ...item, credential: null } : item);
    nextProfiles.push(profile);
    const next = { bedrock: config.protocol === "bedrock" ? config : null, pending: config.protocol !== "bedrock" && !config.model ? config : null, credential, provider, providerScope: scope(config), profiles: nextProfiles, activeProfile: profileId, revision: randomUUID() };
    if (Buffer.byteLength(JSON.stringify(next)) > 512 * 1024) throw new Error("DI: saved connections exceed the local storage limit.");
    if (config.protocol !== "bedrock" && config.model) engine.writeConfig(home, config);
    if (file) {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      privateWrite(file, next);
    }
    return read();
  }
  async function models(input) {
    const current = read();
    if (!current.config || input.revision !== current.revision) throw new Error("DI settings changed. Reload the model list.");
    if (!current.credentialAvailable) throw new Error("DI: add credentials in Settings before loading models.");
    if (input.consent !== true) throw new Error("DI: confirm the model catalogue request.");
    const config = connection(current.config);
    const credential = credentials(current.config);
    const signal = AbortSignal.timeout(30000);
    let items = [];
    if (config.protocol === "bedrock") items = await listBedrockModels(config, { credentials: credential, fetchImpl, signal });
    else {
      const url = new URL(`${config.baseURL.replace(/\/$/, "")}/models`);
      if (current.provider === "azure" && /^\/openai\/deployments\/[^/]+\/models$/.test(url.pathname)) url.pathname = "/openai/models";
      const headers = {};
      if (config.auth !== "none") headers[config.auth === "bearer" ? "authorization" : config.auth] = config.auth === "bearer" ? `Bearer ${credential.apiKey}` : credential.apiKey;
      if (config.protocol === "anthropic") headers["anthropic-version"] = config.apiVersion || "2023-06-01";
      else if (config.apiVersion) url.searchParams.set("api-version", config.apiVersion);
      for (let page = 0; page < 10; page++) {
        let response;
        try { response = await fetchImpl(url.href, { headers, redirect: "error", signal }); }
        catch { throw new Error("DI: model catalogue connection failed."); }
        if (!response.ok) { await response.body?.cancel(); throw new Error(`DI: model catalogue HTTP ${response.status}. Check credentials and permissions, or enter an exact model in Settings.`); }
        const reader = response.body?.getReader();
        if (!reader) throw new Error("DI: empty model catalogue.");
        const chunks = [];
        let size = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > 4 * 1024 * 1024) throw new Error("DI: model catalogue exceeded the byte limit.");
            chunks.push(Buffer.from(value));
          }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        let result;
        try { result = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { throw new Error("DI: invalid model catalogue."); }
        if (!Array.isArray(result.data)) throw new Error("DI: this endpoint does not provide a compatible model catalogue. Enter an exact model in Settings.");
        items.push(...result.data.map(model => ({ id: model.id, name: model.display_name || model.name || model.id })));
        if (config.protocol !== "anthropic" || !result.has_more || !result.last_id) break;
        url.searchParams.set("after_id", result.last_id);
      }
    }
    if (read().revision !== current.revision) throw new Error("DI settings changed. Reload the model list.");
    const unique = new Map(config.model ? [[config.model, { id: config.model, name: config.model }]] : []);
    for (const model of items) if (typeof model.id === "string" && model.id.trim() && model.id.length <= 2048 && typeof model.name === "string") unique.set(model.id, { id: model.id, name: model.name.slice(0, 256) });
    return { revision: current.revision, models: [...unique.values()].slice(0, 2000) };
  }
  return { read, write, credentials, connection, models };
}