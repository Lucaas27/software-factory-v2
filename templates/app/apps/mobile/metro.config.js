const { getDefaultConfig } = require("expo/metro-config");
const { devBlockList, excludeDevRoute } = require("./metro.dev-exclusion");

const config = getDefaultConfig(__dirname);

if (excludeDevRoute(process.env.APP_VARIANT, process.env.NODE_ENV)) {
  config.resolver.blockList = [...[config.resolver.blockList ?? []].flat(), ...devBlockList()];
}

module.exports = config;
