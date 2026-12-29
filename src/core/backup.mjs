/**
 * Platform Configuration Export / Import Service.
 * Never exports decrypted API keys for safety — exports structure, routing profiles,
 * MCP definitions, imported rules, plugin states, bridge overrides, and schedules.
 */
export function exportPlatformConfig({ db, kernel, registry, mcp, configImporter, scheduler }) {
  return {
    schemaVersion: '4.0.0',
    exportedAt: new Date().toISOString(),
    providers: registry.listProviders().map((p) => ({
      id: p.id,
      name: p.name,
      kind: p.kind,
      baseUrl: p.baseUrl,
      apiKeyEnv: p.apiKeyEnv,
      enabled: p.enabled,
      mode: p.mode,
    })),
    models: registry.listModels().map((m) => ({
      id: m.id,
      providerId: m.providerId,
      displayName: m.displayName,
      modelName: m.modelName,
      tier: m.tier,
      contextWindow: m.contextWindow,
      inputPricePerM: m.inputPricePerM,
      outputPricePerM: m.outputPricePerM,
      cacheReadPricePerM: m.cacheReadPricePerM,
      capabilities: m.capabilities,
      strengths: m.strengths,
      enabled: m.enabled,
    })),
    profiles: registry.listProfiles().map((p) => ({
      id: p.id,
      modelId: p.modelId,
      fallbackModelId: p.fallbackModelId,
      sandboxMode: p.sandboxMode,
      workspaceMode: p.workspaceMode,
      approvalPolicy: p.approvalPolicy,
      maxSteps: p.maxSteps,
      budgetUsd: p.budgetUsd,
      planFirst: p.planFirst,
    })),
    plugins: kernel.listPlugins().map((p) => ({
      id: p.id,
      enabled: p.enabled,
      config: p.config,
    })),
    mcpServers: mcp.list().map((s) => ({
      name: s.name,
      transport: s.transport,
      endpoint: s.endpoint,
      args: s.args,
      enabled: s.enabled,
    })),
    rules: configImporter.listRules().map((r) => ({
      sourceType: r.sourceType,
      sourcePath: r.sourcePath,
      content: r.content,
      priority: r.priority,
    })),
    schedules: scheduler.list().map((s) => ({
      name: s.name,
      cronExpr: s.cronExpr,
      prompt: s.prompt,
      modelId: s.modelId,
      sandboxMode: s.sandboxMode,
    })),
    bridgeOverrides: db.getSetting('bridge_overrides', {}),
  };
}

export function importPlatformConfig(bundle, { db, kernel, registry, mcp, configImporter, scheduler }) {
  if (!bundle || typeof bundle !== 'object') {
    throw new Error('Invalid configuration bundle JSON');
  }
  const counts = { providers: 0, models: 0, profiles: 0, plugins: 0, mcpServers: 0, rules: 0, schedules: 0 };

  for (const p of bundle.providers || []) {
    registry.upsertProvider(p);
    counts.providers++;
  }
  for (const m of bundle.models || []) {
    if (m.providerId && m.modelName) {
      registry.upsertModel(m);
      counts.models++;
    }
  }
  for (const prof of bundle.profiles || []) {
    try {
      registry.updateProfile(prof.id, prof);
      counts.profiles++;
    } catch {
      // skip unknown profile
    }
  }
  for (const pl of bundle.plugins || []) {
    try {
      if (pl.enabled !== undefined) kernel.setPluginEnabled(pl.id, pl.enabled);
      if (pl.config) kernel.updatePluginConfig(pl.id, pl.config);
      counts.plugins++;
    } catch {
      // skip unknown plugin
    }
  }
  for (const s of bundle.mcpServers || []) {
    mcp.register(s);
    counts.mcpServers++;
  }
  for (const r of bundle.rules || []) {
    configImporter.addRule(r);
    counts.rules++;
  }
  for (const sc of bundle.schedules || []) {
    scheduler.create(sc);
    counts.schedules++;
  }
  if (bundle.bridgeOverrides && typeof bundle.bridgeOverrides === 'object') {
    db.setSetting('bridge_overrides', bundle.bridgeOverrides);
  }

  return { ok: true, restored: counts };
}
