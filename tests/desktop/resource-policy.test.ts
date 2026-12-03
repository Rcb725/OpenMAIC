import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { normalizeDesktopSettings, shouldStopDockerDesktop, shouldStopLocalStack } =
  require('../../desktop/resource-policy') as {
    normalizeDesktopSettings(saved?: unknown): {
      stopLocalStackOnExit: boolean;
      quitDockerIfStartedByApp: boolean;
    };
    shouldStopLocalStack(options: {
      force?: boolean;
      stackOwnedByDesktop: boolean;
      settings: { stopLocalStackOnExit: boolean };
    }): boolean;
    shouldStopDockerDesktop(options: {
      launchedByDesktop: boolean;
      otherContainersRunning: boolean;
      settings: { quitDockerIfStartedByApp: boolean };
    }): boolean;
  };

describe('desktop resource lifecycle', () => {
  it('defaults to releasing the local stack and Docker after a desktop-owned launch', () => {
    const settings = normalizeDesktopSettings();
    expect(shouldStopLocalStack({ stackOwnedByDesktop: true, settings })).toBe(true);
    expect(
      shouldStopDockerDesktop({
        settings,
        launchedByDesktop: true,
        otherContainersRunning: false,
      }),
    ).toBe(true);
  });

  it('keeps a stack that was already running before the desktop app opened', () => {
    const settings = normalizeDesktopSettings();
    expect(shouldStopLocalStack({ stackOwnedByDesktop: false, settings })).toBe(false);
  });

  it('never closes Docker while another project has a running container', () => {
    const settings = normalizeDesktopSettings();
    expect(
      shouldStopDockerDesktop({
        settings,
        launchedByDesktop: true,
        otherContainersRunning: true,
      }),
    ).toBe(false);
  });

  it('honors an explicit request to keep resources running', () => {
    const settings = normalizeDesktopSettings({
      stopLocalStackOnExit: false,
      quitDockerIfStartedByApp: false,
    });
    expect(shouldStopLocalStack({ stackOwnedByDesktop: true, settings })).toBe(false);
    expect(
      shouldStopDockerDesktop({
        settings,
        launchedByDesktop: true,
        otherContainersRunning: false,
      }),
    ).toBe(false);
  });

  it('allows the menu action to stop services without changing saved preferences', () => {
    const settings = normalizeDesktopSettings({
      stopLocalStackOnExit: false,
      quitDockerIfStartedByApp: false,
    });
    expect(shouldStopLocalStack({ force: true, stackOwnedByDesktop: false, settings })).toBe(true);
  });
});
