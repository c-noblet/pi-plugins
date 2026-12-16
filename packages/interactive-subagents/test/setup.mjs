// Preloaded by `npm test` (node --import): tests must not depend on the PI_* variables of the
// session that runs them (the worker env sets PI_SUBAGENT_ALLOWED, PI_SUBAGENT_NAME, ...).
for (const name of Object.keys(process.env)) if (name.startsWith("PI_")) delete process.env[name];
