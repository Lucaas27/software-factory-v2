// Keeps the developer route and screen out of production bundles. Metro never sees blocked
// files, so Expo Router has no dev route to register. devEnabled() stays as a second guard.

// Fails closed like devEnabled(): a release bundle (NODE_ENV=production) without a staging
// or development variant drops the files. The local dev server keeps them.
function excludeDevRoute(variant, nodeEnv) {
  if (variant === "staging" || variant === "development") return false;
  return variant === "production" || nodeEnv === "production";
}

function devBlockList() {
  return [/[\\/]app[\\/]dev\.tsx$/, /[\\/]src[\\/]dev[\\/]dev\.screen\.tsx$/];
}

module.exports = { excludeDevRoute, devBlockList };
