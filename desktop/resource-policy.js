'use strict';

const DEFAULT_DESKTOP_SETTINGS = Object.freeze({
  stopLocalStackOnExit: true,
  quitDockerIfStartedByApp: true,
});

function normalizeDesktopSettings(saved) {
  const source = saved && typeof saved === 'object' ? saved : {};
  return {
    stopLocalStackOnExit:
      typeof source.stopLocalStackOnExit === 'boolean'
        ? source.stopLocalStackOnExit
        : DEFAULT_DESKTOP_SETTINGS.stopLocalStackOnExit,
    quitDockerIfStartedByApp:
      typeof source.quitDockerIfStartedByApp === 'boolean'
        ? source.quitDockerIfStartedByApp
        : DEFAULT_DESKTOP_SETTINGS.quitDockerIfStartedByApp,
  };
}

function shouldStopLocalStack(options) {
  const settings = normalizeDesktopSettings(options.settings);
  return !!(options.force || (settings.stopLocalStackOnExit && options.stackOwnedByDesktop));
}

function shouldStopDockerDesktop(options) {
  const settings = normalizeDesktopSettings(options.settings);
  return !!(
    settings.quitDockerIfStartedByApp &&
    options.launchedByDesktop &&
    !options.otherContainersRunning
  );
}

module.exports = {
  DEFAULT_DESKTOP_SETTINGS,
  normalizeDesktopSettings,
  shouldStopLocalStack,
  shouldStopDockerDesktop,
};
