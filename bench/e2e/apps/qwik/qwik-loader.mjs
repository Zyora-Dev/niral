/**
 * Resolves Qwik's build-time aliases when its server bundle runs under plain
 * node. Vite injects these during the build; running the output directly has
 * no Vite, so each "@qwik-*" specifier is mapped to the file the build wrote.
 */
const FILES = {
  "@qwik-client-manifest": "./manifest-shim.mjs",
  "@qwik-city-plan": "./server/@qwik-city-plan.js",
  "@qwik-city-not-found-paths": "./server/@qwik-city-not-found-paths.js",
  "@qwik-city-static-paths": "./server/@qwik-city-static-paths.js",
};

export async function resolve(specifier, context, next) {
  const target = FILES[specifier];
  if (target) return { url: new URL(target, import.meta.url).href, shortCircuit: true };
  return next(specifier, context);
}
